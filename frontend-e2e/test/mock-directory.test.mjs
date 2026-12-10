/**
 * Unit tests of the guarded OrgUnit writes of the walk.
 *
 * The tests reach no stack. A stubbed control API and a stubbed request record each call, so a
 * guard case proves that it stops before the network. `mock-directory.ts` holds no browser call,
 * so the Node runner loads it by type stripping.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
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
