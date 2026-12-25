import assert from 'node:assert/strict';
import { generateKeyPairSync, randomInt } from 'node:crypto';
import test from 'node:test';
import { inspect } from 'node:util';
import { JWT, OAuth2Client } from 'google-auth-library';
import { GOOGLE_CAPABILITIES } from '@campus/application-contracts';
import { fakeGoogle } from './batch-fake.mjs';
import { GoogleUserReader } from './users.ts';
import {
  passwordResetClient,
  readPasswordResetUser,
  sendPasswordReset,
} from './user-password-reset.ts';

/** One made-up password of printable ASCII, also with quotes and backslashes. */
const madeUpPassword = () =>
  `"\\ ${Array.from({ length: 20 }, () =>
    String.fromCharCode(randomInt(33, 127)),
  ).join('')} `;
const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
  publicKeyEncoding: { format: 'pem', type: 'spki' },
});
const credential = {
  subject: 'fixture@example.invalid',
  serviceAccount: {
    client_email: 'fixture@project.iam.gserviceaccount.com',
    ['private_key']: privateKey,
    private_key_id: 'fixture',
  },
};
const signal = () => AbortSignal.timeout(5000);
const always = () => true;
const liveUser = {
  id: 'u1',
  primaryEmail: 'u1@example.org',
  aliases: ['one@example.org'],
  nonEditableAliases: ['u1@alias.example.org'],
  orgUnitPath: '/Students',
  isAdmin: false,
  isDelegatedAdmin: false,
};
const refusal = (status, reason) => ({
  status,
  body: { error: { errors: [{ reason }] } },
});

/** Send one reset to a Google double, and count its requests. */
async function send(
  answer,
  { outer, mayLeave = always, abort = signal(), userId = 'u1' } = {},
) {
  const google = fakeGoogle(answer, { outer });
  const password = madeUpPassword();
  const result = await sendPasswordReset(
    google.client,
    { userId, password, changeAtNextSignIn: true },
    abort,
    mayLeave,
  );
  return { google, password, result };
}

/** Require that a value holds no part of the password, in any property and also in a `cause`. */
function assertUnheld(password, value, label) {
  const text = inspect(value, { depth: null, showHidden: true });
  const encoded = JSON.stringify(password).slice(1, -1);
  for (const form of [password, encoded, encodeURIComponent(password)])
    assert.ok(!text.includes(form), `${label}: the value holds the password`);
  assert.ok(!text.includes(password.slice(3, 13)), `${label}: a part of it`);
}

test('one token with the write scope serves the read and the send of a reset', async (t) => {
  const google = fakeGoogle((part) => ({
    status: 200,
    body: part.method === 'GET' ? liveUser : { id: 'u1' },
  }));
  const scopes = [];
  t.mock.method(JWT.prototype, 'getAccessToken', async function () {
    scopes.push(...this.scopes);
    return { token: 'made-up' };
  });
  t.mock.method(JWT.prototype, 'getTokenInfo', async function () {
    return { scopes: [...this.scopes], expiry_date: Date.now() + 3_500_000 };
  });
  t.mock.method(OAuth2Client.prototype, 'request', (options) =>
    google.client.request(options),
  );
  const abort = signal();
  const client = await passwordResetClient(credential, abort);
  assert.deepEqual(scopes, [
    GOOGLE_CAPABILITIES.find(({ id }) => id === 'user-changes').scope,
  ]);
  const { id, ...live } = liveUser;
  assert.deepEqual(await readPasswordResetUser(client, id, abort), live);
  const change = {
    userId: id,
    password: madeUpPassword(),
    changeAtNextSignIn: false,
  };
  assert.deepEqual(await sendPasswordReset(client, change, abort, always), {
    outcome: 'done',
    reason: null,
  });
  assert.equal(scopes.length, 1, 'the send mints no token');
  assert.equal(google.requests.length, 2);
});

