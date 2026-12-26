/**
 * Unit tests of the live sign-out check.
 * The guard comes first: which requests leave the process. Each test runs without network.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { JWT, OAuth2Client } from 'google-auth-library';
import {
  ACCOUNT,
  FIRST_UNIT,
  FORBIDDEN_FIELDS,
  OTHER_PEOPLE,
  OTHER_UNIT,
  REFUSED_ACCOUNTS,
  SUBJECT,
  SUBJECT_ID,
  TEST_USER,
  assertRestored,
  batchOf,
  bothForms,
  googleError,
  httpError,
  mockGoogle,
  reply,
  runApp,
  stoppedRuns,
} from './user-account-fixture.mjs';

const { GoogleUserReader, GoogleUserWriter } = await import(
  '@campus/google-connection'
);
const { CATEGORY, DIRECTORY, SCOPES, halt, requireRequest, stopOnSignals } =
  await import('./user-account-live.mjs');
const {
  UNKNOWN_USER,
  allowsSignOutRequest,
  openApp,
  runSignOut,
  sentRequest,
  usage,
} = await import('./user-signout-live.mjs');

const SIGN_OUT_SCOPE =
  'https://www.googleapis.com/auth/admin.directory.user.security';
const ROLE_SCOPE =
  'https://www.googleapis.com/auth/admin.directory.rolemanagement.readonly';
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
  const people = OTHER_PEOPLE;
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
  // The list of the first check can name each user, so it is closed here.
  refuses({ method: 'GET', url: users, params: { query: SUBJECT } });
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
    // Google reads another method from a query name that starts with a dollar sign.
    { method: 'GET', url: byAddress, params: { $httpMethod: 'DELETE' } },
    { method: 'GET', url: byAddress, params: '$httpMethod=DELETE' },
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
  const write = batchOf([
    {
      method: 'PATCH',
      path: part.path.replace('/signOut', ''),
      body: { suspended: false },
    },
  ]);
  requireRequest(sentRequest(write), targetOf());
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
    // Google reads a method also from a header and from a query, and gaxios sends `data` in
    // place of `body`.
    ['another outer method', { ...good, method: 'DELETE' }],
    [
      'an outer header',
      {
        ...good,
        headers: { ...good.headers, 'x-http-method-override': 'DELETE' },
      },
    ],
    ['an outer query', { ...good, params: { $httpMethod: 'DELETE' } }],
    ['data beside the body', { ...good, data: batchOf([second]).body }],
    ['another response type', { ...good, responseType: 'stream' }],
    ['a body that is no text', { ...good, body: new String(good.body) }],
    [
      'a name twice in the body of the part',
      { ...write, body: write.body.replace('{', '{"suspended":true,') },
    ],
  ])
    refuses(options, label);
});

const credential = { subject: SUBJECT, serviceAccount: {} };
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
  const call = openApp(targetOf(), stopIfAsked, limitMs);
  return { call, sent };
}

test('a function of the app sends nothing that the guard refuses', async (t) => {
  const { call, sent } = openOn(t, () => reply(204));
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
    await assert.rejects(call(work), { code: 'request-refused' });
  assert.deepEqual(sent, []);

  const { value, error, answers } = await call(signOut(ACCOUNT.id));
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
      const { call, sent } = openOn(t, answer);
      const { answers } = await call(work);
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
  const { call, sent } = openOn(
    t,
    () => reply(204),
    () => {
      // The first check comes before the token.
      if ((checks += 1) > 1) throw halt('stop-SIGTERM');
    },
  );
  await assert.rejects(call(signOut(ACCOUNT.id)), { code: 'stop-SIGTERM' });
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
    const { value, answers } = await lost.call(signOut(ACCOUNT.id));
    t.mock.restoreAll();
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
    const hung = await silent.call(signOut(ACCOUNT.id));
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
    const { call, sent } = openOn(t, () => reply(204), undefined, 20);
    const token = Promise.withResolvers();
    t.mock.method(JWT.prototype, 'getAccessToken', () => token.promise);
    const { error } = await call(signOut(ACCOUNT.id));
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
  },
);

/** One run of the check. */
const run = (t, options) => runApp(t, runSignOut, options);
/** The writes of a complete run: the step, the method, the URL, and the body. */
const ACTIVE = { suspended: false };
const FREE = { changePasswordAtNextLogin: false };
const WRITES = [
  ['sign-out-active', 'POST', `${own}/signOut`, undefined],
  ['sign-out-again', 'POST', `${own}/signOut`, undefined],
  [
    'require-password-change',
    'PATCH',
    own,
    { changePasswordAtNextLogin: true },
  ],
  ['end-password-change', 'PATCH', byAddress, FREE],
  ['suspend', 'PATCH', own, { suspended: true }],
  ['sign-out-suspended', 'POST', `${own}/signOut`, undefined],
  ['reactivate', 'PATCH', own, ACTIVE],
  [
    'sign-out-unknown-id',
    'POST',
    `${users}/${UNKNOWN_USER}/signOut`,
    undefined,
  ],
];
const RESTORE = [
  ['PATCH', byAddress, ACTIVE],
  ['PATCH', byAddress, { orgUnitPath: FIRST_UNIT }],
  ['PATCH', byAddress, FREE],
];
const sentWrites = ({ writes }) =>
  writes.map(({ method, url, data }) => [method, url, data]);

