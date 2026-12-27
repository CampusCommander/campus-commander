/**
 * Tests of the request guard of the live scripts: Google receives what the guard read, or nothing.
 * A server on this computer stands in for Google, and each request goes through the real client.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import test from 'node:test';
import { OAuth2Client } from 'google-auth-library';
import {
  ACCOUNT,
  SUBJECT,
  SUBJECT_ID,
  TEST_USER,
  batchOf,
  reply,
  runApp,
} from './user-account-fixture.mjs';

const { CATEGORY, DIRECTORY, requireRequest, send } = await import(
  './user-account-live.mjs'
);
const { allowsSignOutRequest, openApp, runSignOut, sentRequest } = await import(
  './user-signout-live.mjs'
);
const { runPassword } = await import('./user-password-live.mjs');
const { requireRequest: requireScaleRequest } = await import(
  './scale-domain.mjs'
);

const own = `${DIRECTORY}/users/${ACCOUNT.id}`;
const byAddress = `${DIRECTORY}/users/${encodeURIComponent(TEST_USER)}`;
const category = `${DIRECTORY}/customer/my_customer/schemas/${CATEGORY}`;
const target = {
  baseUrl: DIRECTORY,
  testUser: TEST_USER,
  subject: SUBJECT,
  allows: allowsSignOutRequest,
  state: { first: ACCOUNT, unknownIsFree: false },
};
/** The target of the first two checks, and the one of the scale script. */
const account = { ...target, allows: undefined };
const scope = {
  baseUrl: DIRECTORY,
  domain: 'district.example.org',
  root: '/campus-commander-root',
  subject: SUBJECT,
  outside: new Set(),
};

/** Three good requests. Each test below changes one of them. */
const read = { method: 'GET', url: byAddress, params: { projection: 'full' } };
const write = { method: 'PATCH', url: own, data: { suspended: false } };
const signOutOf = (id) =>
  batchOf([
    { method: 'POST', path: `/admin/directory/v1/users/${id}/signOut` },
  ]);
const inheriting = (value, options) =>
  Object.assign(Object.create(value), options);

/**
 * Start the server. Each origin of the client leads to it, so nothing leaves this computer. A batch
 * gets an answer with one part, as from Google.
 */
