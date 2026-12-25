import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before, beforeEach } from 'node:test';
import tls from 'node:tls';
import { MOCK_GOOGLE_HOSTS } from './admin-sdk-mock-fixture.mjs';
import { createGate } from './google-read-gate.mjs';
import { createGateCertificates } from './google-read-gate-fixture.mjs';

const OAUTH = 'oauth2.googleapis.com';
const ADMIN = 'admin.googleapis.com';
const WWW = 'www.googleapis.com';
const USERS = '/admin/directory/v1/users';
const scope = (name) =>
  `https://www.googleapis.com/auth/admin.directory.${name}`;
const READ = scope('user.readonly');
const WRITE = scope('user');

/** Each request that reached the stand-in for Google. */
const received = [];
let answer;
let directory;
let google;
let gate;
let certificates;

/** Listen on a free loopback port and return it. */
async function portOf(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

const connectTo = (port, trusted) => ({
  port,
  ca: trusted,
  agent: new https.Agent({ keepAlive: false }),
  lookup: (_name, _options, done) =>
    done(null, [{ address: '127.0.0.1', family: 4 }]),
});

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'cc-read-gate-'));
  certificates = await createGateCertificates(directory);
  google = https.createServer(certificates, async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const { method, url: path, headers } = request;
    received.push({ method, host: headers.host, path, headers, body });
    const { status = 200, type = 'application/json', text = '{}' } = answer();
    response.writeHead(status, { 'content-type': type, 'retry-after': '7' });
    response.end(text);
  });
  gate = createGate({
    ...certificates,
    connect: connectTo(await portOf(google), certificates.ca),
  });
  await portOf(gate.server);
});
beforeEach(() => {
  received.length = 0;
  answer = () => ({});
});
after(async () => {
  for (const server of [gate.server, google]) {
    server.close();
    server.closeAllConnections();
  }
  await rm(directory, { recursive: true, force: true });
});

/** Send exact bytes to a gate and return the text of its answer. */
const send = (text, { cut = false, server = gate.server } = {}) =>
  new Promise((resolve, reject) => {
    const { port } = server.address();
    const { ca } = certificates;
    const socket = tls.connect({ port, ca, servername: ADMIN }, () =>
      cut ? socket.end(text) : socket.write(text),
    );
    let reply = '';
    socket.on('data', (chunk) => (reply += chunk));
    socket.on('error', reject);
    socket.on('close', () => resolve(reply));
  });
const statusOf = (reply) => Number(/^HTTP\/1\.1 (\d{3})/.exec(reply)?.[1]);

/** One HTTP request as text. */
const message = (line, host, headers = {}, body = '') =>
  [
    `${line} HTTP/1.1`,
    `Host: ${host}`,
    'Connection: close',
    ...(body && !headers['Transfer-Encoding']
      ? [`Content-Length: ${Buffer.byteLength(body)}`]
      : []),
    ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
    '',
    body,
  ].join('\r\n');
const encode = (value) =>
  Buffer.from(
    typeof value === 'string' ? value : JSON.stringify(value),
  ).toString('base64url');
const assertion = (claims) =>
  [encode({ alg: 'RS256' }), encode(claims), 'c2lnbmVk'].join('.');
const claims = (value) => ({
  iss: 'robot@example.org',
  scope: value,
  aud: `https://${OAUTH}/token`,
  exp: 3600,
  iat: 0,
  sub: 'admin@example.org',
});
const GRANT =
  'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer';
const token = (body, headers) => message('POST /token', OAUTH, headers, body);
const tokenOf = (value) => token(`${GRANT}&assertion=${assertion(value)}`);

const PART = 'Content-Type: application/http\r\nContent-ID: <cc-1>';
const part = (line, { head = PART, rest = '\r\n' } = {}) =>
  `--b1\r\n${head}\r\n\r\n${line}\r\n${rest}`;
const batchOf = (body, headers = {}) =>
  message(
    'POST /batch/admin/directory_v1',
    WWW,
    { 'Content-Type': 'multipart/mixed; boundary=b1', ...headers },
    body,
  );
const batch = (...parts) => batchOf(`${parts.join('')}--b1--\r\n`);
const GET = `GET ${USERS}/1`;
/** The body of one HTTP request in chunks. */
const chunked = (body) => `${body.length.toString(16)}\r\n${body}\r\n0\r\n\r\n`;

