/**
 * Unit tests of the guarded OrgUnit writes of the walk.
 *
 * The tests reach no stack. A stubbed control API and a stubbed request record each call, so a
 * guard case proves that it stops before the network. `mock-directory.ts` holds no browser call,
 * so the Node runner loads it by type stripping.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  DirectoryWriteError,
  deleteOrgUnit,
  directorySettings,
  insertOrgUnit,
  renameOrgUnit,
} from '../walks/lib/mock-directory.ts';

const CA = '-----BEGIN CERTIFICATE-----\nmock\n-----END CERTIFICATE-----\n';
const CUSTOMER = 'C0123456';
const WRITE_SCOPE = 'https://www.googleapis.com/auth/admin.directory.orgunit';

/** A settings value that names the two mock variables and the CA text. */
function settings(overrides = {}) {
  return {
    controlUrl: 'http://127.0.0.1:4100',
    googlePort: '4443',
    caFile: '/nonexistent/ca.pem',
    ca: CA,
    adminEmail: 'admin@example.org',
    ...overrides,
  };
}

/** One answer of the stubbed control API. */
function controlAnswer(status, body) {
  return { status, text: async () => JSON.stringify(body) };
}

/** A stubbed control API that records each call. */
function fakeFetch(record) {
  return async (url, init = {}) => {
    record.push({
      url,
      method: init.method ?? 'GET',
      body: init.body === undefined ? undefined : JSON.parse(init.body),
    });
    if (url.endsWith('/domains'))
      return controlAnswer(200, [{ customerId: CUSTOMER }]);
    if (url.includes('/tokens'))
      return controlAnswer(200, { access_token: 'mock-token' });
    if (url.endsWith('/index/flush')) return controlAnswer(200, {});
    return controlAnswer(404, {});
  };
}

/** A stubbed Google request that records each call and answers 200 with `{}`. */
function fakeRequest(record) {
  return (options, callback) => {
    const call = new EventEmitter();
    call.end = (payload) => {
      record.push({
        options,
        body: payload === undefined ? undefined : JSON.parse(payload),
      });
      const response = new EventEmitter();
      response.statusCode = 200;
      process.nextTick(() => {
        callback(response);
        response.emit('data', Buffer.from('{}'));
        response.emit('end');
      });
    };
    call.destroy = (error) => call.emit('error', error);
    return call;
  };
}

/** Run one write with a stubbed transport and answer both records. */
async function runWrite(write) {
  const control = [];
  const google = [];
  const answer = await write({
    fetchImpl: fakeFetch(control),
    requestImpl: fakeRequest(google),
    customerId: CUSTOMER,
  });
  return { answer, control, google };
}