async function startGoogle(t) {
  const received = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    received.push([request.method, decodeURIComponent(request.url), body]);
    const isBatch = request.url.startsWith('/batch/');
    const { headers, data } = reply(204);
    const type = isBatch ? headers.get('content-type') : 'application/json';
    response.writeHead(200, { 'content-type': type });
    response.end(isBatch ? data : '{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close() && server.closeAllConnections());
  const client = new OAuth2Client();
  const expiry = Date.now() + 3_600_000;
  client.setCredentials({ access_token: 'fixture', expiry_date: expiry });
  client.transporter.defaults.fetchImplementation = (url, init) =>
    fetch(
      `http://127.0.0.1:${server.address().port}${url.pathname}${url.search}`,
      init,
    );
  return { client, received };
}

/**
 * The same with the guard of `openApp` in front of the client, until the test ends. A request inside
 * `callApp` belongs to a function of the app. Each other request belongs to the script.
 */
async function startGuarded(t) {
  const { request } = OAuth2Client.prototype;
  t.after(() => (OAuth2Client.prototype.request = request));
  const callApp = openApp(target, () => undefined);
  return { callApp, ...(await startGoogle(t)) };
}

/** Send each form through the client. None may reach the server. */
async function assertNoneSent(t, forms) {
  const { client, received } = await startGuarded(t);
  for (const [label, options] of forms) {
    await assert.rejects(
      client.request(options),
      { code: 'request-refused' },
      label,
    );
    assert.deepEqual(received, [], label);
  }
}

// Google reads `$httpMethod` in a query as the method of the request.
const serializer = { paramsSerializer: () => '$httpMethod=DELETE' };

test('a serializer of the query gives no request', (t) =>
  assertNoneSent(t, [['serializer', { ...read, ...serializer }]]));

test('an adapter gives no request', (t) => {
  const adapter = (config, next) => next({ ...config, method: 'DELETE' });
  return assertNoneSent(t, [['adapter', { ...read, adapter }]]);
});

test('an option that a read inherits gives no request', (t) =>
  assertNoneSent(t, [['inherited', inheriting(serializer, read)]]));

test('data that a batch inherits gives no request', (t) => {
  const { body } = signOutOf(SUBJECT_ID);
  const batch = inheriting({ data: body }, signOutOf(ACCOUNT.id));
  return assertNoneSent(t, [['inherited data', batch]]);
});

/** A property that answers `first` for some reads, and `later` from then on. */
const changing = (options, name, first, later, reads) =>
  Object.defineProperty({ ...options }, name, {
    enumerable: true,
    get: () => ((reads -= 1) < 0 ? later : first),
  });
/** An option with a good name and a good value that a loop over the options does not list. */
const hidden = (options) =>
  Object.defineProperty({ ...options }, 'timeout', { value: 5 });
/** A batch of the app whose part holds no whole JSON text. */
const brokenBatch = () => {
  const path = new URL(write.url).pathname;
  const batch = batchOf([{ method: 'PATCH', path, body: write.data }]);
  return { ...batch, body: batch.body.replace(':false}', '') };
};

test('each other form of an unread option gives no request', (t) =>
  assertNoneSent(t, [
    ...[1, 2, 3].map((reads) => [
      `a method that changes after ${reads} reads`,
      changing(read, 'method', 'GET', 'DELETE', reads),
    ]),
    [
      'a query object with another method',
      { ...read, params: new URLSearchParams({ $httpMethod: 'DELETE' }) },
    ],
    ['a class', Object.assign(new (class Options {})(), read)],
    ['a base URL', { ...read, baseURL: 'https://other.example.org' }],
    ['a transport', { ...read, transport: { request: () => undefined } }],
    ['an agent', { ...read, agent: () => undefined }],
    [
      'a repeat with another method',
      { ...read, retryConfig: { retry: 1, httpMethodsToRetry: ['PATCH'] } },
    ],
    ['an interceptor', { ...read, interceptors: { request: [] } }],
    ['a status check', { ...read, validateStatus: () => true }],
    ['a symbol', { ...read, [Symbol('option')]: 1 }],
    ['a hidden option', hidden(read)],
    ['a batch part without JSON', brokenBatch()],
  ]));

/** The options that a direct request of a present caller holds. Google sees no `retry` or `timeout`. */
const PERMITTED = ['data', 'method', 'params', 'retry', 'timeout', 'url'];
/** Each option that gaxios 7.3.1 declares or reads. Look at a new one before it joins the list. */
const GAXIOS_OPTIONS =
  'adapter agent baseURL body cert data duplex errorRedactor fetchImplementation follow headers key maxContentLength maxRedirects method multipart noProxy onUploadProgress params paramsSerializer proxy responseType retry retryConfig signal size timeout url validateStatus'.split(
    ' ',
  );

test('the guard knows each option that the installed gaxios reads', () => {
  // The client of Google loads this one.
  const { resolve } = createRequire(import.meta.resolve('google-auth-library'));
  const source = (name) =>
    readFileSync(new URL(name, `file://${resolve('gaxios')}`), 'utf8');
  const [, declared] =
    /interface GaxiosOptions extends RequestInit \{\n(.*?)\n\}/s.exec(
      source('common.d.ts'),
    );
  const code = source('gaxios.js') + source('retry.js') + source('common.js');
  // In retry.js, `config` alone is the value of `retryConfig`.
  const reads =
    /(?:\bopts|\boptions|\bdefaults|(?:err|this|data)\.config)\??\.(\w+)/g;
  const found = [
    ...declared.matchAll(/^ {4}(\w+)\??:/gm),
    ...code.matchAll(reads),
    ...code.matchAll(/'(\w+)' in opts\b/g),
  ].map(([, name]) => name);
  assert.deepEqual([...new Set(found)].sort(), GAXIOS_OPTIONS);

  // The value is plain, so the name alone decides.
  for (const name of GAXIOS_OPTIONS.filter((one) => !PERMITTED.includes(one)))
    assert.deepEqual(sentRequest({ ...read, [name]: 'x' }), {}, name);
});

test('each permitted option has a present caller', async (t) => {
  const used = new Set();
  const answers = (options, next) => {
    if (!options.url.includes('/batch/'))
      for (const name of Object.keys(options)) used.add(name);
    return next();
  };
  for (const check of [runSignOut, runPassword]) {
    const { evidence } = await runApp(t, check, { answers });
    assert.equal(evidence.status, 'passed');
  }
  assert.deepEqual([...used].sort(), PERMITTED);
});

test('a time limit is a number, and no request repeats', () => {
  const passes = (options) =>
    requireRequest(sentRequest({ ...read, ...options }), target);
  passes({ timeout: 25_000, retry: false });
  for (const options of [
    { timeout: '25000' },
    { timeout: { valueOf: 1 } },
    { retry: true },
    { retry: 3 },
    { retry: null },
  ])
    assert.throws(() => passes(options), { code: 'request-refused' });
});

/** Each form of `suspended: false` that a comparison and the JSON text can read in two ways. */
const unplainBodies = () => {
  const toJSON = () => ({ primaryEmail: SUBJECT });
  const body = { suspended: false };
  return [
    ['a changing field', changing(body, 'suspended', false, true, 20)],
    ['an own toJSON', { ...body, toJSON }],
    ['an inherited toJSON', inheriting({ toJSON }, body)],
    [
      'a hidden toJSON',
      Object.defineProperty({ ...body }, 'toJSON', { value: toJSON }),
    ],
    ['a symbol', { ...body, [Symbol('field')]: 1 }],
    ['a class', Object.assign(new (class Body {})(), body)],
  ];
};

test('a body or a query that is not plain at each level gives no request', async (t) => {
  await assertNoneSent(t, [
    ...unplainBodies().map(([label, data]) => [label, { ...write, data }]),
    [
      'a field that a list hides',
      { ...write, data: { ...write.data, length: 1 } },
    ],
  ]);
  // The guards below read the values of a category by their names only.
  const { client, received } = await startGoogle(t);
  const refused = (request, label) =>
    assert.rejects(
      send(client, request, account, 1000),
      { code: 'request-refused' },
      `${request.method}: ${label}`,
    );
  const withValue = (value) => ({
    method: 'PATCH',
    url: byAddress,
    data: { customSchemas: { [CATEGORY]: { One: value } } },
  });
  const list = Object.assign(['x'], { name: 'x' });
  for (const [label, value] of [
    ...unplainBodies(),
    ['a date', new Date(0)],
    ['a list with a name', list],
    ['a list with a gap', Array(2).fill('x', 1)],
    ['a list that holds undefined', ['x', undefined]],
    ['a list of another kind', new (class List extends Array {})('x')],
    ['a list that holds a date', [new Date(0)]],
    ['a large number', 1n],
  ]) {
    await refused(withValue(value), label);
    await refused({ ...read, params: { fields: value } }, label);
  }
  // The JSON text says something else than each of these.
  for (const value of [undefined, NaN, -0])
    await refused(withValue(value), String(value));
  assert.deepEqual(received, []);
});

test('a script sends no request with a part that its guard does not read', async (t) => {
  const { client, received } = await startGoogle(t);
  const dollar = { params: { $httpMethod: 'DELETE' } };
  const data = { suspended: false };
  const refused = (request, where, guard) =>
    assert.rejects(
      send(client, request, where, 1000, guard),
      { code: 'request-refused' },
      JSON.stringify(request),
    );
  const stranger = `${DIRECTORY}/users/another-user`;
  for (const request of [
    { ...read, ...dollar },
    // The rule holds for each name with this sign, not for one name.
    { ...read, params: { $ct: 'text/plain' } },
    { ...read, params: '$httpMethod=DELETE' },
    { ...read, data },
    { method: 'PATCH', url: byAddress, data, ...dollar },
    { method: 'PATCH', url: byAddress, data, params: { fields: 'id' } },
    { method: 'DELETE', url: category, data },
    { method: 'DELETE', url: category, params: { fields: 'id' } },
    // As the name of a property, this list reads as its one text.
    { method: ['DELETE'], url: category, data },
  ])
    await refused(request, account);
  for (const request of [
    { method: 'GET', url: stranger, ...dollar },
    { method: 'GET', url: `${DIRECTORY}/users`, ...dollar },
    { method: 'GET', url: stranger, data },
  ])
    await refused(request, scope, requireScaleRequest);
  assert.deepEqual(received, []);
});

/** What the server receives for the three good requests. */
const at = (url) => decodeURIComponent(new URL(url).pathname);
const READ = ['GET', `${at(read.url)}?projection=full`, ''];
const WRITE = ['PATCH', at(write.url), '{"suspended":false}'];

test('each present request leaves as the guard read it', async (t) => {
  const { client, received } = await startGuarded(t);
  const batch = signOutOf(ACCOUNT.id);
  for (const options of [
    read,
    { ...read, timeout: 25_000, retry: false },
    inheriting(null, read),
    write,
    batch,
  ])
    await client.request(options);
  assert.deepEqual(received, [
    READ,
    READ,
    READ,
    WRITE,
    ['POST', at(batch.url), batch.body],
  ]);
});

test('a change after the guard does not reach Google', async (t) => {
  const plain = await startGoogle(t);
  const change = (request) => {
    request.method = 'DELETE';
    request.url = `${DIRECTORY}/users/${SUBJECT_ID}`;
    request.data.recoveryEmail = 'x@example.org';
    request.params = { $httpMethod: 'DELETE' };
  };
  const byScript = { ...write, url: byAddress, data: { suspended: false } };
  const first = send(plain.client, byScript, account, 1000);
  change(byScript);
  await first;
  assert.deepEqual(plain.received, [['PATCH', at(byAddress), WRITE[2]]]);

  const { client, received } = await startGuarded(t);
  const guarded = { ...write, data: { suspended: false } };
  const second = client.request(guarded);
  change(guarded);
  await second;
  assert.deepEqual(received, [WRITE]);
});

// `openApp` sends a request of the app on a line of its own. Each write of the app is a batch.
test('a change in a function of the app does not reach Google', async (t) => {
  const { callApp, client, received } = await startGuarded(t);
  const batch = signOutOf(ACCOUNT.id);
  const options = { ...batch };
  const { answers } = await callApp(async () => {
    const sending = client.request(options);
    options.url = own;
    options.body = signOutOf(SUBJECT_ID).body;
    await sending;
  });
  assert.deepEqual(received, [['POST', at(batch.url), batch.body]]);
  // The stop at a limit reads the status of the part. The changed URL would give the outer 200.
  assert.equal(answers[0].httpStatus, 204);
});

test('live-guard-rest: a read whose params change after the send keeps the old values', async (t) => {
  const plain = await startGoogle(t);
  const byScript = {
    method: 'GET',
    url: byAddress,
    params: { projection: 'full' },
  };
  const first = send(plain.client, byScript, account, 1000);
  byScript.params.projection = 'minimal';
  byScript.params.$httpMethod = 'DELETE';
  await first;
  assert.deepEqual(plain.received, [READ]);

  const { callApp, client, received } = await startGuarded(t);
  const appRead = {
    method: 'GET',
    url: byAddress,
    params: { projection: 'full' },
  };
  await callApp(async () => {
    const sending = client.request(appRead);
    appRead.params.projection = 'minimal';
    appRead.params.$httpMethod = 'DELETE';
    await sending;
  });
  assert.deepEqual(received, [READ]);
});

/** A request that notes each read of its options. */
function noting(options) {
  const reads = [];
  const request = new Proxy(options, {
    get: (held, name) => reads.push(name) && held[name],
    getOwnPropertyDescriptor: (held, name) =>
      reads.push(name) && Object.getOwnPropertyDescriptor(held, name),
  });
  return { reads, request };
}

test('the guard reads each option once, and the client gets the frozen values that it read', async (t) => {
  const sent = [];
  const client = { request: async (options) => sent.push(options) };
  const data = { fields: [{ fieldName: 'One' }] };
  const byScript = noting({ method: 'POST', url: category, data });
  let judged = null;
  await send(client, byScript.request, account, 1000, (one) => (judged = one));
  assert.deepEqual(byScript.reads, ['method', 'url', 'data']);
  assert.equal(sent[0].data, judged.data);
  const { fields } = judged.data;
  for (const value of [judged, judged.data, fields, fields[0]])
    assert.ok(Object.isFrozen(value));

  // The client of Google writes its headers into the options, so they stay open for it alone.
  t.mock.method(OAuth2Client.prototype, 'request', client.request);
  openApp(target, () => undefined);
  const guarded = noting(write);
  await new OAuth2Client().request(guarded.request);
  assert.deepEqual(guarded.reads, ['method', 'url', 'data']);
  assert.ok(Object.isExtensible(sent[1]));
  assert.ok(Object.isFrozen(sent[1].data));
});