test('the user read is one GET part, and each incomplete answer fails', async () => {
  const read = async (answer, outer) => {
    const google = fakeGoogle(answer, { outer });
    const result = await readPasswordResetUser(
      google.client,
      'u1',
      signal(),
    ).catch((error) => error);
    assert.equal(google.requests.length, 1, 'one request for each read');
    return { google, result };
  };
  const { google } = await read(() => ({ status: 200, body: liveUser }));
  const [[part]] = google.sent;
  assert.deepEqual(
    [part.method, part.path, part.query, part.body],
    [
      'GET',
      '/admin/directory/v1/users/u1',
      {
        fields:
          'id,primaryEmail,aliases,nonEditableAliases,orgUnitPath,isAdmin,isDelegatedAdmin',
      },
      undefined,
    ],
  );
  const without = (name) => {
    const { [name]: _missing, ...rest } = liveUser;
    return rest;
  };
  // A missing alias list means no alias.
  for (const name of ['aliases', 'nonEditableAliases']) {
    const { result } = await read(() => ({ status: 200, body: without(name) }));
    assert.deepEqual(result[name], []);
  }
  for (const [label, body] of [
    ...['id', 'primaryEmail', 'orgUnitPath', 'isAdmin', 'isDelegatedAdmin'].map(
      (name) => [`no ${name}`, without(name)],
    ),
    ['another user', { ...liveUser, id: 'u2' }],
    ['a flag as text', { ...liveUser, isAdmin: 'false' }],
    ['no flag value', { ...liveUser, isDelegatedAdmin: null }],
    ['one alias in place of a list', { ...liveUser, aliases: 'one' }],
    ['no alias list value', { ...liveUser, nonEditableAliases: null }],
    ['a path without a root', { ...liveUser, orgUnitPath: 'Students' }],
    ['a page token', { ...liveUser, nextPageToken: 'page-2' }],
    ['an empty answer', undefined],
  ]) {
    const { result } = await read(() => ({ status: 200, body }));
    assert.deepEqual(
      [result.name, result.code],
      ['GoogleConnectionError', 'invalid-response'],
      label,
    );
  }
  // Google holds no such user.
  const missing = await read(() => refusal(404, 'notFound'));
  assert.equal(missing.result, null);
  for (const [answer, code] of [
    [refusal(403, 'forbidden'), 'permission-denied'],
    [refusal(401, 'authError'), 'credential-rejected'],
    [refusal(429, 'rateLimitExceeded'), 'quota'],
    [refusal(503, 'backendError'), 'provider-unavailable'],
    [null, 'network-failure'],
  ]) {
    const { result } = await read(() => answer);
    assert.equal(result.code, code, JSON.stringify(answer));
    assert.equal(result.cause, undefined);
  }
  // The batch client throws here, and its message repeats the message of a transport error. That
  // error can hold the whole request with its token, so only a code leaves the reader.
  const token = 'made-up-token';
  const cut = Object.assign(new Error(token), {
    config: { headers: { authorization: token } },
    response: { status: 200, headers: {}, data: '' },
  });
  for (const [outer, code] of [
    [{ status: 200, data: 'no parts' }, 'invalid-response'],
    [{ status: 400 }, 'request-failed'],
    [cut, 'invalid-response'],
  ]) {
    const { result } = await read(always, () => outer);
    assert.deepEqual(
      [result.name, result.code, result.cause],
      ['GoogleConnectionError', code, undefined],
    );
    const text = inspect(result, { depth: null, showHidden: true });
    assert.ok(!text.includes(token), 'the error holds a part of the request');
  }
});