/** Replace the given variables for one call, and restore them afterwards. */
async function withVariables(variables, run) {
  const saved = new Map();
  for (const [name, value] of Object.entries(variables)) {
    saved.set(name, process.env[name]);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return await run();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/** A temporary CA file for the settings guard. */
function caFile() {
  const folder = mkdtempSync(path.join(tmpdir(), 'mock-directory-'));
  const file = path.join(folder, 'ca.pem');
  writeFileSync(file, CA);
  return { folder, file };
}

/** One guard case: the write rejects, and neither transport records a call. */
async function guardCase(variables, pattern) {
  const control = [];
  const google = [];
  await withVariables(variables, async () => {
    await assert.rejects(
      insertOrgUnit('Walk Annex', '/Schools/Jones', {
        fetchImpl: fakeFetch(control),
        requestImpl: fakeRequest(google),
        customerId: CUSTOMER,
      }),
      pattern,
    );
  });
  assert.deepEqual(control, [], 'The guard case reached the control API.');
  assert.deepEqual(google, [], 'The guard case reached the Google host.');
}

test('an empty Google port throws before the request', async () => {
  const { file } = caFile();
  await guardCase(
    {
      CC_MOCK_GOOGLE_PORT: '',
      CC_MOCK_CA_FILE: file,
      CC_MOCK_CONTROL_PORT: '4100',
      CC_MOCK_ADMIN_EMAIL: 'admin@example.org',
    },
    /CC_MOCK_GOOGLE_PORT is empty/,
  );
});

test('a non-numeric Google port throws before the request', async () => {
  const { file } = caFile();
  await guardCase(
    {
      CC_MOCK_GOOGLE_PORT: '44x3',
      CC_MOCK_CA_FILE: file,
      CC_MOCK_CONTROL_PORT: '4100',
      CC_MOCK_ADMIN_EMAIL: 'admin@example.org',
    },
    /CC_MOCK_GOOGLE_PORT must hold the port digits only/,
  );
});

test('a missing CA file throws before the request', async () => {
  await guardCase(
    {
      CC_MOCK_GOOGLE_PORT: '4443',
      CC_MOCK_CA_FILE: '/nonexistent/mock-ca.pem',
      CC_MOCK_CONTROL_PORT: '4100',
      CC_MOCK_ADMIN_EMAIL: 'admin@example.org',
    },
    /CC_MOCK_CA_FILE names .* and the file is missing/,
  );
});

test('the settings read every variable of the start banner', () => {
  const { file } = caFile();
  const read = directorySettings({
    CC_MOCK_GOOGLE_PORT: '4443',
    CC_MOCK_CA_FILE: file,
    CC_MOCK_CONTROL_PORT: '4100',
    CC_MOCK_ADMIN_EMAIL: 'admin@example.org',
  });
  assert.equal(read.googlePort, '4443');
  assert.equal(read.ca, CA);
  assert.equal(read.adminEmail, 'admin@example.org');
  assert.equal(read.controlUrl, 'http://127.0.0.1:4100');
});

test('an insert names the Google host, pins loopback, and passes the CA', async () => {
  const { answer, control, google } = await runWrite((transport) =>
    insertOrgUnit('Walk Annex', '/Schools/Jones', {
      settings: settings(),
      ...transport,
    }),
  );
  assert.equal(answer.status, 200);
  assert.equal(google.length, 1);
  const { options, body } = google[0];
  assert.equal(options.host, 'admin.googleapis.com');
  assert.equal(options.port, 4443);
  assert.equal(options.ca, CA);
  assert.equal(options.servername, 'admin.googleapis.com');
  assert.equal(options.rejectUnauthorized, true);
  assert.equal(options.headers.host, 'admin.googleapis.com');
  assert.equal(options.headers.authorization, 'Bearer mock-token');
  assert.equal(
    options.path,
    `/admin/directory/v1/customer/${CUSTOMER}/orgunits`,
  );
  assert.equal(options.method, 'POST');
  assert.deepEqual(body, {
    name: 'Walk Annex',
    parentOrgUnitPath: '/Schools/Jones',
  });
  const addresses = await new Promise((resolve, reject) =>
    options.lookup('admin.googleapis.com', {}, (error, done) =>
      error ? reject(error) : resolve(done),
    ),
  );
  assert.deepEqual(addresses, [{ address: '127.0.0.1', family: 4 }]);
  const token = control.find((call) => call.url.includes('/tokens'));
  assert.deepEqual(token.body, {
    subject: 'admin@example.org',
    scopes: [WRITE_SCOPE],
  });
});

test('a rename sends PATCH with the new name and then flushes the index', async () => {
  const { control, google } = await runWrite((transport) =>
    renameOrgUnit('/Schools/Smith', 'Smith Elementary', {
      settings: settings(),
      ...transport,
    }),
  );
  assert.equal(google.length, 1);
  assert.equal(google[0].options.method, 'PATCH');
  assert.equal(
    google[0].options.path,
    `/admin/directory/v1/customer/${CUSTOMER}/orgunits/${encodeURIComponent('/Schools/Smith')}`,
  );
  assert.deepEqual(google[0].body, { name: 'Smith Elementary' });
  const flushes = control.filter((call) => call.url.endsWith('/index/flush'));
  assert.equal(flushes.length, 1);
  assert.equal(flushes[0].method, 'POST');
});

test('a delete sends DELETE on the encoded path and then flushes the index', async () => {
  const { control, google } = await runWrite((transport) =>
    deleteOrgUnit('/Schools/Smith Elementary', {
      settings: settings(),
      ...transport,
    }),
  );
  assert.equal(google.length, 1);
  assert.equal(google[0].options.method, 'DELETE');
  assert.equal(
    google[0].options.path,
    `/admin/directory/v1/customer/${CUSTOMER}/orgunits/${encodeURIComponent('/Schools/Smith Elementary')}`,
  );
  assert.equal(google[0].body, undefined);
  assert.equal(
    control.filter((call) => call.url.endsWith('/index/flush')).length,
    1,
  );
});

test('each write reads the customer from the control API before its token', async () => {
  const { control } = await runWrite((transport) =>
    insertOrgUnit('Walk Annex', '/Schools/Jones', {
      settings: settings(),
      ...transport,
      customerId: undefined,
    }),
  );
  assert.deepEqual(
    control.map((call) => call.url),
    [
      'http://127.0.0.1:4100/domains',
      'http://127.0.0.1:4100/domains/C0123456/tokens',
      'http://127.0.0.1:4100/domains/C0123456/index/flush',
    ],
  );
});

/** Generate a CA and two server identities for the TLS boundary tests. */
function tlsFixture() {
  const folder = mkdtempSync(path.join(tmpdir(), 'mock-directory-tls-'));
  const openssl = (...args) =>
    execFileSync('openssl', args, { cwd: folder, stdio: 'ignore' });
  openssl(
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '1',
    '-subj',
    '/CN=mock directory test CA',
    '-keyout',
    'ca.key',
    '-out',
    'ca.pem',
  );
  writeFileSync(
    path.join(folder, 'server.cnf'),
    '[server]\nsubjectAltName=DNS:admin.googleapis.com\nextendedKeyUsage=serverAuth\n',
  );
  openssl(
    'req',
    '-new',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-subj',
    '/CN=admin.googleapis.com',
    '-keyout',
    'server.key',
    '-out',
    'server.csr',
  );
  openssl(
    'x509',
    '-req',
    '-in',
    'server.csr',
    '-CA',
    'ca.pem',
    '-CAkey',
    'ca.key',
    '-CAcreateserial',
    '-days',
    '1',
    '-extfile',
    'server.cnf',
    '-extensions',
    'server',
    '-out',
    'server.pem',
  );
  openssl(
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '1',
    '-subj',
    '/CN=admin.googleapis.com',
    '-addext',
    'subjectAltName=DNS:admin.googleapis.com',
    '-keyout',
    'untrusted.key',
    '-out',
    'untrusted.pem',
  );
  const identity = (name) => ({
    key: readFileSync(path.join(folder, `${name}.key`)),
    cert: readFileSync(path.join(folder, `${name}.pem`)),
  });
  return {
    ca: readFileSync(path.join(folder, 'ca.pem'), 'utf8'),
    trusted: identity('server'),
    untrusted: identity('untrusted'),
  };
}

/**
 * Insert one unit through the real HTTPS transport against a loopback server.
 *
 * The inherited bypass is set for the call, as the walk runner sets it for Playwright.
 */
async function insertAgainst(identity, ca) {
  const received = [];
  const server = createServer(identity, (request, response) => {
    received.push({ method: request.method, path: request.url });
    request.resume();
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const previous = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  try {
    const outcome = await insertOrgUnit('Walk Annex', '/Schools/Jones', {
      settings: settings({ googlePort: String(server.address().port), ca }),
      customerId: CUSTOMER,
      fetchImpl: fakeFetch([]),
    }).then(
      (answer) => ({ answer }),
      (error) => ({ error }),
    );
    return { outcome, received };
  } finally {
    if (previous === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previous;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('an untrusted certificate is refused under the runner TLS bypass', async () => {
  const fixture = tlsFixture();
  const { outcome, received } = await insertAgainst(
    fixture.untrusted,
    fixture.ca,
  );
  assert.ok(outcome.error, 'The untrusted certificate was accepted.');
  assert.match(
    String(outcome.error.code ?? outcome.error.message),
    /SELF_SIGNED|UNABLE_TO_VERIFY/,
  );
  assert.deepEqual(received, [], 'The untrusted server received the write.');
});

test('the mock CA certificate is accepted under the runner TLS bypass', async () => {
  const fixture = tlsFixture();
  const { outcome, received } = await insertAgainst(
    fixture.trusted,
    fixture.ca,
  );
  if (outcome.error) throw outcome.error;
  assert.equal(outcome.answer.status, 200);
  assert.deepEqual(received, [
    {
      method: 'POST',
      path: `/admin/directory/v1/customer/${CUSTOMER}/orgunits`,
    },
  ]);
});

test('a failed index flush still reports that the write reached the mock', async () => {
  const control = [];
  const google = [];
  const fetchImpl = async (url) => {
    control.push(url);
    if (url.endsWith('/tokens'))
      return controlAnswer(200, { access_token: 'mock-token' });
    return controlAnswer(500, {});
  };
  await assert.rejects(
    insertOrgUnit('Walk Annex', '/Schools/Jones', {
      settings: settings(),
      customerId: CUSTOMER,
      fetchImpl,
      requestImpl: fakeRequest(google),
    }),
    (error) => {
      assert.ok(error instanceof DirectoryWriteError);
      assert.equal(error.status, 200);
      assert.equal(error.written, true);
      assert.match(error.message, /POST index\/flush/);
      return true;
    },
  );
  assert.equal(google.length, 1, 'The mock Google write was not sent.');
  assert.equal(control.filter((url) => url.endsWith('/index/flush')).length, 1);
});

test('a refused Google write with a failed flush reports that nothing landed', async () => {
  const fetchImpl = async (url) => {
    if (url.endsWith('/tokens'))
      return controlAnswer(200, { access_token: 'mock-token' });
    return controlAnswer(500, {});
  };
  const refusedRequest = (options, callback) => {
    const call = new EventEmitter();
    call.end = () => {
      const response = new EventEmitter();
      response.statusCode = 409;
      process.nextTick(() => {
        callback(response);
        response.emit('data', Buffer.from('{}'));
        response.emit('end');
      });
    };
    call.destroy = (error) => call.emit('error', error);
    return call;
  };
  await assert.rejects(
    insertOrgUnit('Walk Annex', '/Schools/Jones', {
      settings: settings(),
      customerId: CUSTOMER,
      fetchImpl,
      requestImpl: refusedRequest,
    }),
    (error) => {
      assert.ok(error instanceof DirectoryWriteError);
      assert.equal(error.status, 409);
      assert.equal(error.written, false);
      return true;
    },
  );
});