test('a permitted request of each form reaches Google as the gate read it', async () => {
  const both = `${scope('customer.readonly')} ${scope('domain.readonly')}`;
  const path = `${USERS}?customer=C0123456&fields=users%28id%29`;
  const authorization = ['Bearer', 'made-up'].join(' ');
  const reads = [`${USERS}/1?projection=full`, `${USERS}/a%40example.org`];
  for (const text of [
    tokenOf(claims(both)),
    message('POST /tokeninfo', OAUTH, { Authorization: authorization }),
    message(`GET ${path}`, ADMIN, {
      Authorization: authorization,
      'X-Unknown': 'one',
    }),
    batchOf(`${reads.map((read) => part(`GET ${read}`)).join('')}--b1--\r\n`, {
      Authorization: authorization,
    }),
  ]) {
    const reply = await send(text);
    assert.equal(statusOf(reply), 200);
    assert.match(reply, /retry-after: 7/i);
  }
  assert.deepEqual(
    received.map((request) => [request.method, request.host, request.path]),
    [
      ['POST', OAUTH, '/token'],
      ['POST', OAUTH, '/tokeninfo'],
      ['GET', ADMIN, path],
      ['POST', WWW, '/batch/admin/directory_v1'],
    ],
  );
  const [first, ...others] = received;
  assert.equal(first.body, `${GRANT}&assertion=${assertion(claims(both))}`);
  assert.equal(first.headers.authorization, undefined);
  for (const { headers } of others)
    assert.equal(headers.authorization, authorization);
  assert.equal(others[1].headers['x-unknown'], undefined);
  // The Google client names the form type also for the token check, which has no body.
  for (const { headers } of [first, others[0]])
    assert.match(
      headers['content-type'],
      /^application\/x-www-form-urlencoded/,
    );
  assert.deepEqual(
    [...others[2].body.matchAll(/^(\S+ \S+)\r$/gm)]
      .map((match) => match[1])
      .filter((line) => /^[A-Z]+ \//.test(line)),
    reads.map((read) => `GET ${read}`),
  );
});

/** The requests of one rule. No one of them may reach Google. */
const REFUSED = {
  'a token with a write scope': [
    401,
    ...['user', 'orgunit', 'userschema', 'user.security'].map((name) =>
      tokenOf(claims(scope(name))),
    ),
    tokenOf(claims(scope('rolemanagement.readonly'))),
    tokenOf(claims(READ.replace('user', 'USER'))),
    tokenOf(claims([WRITE])),
    tokenOf(claims('')),
  ],
  'a token with a write scope beside a read scope': [
    401,
    tokenOf(claims(`${READ} ${WRITE}`)),
    tokenOf(claims(`${WRITE} ${READ}`)),
  ],
  'two scopes with another separator': [
    401,
    ...['\t', '\n', ',', '+', '  ', '\u00a0', '%20'].map((separator) =>
      tokenOf(claims(`${READ}${separator}${WRITE}`)),
    ),
    tokenOf(claims(`${READ} `)),
  ],
  'an assertion that the gate cannot read': [
    401,
    token(''),
    token(`${GRANT}&assertion=`),
    token(`${GRANT}&assertion=${encode({})}.${encode(claims(READ))}`),
    tokenOf('no json'),
    tokenOf('null'),
  ],
  'claims with a second spelling': [
    401,
    // One reader takes the first of two equal names, and another reader takes the last.
    tokenOf(`{"scope":"${WRITE}","scope":"${READ}"}`),
    tokenOf(`{"scope": "${READ}"}`),
    tokenOf(`{"scope":"${READ.replace('u', '\\u0075')}"}`),
    token(
      `${GRANT}&assertion=${assertion(claims(READ)).replace(/\.(\w+)$/, '=.$1')}`,
    ),
  ],
  'a claim with an unknown name': [
    401,
    tokenOf({ ...claims(READ), Scope: WRITE }),
    tokenOf({ ...claims(READ), target_audience: 'https://example.org' }),
  ],
  'a second assertion or another field': [
    401,
    ...['&assertion=', '&%61ssertion=', '&Assertion=', ';assertion='].map(
      (name) =>
        token(
          `${GRANT}&assertion=${assertion(claims(READ))}${name}${assertion(claims(WRITE))}`,
        ),
    ),
    token(`assertion=${assertion(claims(WRITE))}&${GRANT}`),
    token(`${GRANT}&assertion=${assertion(claims(READ))}&scope=${WRITE}`),
  ],
  'a direct write': [
    403,
    ...['POST', 'PUT', 'PATCH', 'DELETE'].flatMap((method) => [
      message(`${method} ${USERS}/1`, ADMIN),
      message(`${method} ${USERS}/1`, ADMIN, {}, '{"suspended":true}'),
    ]),
    message('HEAD /token', OAUTH),
  ],
  'a read with a body': [
    403,
    message(GET, ADMIN, {}, '{"suspended":true}'),
    message('POST /tokeninfo', OAUTH, {}, 'access_token=made-up'),
  ],
  'a batch with a write between reads': [
    403,
    ...['POST', 'PUT', 'PATCH', 'DELETE', 'patch', 'Get'].map((method) =>
      batch(part(GET), part(`${method} ${USERS}/1`), part(GET)),
    ),
  ],
  'a query name that starts with a dollar sign': [
    403,
    ...['$httpMethod', '%24httpMethod', '%24HTTPMETHOD', '%24.xgafv'].flatMap(
      (name) => [
        message(`${GET}?${name}=PATCH`, ADMIN),
        batch(part(GET), part(`${GET}?projection=full&${name}=PATCH`)),
      ],
    ),
  ],
  'a query with a second spelling': [
    403,
    ...['%66ields=id', '%2524httpMethod=PATCH', 'a=1&&b=2', 'fields=%2c']
      .concat(['fields', 'fields=id?a=1', '+%24httpMethod=PUT', 'x.method=PUT'])
      .flatMap((query) => [
        message(`${GET}?${query}`, ADMIN),
        batch(part(`${GET}?${query}`)),
      ]),
  ],
  'a header that overrides the method': [
    403,
    ...['X-HTTP-Method-Override', 'x-http-method', 'X-METHOD-OVERRIDE'].flatMap(
      (name) => [
        message(GET, ADMIN, { [name]: 'PATCH' }),
        message('POST /tokeninfo', OAUTH, { [name]: 'PATCH' }),
        batchOf(`${part(GET)}--b1--\r\n`, { [name]: 'PATCH' }),
      ],
    ),
  ],
  'a part with a header, a body, or another type': [
    403,
    batch(part(GET, { rest: 'X-HTTP-Method-Override: PATCH\r\n\r\n' })),
    batch(part(GET, { rest: '\r\n{"suspended":true}\r\n' })),
    batch(part(GET, { head: `${PART}\r\nX-HTTP-Method-Override: PATCH` })),
    batch(part(`${GET} HTTP/1.1`)),
    batch(part(GET, { head: 'Content-Type: application/json' })),
  ],
  'a nested multipart body': [
    403,
    batch(
      part(GET),
      part(`--b2\r\n${PART}\r\n\r\nPATCH ${USERS}/1`, {
        head: 'Content-Type: multipart/mixed; boundary=b2',
        rest: '\r\n--b2--\r\n',
      }),
    ),
    batch(part(GET, { rest: `\r\n--b2\r\n${PART}\r\n\r\nPATCH ${USERS}/1` })),
  ],
  'a batch that the gate cannot read in full': [
    403,
    batchOf(part(GET)),
    batchOf('--b1--\r\n'),
    batchOf(`before\r\n${part(GET)}--b1--\r\n`),
    batchOf(`${part(GET)}--b1--\r\n${part(`PATCH ${USERS}/1`)}`),
    batchOf(`${part(GET)}--b1--\r\n`.replaceAll('\r\n', '\n')),
    batchOf(`${part(GET)}--B1--\r\n`),
    ...['multipart/mixed', 'multipart/mixed; boundary=b1; boundary=b2'].map(
      (type) => batchOf(`${part(GET)}--b1--\r\n`, { 'Content-Type': type }),
    ),
  ],
  'another host or path': [
    403,
    ...MOCK_GOOGLE_HOSTS.filter((host) => host !== ADMIN).map((host) =>
      message(GET, host),
    ),
    ...['example.org', 'ADMIN.googleapis.com', `${ADMIN}:443`, `${ADMIN}.`].map(
      (host) => message(GET, host),
    ),
    ...['/TOKEN', '/token/', '/token?a=1', '//token', '/oauth2/v4/token'].map(
      (path) => tokenOf(claims(WRITE)).replace('/token', path),
    ),
    batch(part(GET)).replace(WWW, ADMIN),
    batch(part(GET)).replace('directory_v1', 'Directory_v1'),
    batch(part(GET)).replace('/batch', '/upload/../batch'),
    // A host that holds a part of the path.
    message('GET /directory/v1/users', `${ADMIN}/admin`),
    ...['/batch', '/batch/admin'].map((start) =>
      batch(part(GET)).replace(start, '').replace(WWW, `${WWW}${start}`),
    ),
    message(`GET https://${WWW}${USERS}`, ADMIN),
    batch(part(`GET https://${ADMIN}${USERS}/1`)),
    batch(part(`GET //${ADMIN}${USERS}/1`)),
  ],
  'a body in chunks or in another encoding': [
    403,
    ...[{ 'Transfer-Encoding': 'chunked' }, { 'Content-Encoding': 'gzip' }].map(
      (headers) =>
        batchOf(
          headers['Transfer-Encoding']
            ? chunked(`${part(GET)}--b1--\r\n`)
            : `${part(GET)}--b1--\r\n`,
          headers,
        ),
    ),
    message(GET, ADMIN, { 'Transfer-Encoding': 'chunked' }, chunked('{}')),
  ],
};
for (const [rule, [status, ...messages]] of Object.entries(REFUSED))
  test(`the gate refuses ${rule}, and nothing leaves`, async () => {
    for (const text of messages) {
      const reply = await send(text);
      assert.equal(received.length, 0, `A request left: ${text}`);
      assert.equal(statusOf(reply), status, `${text}\n\n${reply}`);
      if (status === 401)
        assert.match(reply, /{"error":"unauthorized_client"}/);
    }
  });

test('a request that ends early or breaks the protocol never leaves', async () => {
  const whole = batch(part(GET));
  await send(whole.slice(0, -4), { cut: true });
  const both = chunked(`${part(GET)}--b1--\r\n`);
  for (const text of [
    message(`patch ${USERS}/1`, ADMIN),
    batchOf(both, { 'Transfer-Encoding': 'chunked', 'Content-Length': '4' }),
  ])
    assert.equal(statusOf(await send(text)), 400);
  assert.equal(received.length, 0);
});

test('a token in chunks is refused as each other token', async () => {
  const body = `${GRANT}&assertion=${assertion(claims(READ))}`;
  const text = token(chunked(body), { 'Transfer-Encoding': 'chunked' });
  assert.equal(statusOf(await send(text)), 401);
  assert.equal(received.length, 0);
});

test('Google without a trusted certificate gets no request, and the app gets no answer', async () => {
  const { port } = google.address();
  const other = createGate({
    ...certificates,
    connect: connectTo(port, undefined),
  });
  await portOf(other.server);
  try {
    assert.equal(await send(message(GET, ADMIN), other), '');
    assert.equal(received.length, 0);
    assert.deepEqual(other.counts['read users'].statuses, { none: 1 });
  } finally {
    other.server.close();
  }
});

test('the counts hold each kind, its answers, and its quota answers, and no value of a request', async () => {
  const quota = '{"error":{"errors":[{"reason":"userRateLimitExceeded"}]}}';
  const before = structuredClone(gate.counts);
  const from = (kind, key) =>
    gate.counts[kind][key] - (before[kind]?.[key] ?? 0);
  const secret = 'person%40example.org';
  const read = message(`GET ${USERS}/${secret}?fields=id`, ADMIN);
  for (const [status, text] of [
    [429, '{}'],
    [403, quota],
    [403, '{"error":{"errors":[{"reason":"forbidden"}]}}'],
  ]) {
    answer = () => ({ status, text });
    assert.equal(statusOf(await send(read)), status);
  }
  assert.equal(from('read users', 'sent'), 3);
  assert.equal(from('read users', 'quotaAnswers'), 2);
  answer = () => ({
    type: 'multipart/mixed; boundary=r1',
    text: ['200 OK', '429 Too Many', `403 Forbidden\r\n\r\n${quota}`]
      .map((line) => `--r1\r\n${PART}\r\n\r\nHTTP/1.1 ${line}\r\n`)
      .join(''),
  });
  await send(batch(part(GET), part(GET), part(GET)));
  assert.equal(from('batch', 'sent'), 1);
  assert.equal(from('batch', 'parts'), 3);
  assert.equal(from('batch', 'quotaAnswers'), 2);
  await send(tokenOf(claims(WRITE)));
  assert.equal(from('token', 'refused'), 1);
  const text = JSON.stringify(gate.counts);
  assert.doesNotMatch(text, /example|C0123456|users\/|assertion|made-up|%/);
  for (const count of Object.values(gate.counts))
    for (const key of ['requestBytes', 'responseBytes', 'durationMs'])
      assert.equal(typeof count[key], 'number', key);
});