test('the send is one PATCH part with the password and the sign-in choice alone', async () => {
  for (const changeAtNextSignIn of [true, false]) {
    const google = fakeGoogle(() => ({ status: 200, body: { id: 'a/b?c' } }));
    const password = madeUpPassword();
    const result = await sendPasswordReset(
      google.client,
      { userId: 'a/b?c', password, changeAtNextSignIn },
      signal(),
      always,
    );
    assert.deepEqual(result, { outcome: 'done', reason: null });
    assert.equal(google.requests.length, 1);
    const [{ url, method, headers, body }] = google.requests;
    const boundary = headers['content-type'].split('boundary=')[1];
    assert.equal(url, 'https://www.googleapis.com/batch/admin/directory_v1');
    assert.equal(method, 'POST');
    // Compare a proof and not the bytes, so a failed test prints no password.
    assert.ok(
      body ===
        [
          `--${boundary}`,
          'Content-Type: application/http',
          'Content-ID: <cc-1>',
          '',
          'PATCH /admin/directory/v1/users/a%2Fb%3Fc',
          'Content-Type: application/json; charset=UTF-8',
          '',
          JSON.stringify({
            password,
            changePasswordAtNextLogin: changeAtNextSignIn,
          }),
          `--${boundary}--`,
          '',
        ].join('\r\n'),
      'the bytes of the part differ',
    );
    assert.deepEqual(Object.keys(google.sent[0][0].body).toSorted(), [
      'changePasswordAtNextLogin',
      'password',
    ]);
  }
});

test('each answer after the send gives its one outcome from one request', async () => {
  const lost = (code) => Object.assign(new Error('lost'), { code });
  const cases = [
    ['done', null, { status: 200, body: { id: 'u1', suspended: true } }],
    // Google clearly refused the change. The old password stays.
    ['failed', 'request-failed', refusal(400, 'invalid')],
    ['failed', 'credential-rejected', refusal(401, 'authError')],
    ['failed', 'permission-denied', refusal(403, 'forbidden')],
    ['failed', 'policy-restricted', refusal(403, 'domainPolicy')],
    ['failed', 'not-found', refusal(404, 'notFound')],
    ['failed', 'request-failed', refusal(412, 'conditionNotMet')],
    ['failed', 'quota', refusal(429, 'rateLimitExceeded')],
    ['failed', 'quota', refusal(403, 'quotaExceeded')],
    [
      'failed',
      'quota',
      { ...refusal(429, 'rateLimitExceeded'), headers: { 'retry-after': '0' } },
    ],
    // Google can hold the new password after each of these.
    ['unknown', 'provider-unavailable', refusal(500, 'backendError')],
    ['unknown', 'provider-unavailable', refusal(503, 'backendError')],
    ['unknown', 'permission-denied', refusal(403, 'backendError')],
    ['unknown', 'provider-unavailable', refusal(501, 'notImplemented')],
    ['unknown', 'provider-unavailable', { status: 520 }],
    ['unknown', 'network-failure', null],
    ['unknown', 'invalid-response', { status: 200, body: { id: 'u2' } }],
    ['unknown', 'invalid-response', { status: 200, body: {} }],
    ['unknown', 'invalid-response', { status: 204 }],
    ['unknown', 'invalid-response', { status: 200, raw: '<html></html>' }],
    // The batch client follows a page token with the same part.
    [
      'unknown',
      'invalid-response',
      { status: 200, body: { id: 'u1', nextPageToken: 'page-2' } },
    ],
  ];
  const outerCases = [
    ['failed', 'credential-rejected', { status: 401 }],
    ['failed', 'quota', { status: 429 }],
    ['unknown', 'provider-unavailable', { status: 503 }],
    ['unknown', 'request-failed', { status: 400 }],
    ['unknown', 'invalid-response', { status: 200, data: 'no parts' }],
    ['unknown', 'network-failure', lost('ECONNRESET')],
    ['unknown', 'network-failure', lost('TimeoutError')],
  ];
  for (const [outcome, reason, answer] of cases) {
    const { google, password, result } = await send(() => answer);
    const label = `${outcome} ${JSON.stringify(answer)}`;
    assert.deepEqual(result, { outcome, reason }, label);
    assert.equal(google.requests.length, 1, label);
    assertUnheld(password, result, label);
  }
  for (const [outcome, reason, answer] of outerCases) {
    const { google, result } = await send(always, { outer: () => answer });
    const label = `outer ${inspect(answer)}`;
    assert.deepEqual(result, { outcome, reason }, label);
    assert.equal(google.requests.length, 1, label);
  }
});