test('a complete run records each answer, restores the user, and leaves no tenant value', async (t) => {
  const result = await run(t, {
    lagMs: 1500,
    // One account field changes with the first sign-out.
    view: (user, written) =>
      written > 0 ? { ...user, lastLoginTime: 'real-time' } : user,
  });
  const { directory, written } = result;
  assert.equal(written.outcome, 'completed');
  assert.equal(written.status, 'passed');
  assertRestored(result, 'complete run');
  assert.deepEqual(sentWrites(directory), [
    ...WRITES.map(([, ...write]) => write),
    ...RESTORE,
  ]);
  for (const { scope, path } of directory.calls) {
    const [, expected] = [
      ['/signOut', SIGN_OUT_SCOPE],
      ['/roleassignments', ROLE_SCOPE],
      ['/orgunits', SCOPES.units],
      [`/schemas/${CATEGORY}`, SCOPES.schemas],
      ['', SCOPES.user],
    ].find(([end]) => path.endsWith(end));
    assert.equal(scope, expected, path);
  }

  const answer = (step, httpStatus, facts) => ({
    step,
    requests: 1,
    httpStatus,
    errorReason: httpStatus === 404 ? 'notFound' : null,
    ...facts,
  });
  const byApp = (step, httpStatus, hasBody, error = null) =>
    answer(step, httpStatus, {
      partHeaders: ['x-fixture'],
      hasBody,
      worker: {
        outcome: error ? 'failed' : 'succeeded',
        error,
        // The worker records no Google status for a sign-out that succeeded.
        googleStatus: hasBody ? httpStatus : null,
      },
    });
  const changed = (step) => ({
    ...byApp(step, 200, true),
    shownAfterSeconds: 2,
  });
  // The answer of these two proves nothing (Users S4-W4). A read of the job would decide.
  const unproven = (step) => ({
    ...changed(step),
    worker: { outcome: 'unknown', error: 'unknown', googleStatus: 200 },
  });
  const verified = (capability) => ({
    capability,
    scopeVerified: true,
    failure: null,
  });
  const roleRead = (step, holdsRole, answerKeys) =>
    answer(step, 200, { holdsRole, answerKeys });
  assert.deepEqual(written.steps, [
    answer('health-checks', 200, {
      results: [verified('user-sign-out'), verified('user-role-read')],
    }),
    roleRead('role-read-test-user', false, ['etag', 'kind']),
    roleRead('role-read-subject', true, ['etag', 'items', 'kind']),
    byApp('sign-out-active', 204, false),
    byApp('sign-out-again', 204, false),
    {
      step: 'fields-after-sign-out',
      readAfterSeconds: 60,
      changedFields: ['lastLoginTime'],
      changedFieldsBefore: [],
    },
    changed('require-password-change'),
    answer('end-password-change', 200, { shownAfterSeconds: 2 }),
    unproven('suspend'),
    byApp('sign-out-suspended', 204, false),
    unproven('reactivate'),
    answer('read-unknown-id', 404),
    byApp('sign-out-unknown-id', 404, true, 'not-found'),
    answer('role-read-unknown-id', 404, {
      failure: 'request-failed',
      holdsRole: null,
      answerKeys: ['error'],
    }),
  ]);
  const last = {
    httpStatus: 200,
    active: true,
    unit: '/first-unit',
    forcedPasswordChange: false,
    holdsValue: false,
    categoryHttpStatus: 404,
  };
  assert.deepEqual(written.finalRead, {
    ...last,
    heldForSeconds: 65,
    later: { ...last, afterSeconds: 180 },
  });
  const text = JSON.stringify(written);
  for (const value of ['real-', 'Real', ACCOUNT.customerId, UNKNOWN_USER])
    assert.ok(!text.includes(value), value);
});