test('a fault before the send is Failed, and no request leaves', async () => {
  const done = () => ({ status: 200, body: { id: 'u1' } });
  for (const [label, options, reason] of [
    ['a refused gate', { mayLeave: () => false }, 'interrupted'],
    ['an ended signal', { abort: AbortSignal.abort() }, 'interrupted'],
    ['a path outside the allowlist', { userId: '' }, 'request-failed'],
    [
      'a gate that throws',
      {
        mayLeave: () => {
          throw new Error('the clock failed');
        },
      },
      'request-failed',
    ],
  ]) {
    const { google, result } = await send(done, options);
    assert.deepEqual(result, { outcome: 'failed', reason }, label);
    assert.equal(google.requests.length, 0, label);
  }
  // The gate runs once, right before the one request, and it gets no request data.
  const google = fakeGoogle(done);
  const asked = [];
  await sendPasswordReset(
    google.client,
    { userId: 'u1', password: madeUpPassword(), changeAtNextSignIn: true },
    signal(),
    (...values) => {
      asked.push([values, google.requests.length]);
      return true;
    },
  );
  assert.deepEqual(asked, [[[], 0]]);
  assert.equal(google.requests.length, 1);
});

test('an abort during the send is Unknown', async () => {
  const stopping = new AbortController();
  let requests = 0;
  const client = {
    request: ({ body }) => {
      requests += 1;
      return new Promise((_resolve, reject) => {
        stopping.signal.addEventListener('abort', () =>
          reject(
            Object.assign(new Error(body), {
              name: 'AbortError',
              config: { body },
            }),
          ),
        );
        setImmediate(() => stopping.abort());
      });
    },
  };
  const password = madeUpPassword();
  const result = await sendPasswordReset(
    client,
    { userId: 'u1', password, changeAtNextSignIn: true },
    stopping.signal,
    always,
  );
  assert.deepEqual(result, { outcome: 'unknown', reason: 'network-failure' });
  assert.equal(requests, 1);
  assertUnheld(password, result, 'an abort');
});

test('no answer of the send holds the password, also when an error holds the request', async () => {
  /** A transport error as gaxios builds it: the config and a deep cause hold the request. */
  const transportError = (options, extra) =>
    Object.assign(
      new Error(`request failed: ${options.body}`, {
        cause: Object.assign(new Error(options.body), { config: options }),
      }),
      { config: options, ...extra },
    );
  const echoed = (status) => (part) => ({
    status,
    body: {
      id: part.key,
      error: { message: part.body.password, errors: [part.body] },
    },
  });
  for (const [label, outcome, answer, outer] of [
    ['an error without an answer', 'unknown', always, transportError],
    [
      'an error with a cut 2xx answer',
      'unknown',
      always,
      (options) =>
        transportError(options, {
          response: { status: 200, headers: {}, data: options.body },
        }),
    ],
    [
      'an error with a 503 answer',
      'unknown',
      always,
      (options) =>
        transportError(options, {
          response: { status: 503, headers: {}, data: options.body },
        }),
    ],
    [
      'an outer refusal that repeats the request',
      'unknown',
      always,
      (options) => ({ status: 400, data: options.body }),
    ],
    ['a 2xx answer that repeats it', 'done', echoed(200)],
    ['a refusal that repeats it', 'failed', echoed(400)],
    ['a server fault that repeats it', 'unknown', echoed(503)],
  ]) {
    const { google, password, result } = await send(answer, {
      outer: outer && ((_round, options) => outer(options)),
    });
    assert.deepEqual(Object.keys(result), ['outcome', 'reason'], label);
    assert.equal(result.outcome, outcome, label);
    assert.equal(google.requests.length, 1, label);
    assertUnheld(password, result, label);
  }
});

test('the role read refuses a customer that is no customer ID before a request', async (t) => {
  const minted = t.mock.method(JWT.prototype, 'getAccessToken', async () => {
    throw new Error('no token is needed');
  });
  for (const customerId of ['my_customer', '', 'C0123456/users', '../C0123456'])
    await assert.rejects(
      new GoogleUserReader().holdsAdminRole(
        credential,
        customerId,
        'u1',
        signal(),
      ),
      { name: 'ZodError' },
      customerId,
    );
  assert.equal(minted.mock.callCount(), 0);
});