test('each stop comes before the first sign-out', async (t) => {
  const failed = (key) => ({
    readFault: ({ params }) => params.userKey === key && 500,
  });
  for (const [reason, options] of [
    ...stoppedRuns(),
    [
      'account-read-incomplete',
      { account: { changePasswordAtNextLogin: undefined } },
    ],
    ['test-user-role-not-excluded', { holdsRole: true }],
    ['test-user-role-not-excluded', failed(ACCOUNT.id)],
  ]) {
    const { evidence, directory, warnings } = await run(t, options);
    assert.equal(evidence.outcome, reason);
    assert.equal(evidence.status, 'stopped', reason);
    assert.deepEqual(directory.writes, [], reason);
    assert.deepEqual(warnings, [], reason);
  }
});

/** The alias of the subject as the test user. Google returns the ID of the subject. */
const ALIAS = 'subject-alias@example.org';
const asAlias = (t, answers) =>
  run(t, {
    otherUsers: [ALIAS, SUBJECT_ID],
    account: { id: SUBJECT_ID, primaryEmail: ALIAS, aliases: [] },
    run: { testUser: ALIAS },
    ...(answers ? { answers } : {}),
  });
/** True for the role read of the delegated subject. */
const aboutSubject = (options) => {
  const request = sentRequest(options);
  return (
    request.method === 'GET' &&
    request.url === roles &&
    request.params?.userKey === SUBJECT
  );
};
/** Answer the role read of the delegated subject with one status and body. */
const subjectRoles = (status, data) => (options, next) =>
  aboutSubject(options) ? { status, data } : next();
/** Fail the role read of the delegated subject with one status and body. */
const failedSubjectRoles = (status, data) => (options, next) => {
  if (!aboutSubject(options)) return next();
  const error = httpError(status, 'notFound');
  error.response.data = data;
  throw error;
};
/** The evidence of a run that stopped before any write, including the restore. */
function stoppedClean(result, label) {
  assert.equal(result.evidence.status, 'stopped', label);
  assert.equal(result.evidence.restored, null, label);
  assert.deepEqual(result.directory.writes, [], label);
  assert.ok(
    result.directory.calls.every(({ method }) => method === 'GET'),
    label,
  );
}
/** A role page of the subject that carries a user assignment. */
const rolePage = (items, kind = 'admin#directory#roleAssignments') => ({
  kind,
  etag: 'real-role-etag',
  items,
});

test('live-guard-rest: an alias of the subject as the test user sends no write', async (t) => {
  const result = await asAlias(t);
  assert.equal(result.evidence.outcome, 'user-is-delegated-subject');
  stoppedClean(result, 'alias');
});

test('live-guard-rest: a failed or invalid subject role read sends no write', async (t) => {
  const items = [{ assignedTo: 'other-user-id', assigneeType: 'user' }];
  for (const [label, answers] of [
    ['404', failedSubjectRoles(404, rolePage(items))],
    ['200 wrong kind', subjectRoles(200, rolePage(items, 'other#kind'))],
  ]) {
    const result = await asAlias(t, answers);
    assert.equal(result.evidence.outcome, 'subject-id-unknown', label);
    stoppedClean(result, label);
  }
});

test(
  'live-guard-rest: a subject ID only on a rejected role attempt sends no write',
  { timeout: 15_000 },
  async (t) => {
    const failedAttempt = () => {
      const error = httpError(503, 'rateLimitExceeded');
      error.response.data = {
        ...error.response.data,
        items: [{ assignedTo: 'other-user-id', assigneeType: 'user' }],
      };
      return error;
    };
    for (const [label, items] of [
      ['empty retry', []],
      [
        'group-only retry',
        [{ assignedTo: 'group-1', assigneeType: 'group' }],
      ],
    ]) {
      let subjectAttempts = 0;
      const subjectRequests = [];
      const result = await asAlias(t, (options, next) => {
        if (!aboutSubject(options)) return next();
        subjectRequests.push(sentRequest(options));
        if ((subjectAttempts += 1) === 1) throw failedAttempt();
        return { status: 200, data: rolePage(items) };
      });
      assert.equal(result.evidence.outcome, 'subject-id-unknown', label);
      const step = result.evidence.steps.find(
        ({ step }) => step === 'role-read-subject',
      );
      assert.equal(step.requests, 2, label);
      assert.equal(step.httpStatus, 200, label);
      assert.equal(subjectRequests.length, 2, label);
      assert.ok(
        subjectRequests.every(({ method }) => method === 'GET'),
        label,
      );
      stoppedClean(result, label);
    }
  },
);

test('live-guard-rest: sign out stops when the ID of the subject is unknown', async (t) => {
  for (const items of [
    [{ roleId: 'real-role-id' }],
    [{ roleId: 'real-role-id', assignedTo: SUBJECT_ID }],
    [{ roleId: 'real-role-id', assignedTo: 'group-1', assigneeType: 'group' }],
    [{ roleId: 'real-role-id', assignedTo: '', assigneeType: 'user' }],
    [{ roleId: 'real-role-id', assignedTo: '   ', assigneeType: 'user' }],
    [
      {
        roleId: 'real-role-id',
        assignedTo: ` ${SUBJECT_ID} `,
        assigneeType: 'user',
      },
    ],
  ]) {
    const result = await run(t, {
      answers: subjectRoles(200, rolePage(items)),
    });
    assert.equal(result.evidence.outcome, 'subject-id-unknown');
    stoppedClean(result, JSON.stringify(items));
  }
});

test('live-guard-rest: two subject role user IDs stop before any write', async (t) => {
  const items = [
    { assignedTo: 'other-user-id', assigneeType: 'user' },
    { assignedTo: SUBJECT_ID, assigneeType: 'user' },
  ];
  const result = await asAlias(t, subjectRoles(200, rolePage(items)));
  assert.equal(result.evidence.outcome, 'subject-id-unknown');
  stoppedClean(result, 'two IDs');
});

test('live-guard-rest: a subject ID in another letter case stops before any write', async (t) => {
  const items = [
    { assignedTo: SUBJECT_ID.toUpperCase(), assigneeType: 'user' },
  ];
  const result = await asAlias(t, subjectRoles(200, rolePage(items)));
  assert.equal(result.evidence.outcome, 'user-is-delegated-subject');
  stoppedClean(result, 'letter case');
});

test('a fault at each write ends or records its step, and the user is restored', async (t) => {
  for (const [index, [step, method]] of WRITES.entries())
    for (const fault of ['lost', 'late', 'dropped', 'thrown', 500, 400, 403]) {
      const label = `${step}: ${fault}`;
      // Each read lags, so the first reads of the restore show an older account.
      const result = await run(t, {
        lagMs: 2000,
        fault: (number) => number === index + 1 && fault,
      });
      const { outcome, stoppedBy, steps } = result.evidence;
      const entry = steps.find((one) => one.step === step);
      assertRestored(result, label);
      const refused = method === 'PATCH' ? `${step}-refused` : 'completed';
      const expected = { 403: 'http-403', 400: refused, 500: refused };
      assert.equal(outcome, expected[fault] ?? `${step}-without-answer`, label);
      if (fault === 403) assert.equal(stoppedBy.at, step);
      if (step !== 'end-password-change')
        assert.equal(
          entry.worker.outcome,
          [400, 403].includes(fault) ? 'failed' : 'unknown',
          label,
        );
    }
});

test('a 403, a 412, and a 429 end the run at each call of the app', async (t) => {
  for (const status of [403, 412, 429]) {
    let reads = 0;
    const isSecondRead = ({ path }) =>
      path.endsWith(encodeURIComponent(TEST_USER)) && (reads += 1) === 2;
    for (const [step, isRead] of [
      ['health-checks', ({ params }) => params.maxResults === 1],
      ['role-read-test-user', ({ params }) => params.userKey === ACCOUNT.id],
      ['role-read-subject', ({ params }) => params.userKey === SUBJECT],
      ['read-before-sign-out', isSecondRead],
      ['suspend', ({ params }) => params.fields === 'id,suspended'],
      ['read-unknown-id', ({ path }) => path.endsWith(`/${UNKNOWN_USER}`)],
      ['role-read-unknown-id', ({ params }) => params.userKey === UNKNOWN_USER],
    ]) {
      const result = await run(t, {
        readFault: (call) => isRead(call) && status,
      });
      const { outcome, stoppedBy, restored } = result.evidence;
      assert.equal(outcome, `http-${status}`, step);
      assert.equal(stoppedBy.at, step);
      assert.equal(stoppedBy.httpStatus, status);
      if (restored !== null) assertRestored(result, step);
      else assert.deepEqual(result.directory.writes, [], step);
    }
  }
});

test('a change that no read shows ends the run', async (t) => {
  const result = await run(t, {
    view: (user, written) => (written < 6 ? { ...user, ...ACTIVE } : user),
  });
  assert.equal(result.evidence.outcome, 'suspend-not-shown');
  assert.equal(result.evidence.steps.at(-1).shownAfterSeconds, null);
  assertRestored(result, 'not shown');
});

test('a stop in each step sends no later step and restores the user', async (t) => {
  const stop = async (hook, at) => {
    const events = new EventEmitter();
    const result = await run(t, {
      [hook]: (number) => number === at && events.emit('SIGTERM'),
      run: { stopSignal: stopOnSignals(events) },
    });
    assertRestored(result, `${hook} ${at}`);
    assert.equal(result.evidence.outcome, 'stop-SIGTERM', `${hook} ${at}`);
    return sentWrites(result.directory);
  };
  for (const at of WRITES.keys()) {
    const writes = await stop('onWrite', at + 1);
    assert.deepEqual(writes[at + 1], RESTORE[0]);
  }
  // The steps wait 41 times: 60 seconds once, and one second in the holds of the four changes.
  for (let at = 1; at <= 41; at += 1) await stop('onSleep', at);
});

test('a user with a forced password change at the start ends without one', async (t) => {
  const account = { changePasswordAtNextLogin: true };
  const result = await run(t, { lagMs: 1500, account });
  assert.equal(result.evidence.status, 'passed');
  assertRestored(result, 'forced at the start');
  assert.equal(result.evidence.finalRead.forcedPasswordChange, false);
  const times = result.evidence.steps
    .filter(({ step }) => step.endsWith('password-change'))
    .map(({ step, shownAfterSeconds }) => [step, shownAfterSeconds]);
  assert.deepEqual(times, [
    ['end-first-password-change', 2],
    ['require-password-change', 2],
    ['end-password-change', 2],
  ]);

  // A run that ends before its first write of the field leaves the first state.
  const stopped = await run(t, {
    account,
    fault: (number) => number === 1 && 403,
  });
  assert.equal(stopped.evidence.restored, true);
  assert.equal(stopped.evidence.finalRead.forcedPasswordChange, true);
  assert.deepEqual(sentWrites(stopped.directory).slice(1), RESTORE.slice(0, 2));
});

test('a forced password change that stays never passes', async (t) => {
  for (const fault of [400, 'ignored']) {
    const { evidence, warnings } = await run(t, {
      fault: (number, { data }) =>
        data?.changePasswordAtNextLogin === false && fault,
    });
    assert.equal(evidence.status, 'failed');
    assert.equal(evidence.restored, false);
    assert.equal(evidence.finalRead.forcedPasswordChange, true);
    assert.match(warnings[0], /Not proven: .*password change/);
  }
});

test('an unknown ID that a read finds gets no sign-out', async (t) => {
  for (const options of [
    { otherUsers: [UNKNOWN_USER] },
    { readFault: ({ path }) => path.endsWith(`/${UNKNOWN_USER}`) && 500 },
  ]) {
    const result = await run(t, options);
    assert.equal(result.evidence.outcome, 'unknown-id-exists');
    assertRestored(result, 'unknown ID');
    assert.equal(result.directory.writes.length, 7 + RESTORE.length);
  }
});

test('the script prints its own usage without arguments', () => {
  const register = '../../libs/application-contracts/test-register.mjs';
  const { status, stderr } = spawnSync(
    process.execPath,
    [
      '--import',
      new URL(register, import.meta.url).href,
      fileURLToPath(new URL('./user-signout-live.mjs', import.meta.url)),
    ],
    { encoding: 'utf8' },
  );
  assert.equal(status, 2);
  assert.ok(stderr.includes(usage));
  assert.match(usage, /user-signout-live\.mjs <key-file>/);
});
