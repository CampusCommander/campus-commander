import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { JWT, OAuth2Client } from 'google-auth-library';
import {
  GoogleDeviceReader,
  deviceObservation,
  statusResults,
} from './devices.ts';
import { GoogleBatchService } from './batch.ts';
import { fakeGoogle } from './batch-fake.mjs';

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
const deviceScope =
  'https://www.googleapis.com/auth/admin.directory.device.chromeos.readonly';
const telemetryScope =
  'https://www.googleapis.com/auth/chrome.management.telemetry.readonly';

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

test('device pages follow page tokens and normalize fields', async (t) => {
  const { calls, scopes } = stub(t, [
    {
      nextPageToken: 'page-2',
      chromeosdevices: [
        {
          deviceId: 'd1',
          serialNumber: 'C0A1-7F2D',
          model: 'Lenovo 100e Gen 4',
          annotatedAssetId: 'HS-0417',
          orgUnitPath: '/School A',
          lastSync: '2026-09-05T14:28:12.345Z',
          autoUpdateThrough: '2030-06-30',
          annotatedLocation: 'Science wing',
          annotatedUser: 'avery.chen@example.org',
          notes: '  ',
          status: 'ACTIVE',
        },
      ],
    },
    { chromeosdevices: [{ deviceId: 'd2', orgUnitPath: '/' }] },
  ]);
  const pages = await collect(
    new GoogleDeviceReader().devicePages(
      credential,
      'C0123456',
      AbortSignal.timeout(5000),
    ),
  );
  assert.deepEqual(scopes, [deviceScope]);
  assert.equal(
    calls[0].url,
    'https://admin.googleapis.com/admin/directory/v1/customer/C0123456/devices/chromeos',
  );
  assert.equal(calls[0].params.maxResults, 300);
  assert.equal(calls[0].params.projection, 'FULL');
  assert.equal(calls[0].params.pageToken, undefined);
  // The list mask asks for the support date and for no other field (FS2).
  assert.equal(
    calls[0].params.fields,
    'nextPageToken,chromeosdevices(deviceId,serialNumber,model,annotatedAssetId,orgUnitPath,lastSync,autoUpdateThrough,annotatedLocation,annotatedUser,notes,status)',
  );
  assert.equal(calls[1].params.pageToken, 'page-2');
  assert.deepEqual(pages[0][0], {
    deviceId: 'd1',
    serialNumber: 'C0A1-7F2D',
    model: 'Lenovo 100e Gen 4',
    assetTag: 'HS-0417',
    orgUnitPath: '/School A',
    lastContact: '2026-09-05T14:28:12.345Z',
    autoUpdateThrough: '2030-06-30',
    annotatedLocation: 'Science wing',
    annotatedUser: 'avery.chen@example.org',
    notes: null,
    status: 'ACTIVE',
  });
  assert.deepEqual(pages[1][0], {
    deviceId: 'd2',
    serialNumber: '',
    model: null,
    assetTag: null,
    orgUnitPath: '/',
    lastContact: null,
    autoUpdateThrough: null,
    annotatedLocation: null,
    annotatedUser: null,
    notes: null,
    status: null,
  });
});

test('a device answer maps the support date to its calendar date with no zone shift', () => {
  const observation = (autoUpdateThrough) =>
    deviceObservation({
      deviceId: 'd1',
      orgUnitPath: '/',
      ...(autoUpdateThrough === undefined ? {} : { autoUpdateThrough }),
    });
  // A date and an RFC 3339 timestamp both keep the date part as written (E10).
  assert.equal(observation('2030-06-30').autoUpdateThrough, '2030-06-30');
  assert.equal(
    observation('2030-06-30T00:00:00.000Z').autoUpdateThrough,
    '2030-06-30',
  );
  // A timestamp near midnight in another offset keeps its own date, because no zone applies.
  assert.equal(
    observation('2030-06-30T23:30:00-05:00').autoUpdateThrough,
    '2030-06-30',
  );
  assert.equal(
    observation('2030-07-01T00:30:00+13:00').autoUpdateThrough,
    '2030-07-01',
  );
  assert.equal(
    observation('2032-02-29T12:00:00Z').autoUpdateThrough,
    '2032-02-29',
    'A leap day stays that day.',
  );
  // An absent, empty, or unparsable value has no date.
  assert.equal(observation(undefined).autoUpdateThrough, null);
  assert.equal(observation('').autoUpdateThrough, null);
  assert.equal(observation('   ').autoUpdateThrough, null);
  assert.equal(observation('June 2030').autoUpdateThrough, null);
  assert.equal(observation('2030/06/30').autoUpdateThrough, null);
  assert.equal(observation('2030-02-30').autoUpdateThrough, null);
  assert.equal(observation('2030-06-30T25:00:00Z').autoUpdateThrough, null);
  assert.equal(observation('2030-06-30T00:00:00').autoUpdateThrough, null);
});

test('device pages read every Asset tag that Google stores', async (t) => {
  // Google allows 1 KB, which holds 1,024 UTF-16 units. A supplementary character
  // takes two units, so this second tag is 600 units long.
  const longTag = 'A'.repeat(1024);
  const supplementaryTag = '𠮷'.repeat(300);
  stub(t, [
    {
      chromeosdevices: [
        { deviceId: 'd1', orgUnitPath: '/', annotatedAssetId: longTag },
        {
          deviceId: 'd2',
          orgUnitPath: '/',
          annotatedAssetId: supplementaryTag,
        },
      ],
    },
  ]);
  const pages = await collect(
    new GoogleDeviceReader().devicePages(
      credential,
      'C0123456',
      AbortSignal.timeout(5000),
    ),
  );
  assert.equal(pages[0][0].assetTag, longTag);
  assert.equal(pages[0][1].assetTag, supplementaryTag);
  assert.equal(pages[0][0].assetTag.length, 1024);
  assert.equal(pages[0][1].assetTag.length, 600);
});

test('device pages refuse an Asset tag above 4,096 UTF-16 units', async (t) => {
  stub(t, [
    {
      chromeosdevices: [
        {
          deviceId: 'd1',
          orgUnitPath: '/',
          annotatedAssetId: 'A'.repeat(4097),
        },
      ],
    },
  ]);
  await assert.rejects(
    collect(
      new GoogleDeviceReader().devicePages(
        credential,
        'C0123456',
        AbortSignal.timeout(5000),
      ),
    ),
    { name: 'GoogleConnectionError', code: 'invalid-response' },
  );
});

test('battery pages use the latest classified report and design capacity', async (t) => {
  const reports = Array.from({ length: 32 }, (_, index) => ({
    reportTime: new Date(
      Date.UTC(2026, 8, 1) + index * 86_400_000,
    ).toISOString(),
    fullChargeCapacity: String(4000 - index * 10),
    batteryHealth: 'BATTERY_REPLACE_SOON',
  }));
  const { calls, scopes } = stub(t, [
    {
      devices: [
        {
          deviceId: 'd1',
          batteryInfo: [{ designCapacity: '5000' }],
          batteryStatusReport: reports,
        },
        { deviceId: 'd2' },
        {
          deviceId: 'd3',
          batteryInfo: [{ designCapacity: '5000' }],
          batteryStatusReport: [
            {
              reportTime: '2026-09-05T13:50:00Z',
              fullChargeCapacity: '3900',
              batteryHealth: 'BATTERY_HEALTH_UNSPECIFIED',
            },
          ],
        },
        { serialNumber: 'no-device-id' },
      ],
    },
  ]);
  const [page] = await collect(
    new GoogleDeviceReader().batteryPages(
      credential,
      'C0123456',
      AbortSignal.timeout(5000),
    ),
  );
  assert.deepEqual(scopes, [telemetryScope]);
  assert.equal(
    calls[0].url,
    'https://chromemanagement.googleapis.com/v1/customers/C0123456/telemetry/devices',
  );
  assert.equal(
    calls[0].params.readMask,
    'deviceId,batteryInfo,batteryStatusReport',
  );
  assert.equal(page.length, 3);
  assert.deepEqual(page[0].battery, {
    status: 'reported',
    health: 'replace-soon',
    capacityPercent: 74,
    reportedAt: reports[31].reportTime,
  });
  assert.equal(page[0].reports.length, 30);
  assert.equal(page[0].reports[0].reportedAt, reports[31].reportTime);
  assert.deepEqual(page[1], {
    deviceId: 'd2',
    battery: { status: 'no-report' },
    reports: [],
  });
  assert.deepEqual(page[2].battery, { status: 'no-report' });
  assert.equal(page[2].reports[0].capacityPercent, 78);
});

test('provider failures keep their classified codes', async (t) => {
  stub(t, [
    {
      response: {
        status: 403,
        data: { error: { errors: [{ reason: 'forbidden' }] } },
      },
    },
  ]);
  await assert.rejects(
    collect(
      new GoogleDeviceReader().devicePages(
        credential,
        'C0123456',
        AbortSignal.timeout(5000),
      ),
    ),
    { name: 'GoogleConnectionError', code: 'permission-denied' },
  );
});

test('malformed pages fail as invalid responses', async (t) => {
  stub(t, [
    { chromeosdevices: [{ deviceId: 'd1', orgUnitPath: 'missing-slash' }] },
  ]);
  await assert.rejects(
    collect(
      new GoogleDeviceReader().devicePages(
        credential,
        'C0123456',
        AbortSignal.timeout(5000),
      ),
    ),
    { name: 'GoogleConnectionError', code: 'invalid-response' },
  );
});

test('device pages allow long notes across a full page', async (t) => {
  t.mock.method(JWT.prototype, 'getAccessToken', async () => ({
    token: 'private-fixture-token',
  }));
  t.mock.method(JWT.prototype, 'getTokenInfo', async function () {
    return { scopes: [...this.scopes], expiry_date: Date.now() + 3_500_000 };
  });
  const transporter = Object.getPrototypeOf(new OAuth2Client().transporter);
  const limits = [];
  t.mock.method(transporter, 'request', async (options) => {
    limits.push(options.maxContentLength);
    return { data: { chromeosdevices: [] }, status: 200, headers: {} };
  });
  await collect(
    new GoogleDeviceReader().devicePages(
      credential,
      'C0123456',
      AbortSignal.timeout(5000),
    ),
  );
  assert.equal(limits.length, 1);
  assert.ok(limits[0] >= 4 * 1024 * 1024, `limit ${limits[0]}`);
});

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

/** Answer as `stubBatch` does, from a local server, so the real client ends an answer above its limit. */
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

const directoryDevice = (id) => ({
  status: 200,
  body: { deviceId: id, serialNumber: `S-${id}`, orgUnitPath: '/School A' },
});
const quotaPart = {
  status: 403,
  body: { error: { code: 403, errors: [{ reason: 'userRateLimitExceeded' }] } },
};

test('deviceBatch reads each device once and reports missing devices', async (t) => {
  const { google, scopes } = stubBatch(t, (part) =>
    part.key === 'd2'
      ? {
          status: 404,
          body: { error: { code: 404, message: 'Resource Not Found' } },
        }
      : directoryDevice(part.key),
  );
  const result = await new GoogleDeviceReader({
    batch: fastBatch(),
  }).deviceBatch(credential, 'C0123456', ['d1', 'd2', 'd1'], signal());
  assert.deepEqual(scopes, [deviceScope]);
  assert.equal(
    google.requests[0].url,
    'https://www.googleapis.com/batch/admin/directory_v1',
  );
  assert.deepEqual(
    google.sent[0].map((part) => [
      part.method,
      part.path,
      part.query.projection,
    ]),
    [
      [
        'GET',
        '/admin/directory/v1/customer/C0123456/devices/chromeos/d1',
        'FULL',
      ],
      [
        'GET',
        '/admin/directory/v1/customer/C0123456/devices/chromeos/d2',
        'FULL',
      ],
    ],
  );
  // The get mask asks for the support date and for no other field (FS2).
  assert.deepEqual(google.sent[0][0].query.fields.split(','), [
    'deviceId',
    'serialNumber',
    'model',
    'annotatedAssetId',
    'orgUnitPath',
    'lastSync',
    'autoUpdateThrough',
    'annotatedLocation',
    'annotatedUser',
    'notes',
    'status',
  ]);
  assert.deepEqual(
    result.devices.map((device) => device.serialNumber),
    ['S-d1'],
  );
  assert.deepEqual(result.missing, ['d2']);
});

test('deviceBatch retries a quota part and keeps the parts that succeeded', async (t) => {
  let throttled = false;
  const { google } = stubBatch(t, (part) => {
    if (part.key === 'd1' && !throttled) {
      throttled = true;
      return quotaPart;
    }
    return directoryDevice(part.key);
  });
  const result = await new GoogleDeviceReader({
    batch: fastBatch(),
  }).deviceBatch(credential, 'C0123456', ['d1', 'd2'], signal());
  assert.deepEqual(google.keys(), [['d1', 'd2'], ['d1']]);
  assert.deepEqual(
    result.devices.map((device) => device.deviceId),
    ['d1', 'd2'],
  );
});

test('deviceBatch fails with quota after 25 quota retries', async (t) => {
  const { google } = stubBatch(t, () => quotaPart);
  await assert.rejects(
    new GoogleDeviceReader({ batch: fastBatch() }).deviceBatch(
      credential,
      'C0123456',
      ['d1'],
      signal(),
    ),
    { name: 'GoogleConnectionError', code: 'quota' },
  );
  assert.equal(google.sent.length, 26);
});

test('deviceBatch maps a malformed batch answer to invalid-response', async (t) => {
  stubBatch(t, () => quotaPart, {
    outer: () => ({
      status: 200,
      headers: { 'content-type': 'text/html' },
      data: '<html>',
    }),
  });
  await assert.rejects(
    new GoogleDeviceReader({ batch: fastBatch() }).deviceBatch(
      credential,
      'C0123456',
      ['d1'],
      signal(),
    ),
    { name: 'GoogleConnectionError', code: 'invalid-response' },
  );
});

test('deviceBatch surfaces a shutdown during a quota wait as network-failure', async (t) => {
  const stopping = new AbortController();
  stubBatch(t, () => {
    stopping.abort();
    return quotaPart;
  });
  await assert.rejects(
    new GoogleDeviceReader({ batch: fastBatch() }).deviceBatch(
      credential,
      'C0123456',
      ['d1'],
      stopping.signal,
    ),
    { name: 'GoogleConnectionError', code: 'network-failure' },
  );
});

test('deviceBatch fails the batch on any other part error', async (t) => {
  stubBatch(t, (part) =>
    part.key === 'd2'
      ? {
          status: 403,
          body: { error: { code: 403, errors: [{ reason: 'forbidden' }] } },
        }
      : directoryDevice(part.key),
  );
  await assert.rejects(
    new GoogleDeviceReader({ batch: fastBatch() }).deviceBatch(
      credential,
      'C0123456',
      ['d1', 'd2'],
      signal(),
    ),
    { name: 'GoogleConnectionError', code: 'permission-denied' },
  );
});

test('deviceBatch reports each round to the caller', async (t) => {
  let throttled = false;
  stubBatch(t, (part) => {
    if (!throttled) {
      throttled = true;
      return quotaPart;
    }
    return directoryDevice(part.key);
  });
  let rounds = 0;
  await new GoogleDeviceReader({ batch: fastBatch() }).deviceBatch(
    credential,
    'C0123456',
    ['d1'],
    signal(),
    async () => {
      rounds += 1;
    },
  );
  assert.equal(rounds, 2);
});

test('deviceBatch surfaces a token failure with its own code', async (t) => {
  t.mock.method(JWT.prototype, 'getAccessToken', async () => {
    throw Object.assign(new Error('invalid_grant'), {
      response: { status: 400, data: { error: 'invalid_grant' } },
    });
  });
  await assert.rejects(
    new GoogleDeviceReader({ batch: fastBatch() }).deviceBatch(
      credential,
      'C0123456',
      ['d1'],
      signal(),
    ),
    { name: 'GoogleConnectionError', code: 'credential-rejected' },
  );
});

/** Live Google answers an ungranted device scope with HTTP 401 unauthorized_client. */
test('a device sync records a 401 delegation denial as delegation-not-authorized', async (t) => {
  t.mock.method(JWT.prototype, 'getAccessToken', async () => {
    throw Object.assign(new Error('unauthorized_client'), {
      response: { status: 401, data: { error: 'unauthorized_client' } },
    });
  });
  await assert.rejects(
    new GoogleDeviceReader({ batch: fastBatch() }).deviceBatch(
      credential,
      'C0123456',
      ['d1'],
      signal(),
    ),
    { name: 'GoogleConnectionError', code: 'delegation-not-authorized' },
  );
});

/** The battery read mints its own token. The same 401 must reach the telemetry surface. */
test('a battery read records a 401 delegation denial as delegation-not-authorized', async (t) => {
  t.mock.method(JWT.prototype, 'getAccessToken', async function () {
    assert.deepEqual(this.scopes, [telemetryScope]);
    throw Object.assign(new Error('unauthorized_client'), {
      response: { status: 401, data: { error: 'unauthorized_client' } },
    });
  });
  await assert.rejects(
    new GoogleDeviceReader().batteryBatch(
      credential,
      'C0123456',
      ['d1'],
      signal(),
    ),
    { name: 'GoogleConnectionError', code: 'delegation-not-authorized' },
  );
});

test('batteryBatch reads one telemetry record per device and treats 404 as no report', async (t) => {
  const missing = new Error('not found');
  missing.response = { status: 404, data: { error: { code: 404 } } };
  const { calls, scopes } = stub(t, [
    {
      deviceId: 'd1',
      batteryInfo: [{ designCapacity: '5000' }],
      batteryStatusReport: [
        {
          reportTime: '2026-10-05T13:50:00.000Z',
          fullChargeCapacity: '3900',
          batteryHealth: 'BATTERY_REPLACE_SOON',
        },
      ],
    },
    missing,
  ]);
  const result = await new GoogleDeviceReader().batteryBatch(
    credential,
    'C0123456',
    ['d1', 'd2'],
    AbortSignal.timeout(5000),
  );
  assert.deepEqual(scopes, [telemetryScope]);
  assert.deepEqual(calls.map((call) => call.url).sort(), [
    'https://chromemanagement.googleapis.com/v1/customers/C0123456/telemetry/devices/d1',
    'https://chromemanagement.googleapis.com/v1/customers/C0123456/telemetry/devices/d2',
  ]);
  assert.deepEqual(
    result.map((observation) => [
      observation.deviceId,
      observation.battery.status,
    ]),
    [
      ['d1', 'reported'],
      ['d2', 'no-report'],
    ],
  );
});

test('batteryBatch stops issuing reads after the first hard failure', async (t) => {
  const forbidden = new Error('forbidden');
  forbidden.response = {
    status: 403,
    data: { error: { errors: [{ reason: 'forbidden' }] } },
  };
  const ids = Array.from({ length: 8 }, (_, index) => `d${index + 1}`);
  const { calls } = stub(t, [
    forbidden,
    ...ids.slice(1).map((deviceId) => ({ deviceId })),
  ]);
  await assert.rejects(
    new GoogleDeviceReader().batteryBatch(
      credential,
      'C0123456',
      ids,
      AbortSignal.timeout(5000),
    ),
    { name: 'GoogleConnectionError', code: 'permission-denied' },
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls.length, 4, 'Only the reads already in flight finish.');
});

const quotaAnswer = () =>
  Object.assign(new Error('quota'), {
    response: {
      status: 429,
      data: { error: { errors: [{ reason: 'rateLimitExceeded' }] } },
    },
  });

test('a quota answer retries the same page until Google answers', async (t) => {
  const { calls } = stub(t, [
    {
      nextPageToken: 'page-2',
      chromeosdevices: [{ deviceId: 'd1', orgUnitPath: '/' }],
    },
    quotaAnswer(),
    quotaAnswer(),
    { chromeosdevices: [{ deviceId: 'd2', orgUnitPath: '/' }] },
  ]);
  const waits = [];
  const pages = await collect(
    new GoogleDeviceReader({
      backoff: (attempt) => attempt * 10,
      sleep: async (milliseconds) => void waits.push(milliseconds),
    }).devicePages(credential, 'C0123456', AbortSignal.timeout(5000)),
  );
  assert.deepEqual(
    pages.map((page) => page.map((device) => device.deviceId)),
    [['d1'], ['d2']],
  );
  assert.deepEqual(waits, [0, 10]);
  assert.deepEqual(
    calls.slice(1).map((call) => call.params.pageToken),
    ['page-2', 'page-2', 'page-2'],
  );
});

test('a quota page stops after 25 retries', async (t) => {
  const { calls } = stub(
    t,
    Array.from({ length: 27 }, () => quotaAnswer()),
  );
  const waits = [];
  await assert.rejects(
    collect(
      new GoogleDeviceReader({
        backoff: () => 0,
        sleep: async (milliseconds) => void waits.push(milliseconds),
      }).devicePages(credential, 'C0123456', AbortSignal.timeout(5000)),
    ),
    { name: 'GoogleConnectionError', code: 'quota' },
  );
  assert.equal(calls.length, 26);
  assert.equal(waits.length, 25);
});

test('an abort during a quota wait rejects with quota', async (t) => {
  stub(t, [quotaAnswer()]);
  const stopping = new AbortController();
  await assert.rejects(
    collect(
      new GoogleDeviceReader({
        backoff: () => 60_000,
        sleep: async () => stopping.abort(),
      }).devicePages(credential, 'C0123456', stopping.signal),
    ),
    { name: 'GoogleConnectionError', code: 'quota' },
  );
});

test('the default quota wait ends when the signal aborts', async (t) => {
  stub(t, [quotaAnswer()]);
  const stopping = new AbortController();
  const started = Date.now();
  setTimeout(() => stopping.abort(), 20);
  await assert.rejects(
    collect(
      new GoogleDeviceReader({ backoff: () => 60_000 }).devicePages(
        credential,
        'C0123456',
        stopping.signal,
      ),
    ),
    { name: 'GoogleConnectionError', code: 'quota' },
  );
  assert.ok(Date.now() - started < 5_000);
});

/** A quota answer that carries a Retry-After header as gaxios 7 answers it. */
const quotaHintAnswer = (retryAfter) =>
  Object.assign(new Error('quota'), {
    response: {
      status: 429,
      headers: new Headers({ 'retry-after': String(retryAfter) }),
      data: { error: { errors: [{ reason: 'rateLimitExceeded' }] } },
    },
  });

/** A quota answer that carries a Retry-After header as a plain object. */
const quotaPlainHintAnswer = (retryAfter) =>
  Object.assign(new Error('quota'), {
    response: {
      status: 429,
      headers: { 'Retry-After': String(retryAfter) },
      data: { error: { errors: [{ reason: 'rateLimitExceeded' }] } },
    },
  });

/** The injected clock, sleep, and jitter of a quota wait test. */
function quotaClock({ start = 1_800_000_000_000, random = () => 0 } = {}) {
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

/** The device reader of a quota test, driven by the injected clock. */
const quotaReader = (clock) =>
  new GoogleDeviceReader({
    sleep: clock.sleep,
    now: clock.now,
    random: clock.random,
  });

const quotaPage = (deviceId) => ({
  chromeosdevices: [{ deviceId, orgUnitPath: '/' }],
});

test('a hinted device quota answer waits the Retry-After hint plus the jitter', async (t) => {
  const { calls } = stub(t, [quotaHintAnswer(7), quotaPage('d1')]);
  const clock = quotaClock({ random: () => 0.5 });
  const pages = await collect(
    quotaReader(clock).devicePages(credential, 'C0123456', signal(), {
      quotaTimeLimitMs: 120_000,
      maxDelayMs: 60_000,
    }),
  );
  assert.deepEqual(
    pages.map((page) => page.map((device) => device.deviceId)),
    [['d1']],
  );
  assert.deepEqual(
    clock.waits,
    [7_350],
    'The hint is 7,000 ms plus half of its 10 percent jitter.',
  );
  assert.equal(calls.length, 2);
});

test('a hinted device quota answer reads a plain object header too', async (t) => {
  stub(t, [quotaPlainHintAnswer(7), quotaPage('d1')]);
  const clock = quotaClock({ random: () => 0.5 });
  await collect(
    quotaReader(clock).devicePages(credential, 'C0123456', signal(), {
      quotaTimeLimitMs: 120_000,
      maxDelayMs: 60_000,
    }),
  );
  assert.deepEqual(clock.waits, [7_350]);
});

test('a long device hint is capped at the largest single wait before its jitter', async (t) => {
  stub(t, [quotaHintAnswer(120), quotaPage('d1')]);
  const clock = quotaClock({ random: () => 0.999999 });
  await collect(
    quotaReader(clock).devicePages(credential, 'C0123456', signal(), {
      quotaTimeLimitMs: 120_000,
      maxDelayMs: 60_000,
    }),
  );
  const [wait] = clock.waits;
  assert.ok(
    wait >= 60_000 && wait <= 66_000,
    `The wait ${wait} stays within the cap and its 10 percent jitter.`,
  );
});

test('a device quota answer without a hint waits the full-jitter backoff', async (t) => {
  stub(t, [quotaAnswer(), quotaAnswer(), quotaAnswer(), quotaPage('d1')]);
  const clock = quotaClock({ random: () => 0.5 });
  await collect(
    quotaReader(clock).devicePages(credential, 'C0123456', signal(), {
      quotaTimeLimitMs: 120_000,
      maxDelayMs: 1_500,
    }),
  );
  assert.deepEqual(
    clock.waits,
    [500, 750, 750],
    'The ceiling is 1,000, then the 1,500 cap. Full jitter halves each one.',
  );
});

test('a persistent device quota answer ends at the wait limit the settings hold', async (t) => {
  const { calls } = stub(
    t,
    Array.from({ length: 130 }, () => quotaHintAnswer(1)),
  );
  const clock = quotaClock();
  await assert.rejects(
    collect(
      quotaReader(clock).devicePages(credential, 'C0123456', signal(), {
        quotaTimeLimitMs: 120_000,
        maxDelayMs: 60_000,
      }),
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

test('a loaded device page restarts the quota stall clock', async (t) => {
  const { calls } = stub(t, [
    quotaHintAnswer(100),
    { nextPageToken: 'page-2', ...quotaPage('d1') },
    quotaHintAnswer(100),
    quotaPage('d2'),
  ]);
  const clock = quotaClock();
  const pages = await collect(
    quotaReader(clock).devicePages(credential, 'C0123456', signal(), {
      quotaTimeLimitMs: 120_000,
      maxDelayMs: 100_000,
    }),
  );
  assert.deepEqual(
    pages.map((page) => page.map((device) => device.deviceId)),
    [['d1'], ['d2']],
  );
  assert.deepEqual(
    clock.waits,
    [100_000, 100_000],
    'Each stall lasts 100 seconds of the 120-second limit.',
  );
  assert.equal(calls.length, 4);
});

test('a non-quota failure during a device stall throws at once', async (t) => {
  const forbidden = Object.assign(new Error('forbidden'), {
    response: {
      status: 403,
      data: { error: { errors: [{ reason: 'forbidden' }] } },
    },
  });
  const { calls } = stub(t, [quotaHintAnswer(1), forbidden]);
  const clock = quotaClock();
  await assert.rejects(
    collect(
      quotaReader(clock).devicePages(credential, 'C0123456', signal(), {
        quotaTimeLimitMs: 120_000,
        maxDelayMs: 60_000,
      }),
    ),
    { name: 'GoogleConnectionError', code: 'permission-denied' },
  );
  assert.equal(calls.length, 2);
  assert.deepEqual(clock.waits, [1_000], 'The hint is honored once.');
});

test('an abort during a hinted device quota wait rejects with quota', async (t) => {
  stub(t, [quotaHintAnswer(7)]);
  const stopping = new AbortController();
  await assert.rejects(
    collect(
      new GoogleDeviceReader({
        now: () => 1_800_000_000_000,
        random: () => 0,
        sleep: async () => stopping.abort(),
      }).devicePages(credential, 'C0123456', stopping.signal, {
        quotaTimeLimitMs: 120_000,
        maxDelayMs: 60_000,
      }),
    ),
    { name: 'GoogleConnectionError', code: 'quota' },
  );
});

test('other page failures do not retry', async (t) => {
  const forbidden = Object.assign(new Error('forbidden'), {
    response: {
      status: 403,
      data: { error: { errors: [{ reason: 'forbidden' }] } },
    },
  });
  const { calls } = stub(t, [forbidden]);
  let slept = false;
  await assert.rejects(
    collect(
      new GoogleDeviceReader({
        sleep: async () => {
          slept = true;
        },
      }).devicePages(credential, 'C0123456', AbortSignal.timeout(5000)),
    ),
    { name: 'GoogleConnectionError', code: 'permission-denied' },
  );
  assert.equal(calls.length, 1);
  assert.equal(slept, false);
});

const writeScope =
  'https://www.googleapis.com/auth/admin.directory.device.chromeos';

test('patchDevices sends one PATCH part with only annotatedLocation', async (t) => {
  const { google, scopes } = stubBatch(t, (part) => ({
    status: 200,
    body: { ...patchedDevice(part).body, deviceId: part.key },
  }));
  const sent = [];
  const result = await new GoogleDeviceReader({
    batch: fastBatch(),
  }).patchDevices(
    credential,
    'C0123456',
    [
      { deviceId: 'd1', fields: { annotatedLocation: 'Room 1' } },
      { deviceId: 'd2', fields: { annotatedLocation: null } },
    ],
    signal(),
    { onSend: (ids) => void sent.push(ids) },
  );
  assert.deepEqual(
    scopes,
    [writeScope],
    'The write token uses the write scope.',
  );
  assert.equal(
    google.requests[0].url,
    'https://www.googleapis.com/batch/admin/directory_v1',
  );
  assert.deepEqual(
    google.sent[0].map((part) => [
      part.method,
      part.path,
      part.query.projection,
      part.body,
    ]),
    [
      [
        'PATCH',
        '/admin/directory/v1/customer/C0123456/devices/chromeos/d1',
        'FULL',
        { annotatedLocation: 'Room 1' },
      ],
      [
        'PATCH',
        '/admin/directory/v1/customer/C0123456/devices/chromeos/d2',
        'FULL',
        { annotatedLocation: null },
      ],
    ],
    'Clear sends a null annotatedLocation and no other field.',
  );
  assert.ok(google.sent[0][0].query.fields, 'The part reads the field list.');
  assert.deepEqual(sent, [['d1', 'd2']], 'onSend names the sent requests.');
  assert.equal(result.succeeded.size, 2);
  assert.equal(result.failed.size, 0);
});

test('patchDevices splits into multipart rounds of its batch size', async (t) => {
  const { google } = stubBatch(t, (part) => ({
    status: 200,
    body: { deviceId: part.key },
  }));
  await new GoogleDeviceReader({ batch: fastBatch() }).patchDevices(
    credential,
    'C0123456',
    [
      { deviceId: 'd1', fields: { annotatedLocation: 'A' } },
      { deviceId: 'd2', fields: { annotatedLocation: 'B' } },
      { deviceId: 'd3', fields: { annotatedLocation: 'C' } },
    ],
    signal(),
    { batchSize: 2 },
  );
  assert.deepEqual(google.keys(), [['d1', 'd2'], ['d3']]);
});

test('patchDevices sends every field of one device in one PATCH body', async (t) => {
  const { google } = stubBatch(t, (part) => ({
    status: 200,
    body: { deviceId: part.key, ...part.body },
  }));
  await new GoogleDeviceReader({ batch: fastBatch() }).patchDevices(
    credential,
    'C0123456',
    [
      {
        deviceId: 'd1',
        fields: {
          annotatedLocation: 'Room 1',
          annotatedUser: 'Ada Lovelace',
          notes: 'Front desk',
        },
      },
    ],
    signal(),
  );
  assert.equal(google.sent.length, 1, 'One PATCH carries the whole update.');
  assert.deepEqual(google.sent[0][0].body, {
    annotatedLocation: 'Room 1',
    annotatedUser: 'Ada Lovelace',
    notes: 'Front desk',
  });
});

test('patchDevices rejects a batch size above 250', async (t) => {
  stubBatch(t, (part) => ({ status: 200, body: { deviceId: part.key } }));
  await assert.rejects(
    new GoogleDeviceReader({ batch: fastBatch() }).patchDevices(
      credential,
      'C0123456',
      [{ deviceId: 'd1', fields: { annotatedLocation: 'A' } }],
      signal(),
      { batchSize: 251 },
    ),
    { name: 'BatchServiceError', code: 'invalid-option' },
  );
});

/** A 2xx PATCH answer that echoes the string fields of the request. Google omits a cleared field. */
const patchedDevice = (part) => ({
  status: 200,
  body: {
    deviceId: part.key,
    serialNumber: `S-${part.key}`,
    orgUnitPath:
      typeof part.body.orgUnitPath === 'string'
        ? part.body.orgUnitPath
        : '/School A',
    ...(typeof part.body.annotatedLocation === 'string'
      ? { annotatedLocation: part.body.annotatedLocation }
      : {}),
    ...(typeof part.body.annotatedAssetId === 'string'
      ? { annotatedAssetId: part.body.annotatedAssetId }
      : {}),
    ...(typeof part.body.annotatedUser === 'string'
      ? { annotatedUser: part.body.annotatedUser }
      : {}),
    ...(typeof part.body.notes === 'string' ? { notes: part.body.notes } : {}),
  },
});

test('patchDevices sends one PATCH part with every changed field', async (t) => {
  const { google, scopes } = stubBatch(t, patchedDevice);
  const sent = [];
  const result = await new GoogleDeviceReader({
    batch: fastBatch(),
  }).patchDevices(
    credential,
    'C0123456',
    [
      {
        deviceId: 'd1',
        fields: {
          annotatedLocation: 'Room 1',
          annotatedUser: 'avery.chen@example.org',
          notes: 'Shared cart',
          orgUnitPath: '/School A/Devices/Carts',
        },
      },
      { deviceId: 'd2', fields: { notes: null } },
    ],
    signal(),
    { onSend: (ids) => void sent.push(ids) },
  );
  assert.deepEqual(
    scopes,
    [writeScope],
    'The write token uses the write scope.',
  );
  assert.deepEqual(
    google.sent[0].map((part) => [
      part.method,
      part.path,
      part.query.projection,
      part.body,
    ]),
    [
      [
        'PATCH',
        '/admin/directory/v1/customer/C0123456/devices/chromeos/d1',
        'FULL',
        {
          annotatedLocation: 'Room 1',
          annotatedUser: 'avery.chen@example.org',
          notes: 'Shared cart',
          orgUnitPath: '/School A/Devices/Carts',
        },
      ],
      [
        'PATCH',
        '/admin/directory/v1/customer/C0123456/devices/chromeos/d2',
        'FULL',
        { notes: null },
      ],
    ],
    'One PATCH carries every changed field, and Clear sends null.',
  );
  assert.match(google.sent[0][0].query.fields, /orgUnitPath/);
  assert.deepEqual(sent, [['d1', 'd2']], 'onSend names the sent requests.');
  assert.equal(result.succeeded.size, 2);
  assert.equal(result.failed.size, 0);
  assert.deepEqual(
    [
      result.succeeded.get('d1')[0].annotatedUser,
      result.succeeded.get('d1')[0].orgUnitPath,
      result.succeeded.get('d2')[0].notes,
    ],
    ['avery.chen@example.org', '/School A/Devices/Carts', null],
    'Each answer maps through the device observation.',
  );
});

test('patchDevices sends annotatedAssetId and reads the answer as assetTag', async (t) => {
  const { google } = stubBatch(t, patchedDevice);
  const result = await new GoogleDeviceReader({
    batch: fastBatch(),
  }).patchDevices(
    credential,
    'C0123456',
    [
      {
        deviceId: 'd1',
        fields: { annotatedLocation: 'Room 1', annotatedAssetId: 'HS-0417' },
      },
    ],
    signal(),
  );
  assert.deepEqual(
    google.sent[0][0].body,
    { annotatedLocation: 'Room 1', annotatedAssetId: 'HS-0417' },
    'The Asset tag PATCH key is annotatedAssetId.',
  );
  const [answer] = result.succeeded.get('d1');
  assert.equal(
    answer.assetTag,
    'HS-0417',
    'The answer maps annotatedAssetId to the assetTag of the device observation.',
  );
});

test('patchDevices rejects a write without a contract field', async (t) => {
  stubBatch(t, patchedDevice);
  const reader = new GoogleDeviceReader({ batch: fastBatch() });
  await assert.rejects(
    reader.patchDevices(
      credential,
      'C0123456',
      [{ deviceId: 'd1', fields: {} }],
      signal(),
    ),
    { name: 'GoogleConnectionError', code: 'invalid-response' },
  );
  await assert.rejects(
    reader.patchDevices(
      credential,
      'C0123456',
      [{ deviceId: 'd1', fields: { serialNumber: 'SN-1' } }],
      signal(),
    ),
    { name: 'GoogleConnectionError', code: 'invalid-response' },
    'Serial number is not a bulk update field.',
  );
});

test('patchDevices fails a body that is not a device', async (t) => {
  stubBatch(t, () => ({ status: 200, body: { deviceId: 'd1' } }));
  const result = await new GoogleDeviceReader({
    batch: fastBatch(),
  }).patchDevices(
    credential,
    'C0123456',
    [{ deviceId: 'd1', fields: { notes: 'A' } }],
    signal(),
  );
  assert.equal(result.succeeded.size, 0);
  assert.equal(result.failed.get('d1').kind, 'invalid-response');
});

test('deviceStates reports one state per device and reads the inventory scope', async (t) => {
  const { google, scopes } = stubBatch(t, (part) =>
    part.key === 'd2'
      ? { status: 404, body: { error: { code: 404 } } }
      : directoryDevice(part.key),
  );
  const states = await new GoogleDeviceReader({
    batch: fastBatch(),
  }).deviceStates(credential, 'C0123456', ['d1', 'd2', 'd1'], signal());
  assert.deepEqual(scopes, [deviceScope]);
  assert.deepEqual(google.keys(), [['d1', 'd2']]);
  assert.deepEqual(
    states.map((state) => [state.deviceId, state.status]),
    [
      ['d1', 'found'],
      ['d2', 'missing'],
    ],
  );
});

test('deviceStates keeps a failed part for its caller to settle', async (t) => {
  stubBatch(t, () => ({
    status: 403,
    body: { error: { code: 403, errors: [{ reason: 'forbidden' }] } },
  }));
  const states = await new GoogleDeviceReader({
    batch: fastBatch(),
  }).deviceStates(credential, 'C0123456', ['d1'], signal());
  assert.equal(states[0].status, 'failed');
  assert.equal(states[0].failure.kind, 'auth');
});

const deviceStatusPath =
  '/admin/directory/v1/customer/C0123456/devices/chromeos:batchChangeStatus';

test('statusResults reads each requested device element', () => {
  const results = statusResults(
    {
      changeChromeOsDeviceStatusResults: [
        { deviceId: 'd1', response: {} },
        { deviceId: 'd2', error: { code: 5, message: 'Device not found.' } },
        {
          deviceId: 'd3',
          error: {
            code: 9,
            message: 'A device with status ACTIVE does not allow this action.',
          },
        },
        { deviceId: 'd4', error: { code: 3, message: 'Invalid Input.' } },
        { deviceId: 'other', response: {} },
      ],
    },
    ['d1', 'd2', 'd3', 'd4', 'd5'],
  );
  assert.deepEqual(results, [
    { deviceId: 'd1', outcome: 'succeeded', reason: null, googleReason: null },
    {
      deviceId: 'd2',
      outcome: 'failed',
      reason: 'not-found',
      googleReason: 'Device not found.',
    },
    {
      deviceId: 'd3',
      outcome: 'failed',
      reason: 'status-conflict',
      googleReason: 'A device with status ACTIVE does not allow this action.',
    },
    {
      deviceId: 'd4',
      outcome: 'failed',
      reason: 'rejected',
      googleReason: 'Invalid Input.',
    },
    {
      deviceId: 'd5',
      outcome: 'unknown',
      reason: 'invalid-response',
      googleReason: null,
    },
  ]);
});

test('statusResults reports a repeated, unparseable, or absent element as unknown', () => {
  const invalid = (deviceId) => ({
    deviceId,
    outcome: 'unknown',
    reason: 'invalid-response',
    googleReason: null,
  });
  const body = {
    changeChromeOsDeviceStatusResults: [
      { deviceId: 'd1', response: {} },
      { deviceId: 'd1', response: {} },
      { deviceId: 'd2', response: {}, error: { code: 9, message: 'both' } },
      { deviceId: 'd3', response: null },
      'not an element',
    ],
  };
  assert.deepEqual(statusResults(body, ['d1', 'd2', 'd3', 'd4']), [
    invalid('d1'),
    invalid('d2'),
    invalid('d3'),
    invalid('d4'),
  ]);
  assert.deepEqual(statusResults({}, ['d1']), [invalid('d1')]);
  assert.deepEqual(statusResults('<html>', ['d1']), [invalid('d1')]);
  assert.deepEqual(
    statusResults({ changeChromeOsDeviceStatusResults: 'nope' }, ['d1']),
    [invalid('d1')],
  );
});

test('statusResults reports a malformed duplicate as unknown beside an unaffected device', () => {
  const invalid = (deviceId) => ({
    deviceId,
    outcome: 'unknown',
    reason: 'invalid-response',
    googleReason: null,
  });
  const valid = { deviceId: 'd1', response: {} };
  const malformed = {
    deviceId: 'd1',
    error: { code: '9', message: 'Conflict' },
  };
  const unaffected = { deviceId: 'd2', response: {} };
  for (const order of [
    [valid, malformed],
    [malformed, valid],
  ]) {
    assert.deepEqual(
      statusResults(
        { changeChromeOsDeviceStatusResults: [...order, unaffected] },
        ['d1', 'd2'],
      ),
      [
        invalid('d1'),
        {
          deviceId: 'd2',
          outcome: 'succeeded',
          reason: null,
          googleReason: null,
        },
      ],
      'A valid element and a malformed duplicate are two elements.',
    );
  }
});

test('changeDeviceStatus sends parts of up to 50 devices with the write scope', async (t) => {
  const ids = Array.from({ length: 51 }, (_, index) => `d${index + 1}`);
  const { google, scopes } = stubBatch(t, (part) => ({
    status: 200,
    body: {
      changeChromeOsDeviceStatusResults: part.body.deviceIds.map((deviceId) =>
        deviceId === 'd2'
          ? { deviceId, error: { code: 9, message: 'No.' } }
          : { deviceId, response: {} },
      ),
    },
  }));
  const sent = [];
  const result = await new GoogleDeviceReader({
    batch: fastBatch(),
  }).changeDeviceStatus(
    credential,
    'C0123456',
    ids.map((deviceId) => ({ deviceId, action: 'disable' })),
    signal(),
    {
      onSend: (parts) =>
        void sent.push(parts.map((part) => part.deviceIds.length)),
    },
  );
  assert.deepEqual(
    scopes,
    [writeScope],
    'The status part uses the write scope.',
  );
  assert.deepEqual(
    sent,
    [[50, 1]],
    'onSend names the parts that left the worker.',
  );
  assert.deepEqual(
    google.sent[0].map((part) => [
      part.method,
      part.path,
      part.body.changeChromeOsDeviceStatusAction,
      part.body.deviceIds.length,
    ]),
    [
      [
        'POST',
        deviceStatusPath,
        'CHANGE_CHROME_OS_DEVICE_STATUS_ACTION_DISABLE',
        50,
      ],
      [
        'POST',
        deviceStatusPath,
        'CHANGE_CHROME_OS_DEVICE_STATUS_ACTION_DISABLE',
        1,
      ],
    ],
  );
  assert.deepEqual(
    result.parts.map((part) => part.deviceIds.length),
    [50, 1],
  );
  assert.equal(result.answers.length, 51);
  assert.deepEqual(
    result.answers.map((answer) => answer.deviceId),
    ids,
    'The answers keep the request order.',
  );
  assert.deepEqual(result.answers[1].result, {
    deviceId: 'd2',
    outcome: 'failed',
    reason: 'status-conflict',
    googleReason: 'No.',
  });
  assert.equal(
    result.answers.filter((answer) => answer.result.outcome === 'succeeded')
      .length,
    50,
  );
});

test('changeDeviceStatus starts a new part when the action changes', async (t) => {
  const { google } = stubBatch(t, (part) => ({
    status: 200,
    body: {
      changeChromeOsDeviceStatusResults: part.body.deviceIds.map(
        (deviceId) => ({
          deviceId,
          response: {},
        }),
      ),
    },
  }));
  const result = await new GoogleDeviceReader({
    batch: fastBatch(),
  }).changeDeviceStatus(
    credential,
    'C0123456',
    [
      { deviceId: 'd1', action: 'disable' },
      { deviceId: 'd2', action: 'disable' },
      { deviceId: 'd3', action: 'reenable' },
    ],
    signal(),
  );
  assert.deepEqual(
    google.sent[0].map((part) => [
      part.body.changeChromeOsDeviceStatusAction,
      part.body.deviceIds,
    ]),
    [
      ['CHANGE_CHROME_OS_DEVICE_STATUS_ACTION_DISABLE', ['d1', 'd2']],
      ['CHANGE_CHROME_OS_DEVICE_STATUS_ACTION_REENABLE', ['d3']],
    ],
  );
  assert.deepEqual(
    result.parts.map((part) => part.action),
    ['disable', 'reenable'],
  );
});

test('changeDeviceStatus keeps a failed part for every device it held', async (t) => {
  stubBatch(t, () => ({
    status: 503,
    body: { error: { code: 503, message: 'Unavailable' } },
  }));
  const result = await new GoogleDeviceReader({
    batch: fastBatch(),
  }).changeDeviceStatus(
    credential,
    'C0123456',
    [
      { deviceId: 'd1', action: 'disable' },
      { deviceId: 'd2', action: 'disable' },
    ],
    signal(),
  );
  assert.deepEqual(
    result.answers.map((answer) => [
      answer.deviceId,
      answer.result,
      answer.failure.kind,
      answer.failure.status,
    ]),
    [
      ['d1', null, 'transient', 503],
      ['d2', null, 'transient', 503],
    ],
  );
});

test('changeDeviceStatus refuses a repeated device before it sends', async (t) => {
  const { google } = stubBatch(t, (part) => ({ status: 200, body: {} }));
  await assert.rejects(
    new GoogleDeviceReader({ batch: fastBatch() }).changeDeviceStatus(
      credential,
      'C0123456',
      [
        { deviceId: 'd1', action: 'disable' },
        { deviceId: 'd1', action: 'disable' },
      ],
      signal(),
    ),
    { name: 'GoogleConnectionError', code: 'invalid-response' },
  );
  assert.equal(google.sent.length, 0);
});

test('changeDeviceStatus reports a malformed duplicate as unknown on both surfaces', async (t) => {
  const invalid = (deviceId) => ({
    deviceId,
    outcome: 'unknown',
    reason: 'invalid-response',
    googleReason: null,
  });
  const orders = [
    [
      { deviceId: 'd1', response: {} },
      { deviceId: 'd1', error: { code: '9', message: 'Conflict' } },
    ],
    [
      { deviceId: 'd1', error: { code: '9', message: 'Conflict' } },
      { deviceId: 'd1', response: {} },
    ],
  ];
  let round = 0;
  stubBatch(t, () => ({
    status: 200,
    body: {
      changeChromeOsDeviceStatusResults: [
        ...orders[round++],
        { deviceId: 'd2', response: {} },
      ],
    },
  }));
  const expected = [
    invalid('d1'),
    { deviceId: 'd2', outcome: 'succeeded', reason: null, googleReason: null },
  ];
  for (let attempt = 0; attempt < orders.length; attempt += 1) {
    const pages = [];
    const result = await new GoogleDeviceReader({
      batch: fastBatch(),
    }).changeDeviceStatus(
      credential,
      'C0123456',
      [
        { deviceId: 'd1', action: 'disable' },
        { deviceId: 'd2', action: 'disable' },
      ],
      signal(),
      {
        onResponse: (event) => {
          if (event.outcome.kind === 'success')
            pages.push(...event.outcome.page);
        },
      },
    );
    assert.deepEqual(
      pages,
      expected,
      'The onResponse page reports the malformed duplicate as unknown.',
    );
    assert.deepEqual(
      result.answers.map((answer) => answer.result),
      expected,
      'The returned answers report the malformed duplicate as unknown.',
    );
  }
});

/** The two Google deprovision reasons these tests send. */
const retireReason = 'DEPROVISION_REASON_RETIRING_DEVICE';
const replacementReason = 'DEPROVISION_REASON_DIFFERENT_MODEL_REPLACEMENT';

/** Answer every device of a part as succeeded, so a test reads only the request. */
const statusSucceeded = (part) => ({
  status: 200,
  body: {
    changeChromeOsDeviceStatusResults: part.body.deviceIds.map((deviceId) => ({
      deviceId,
      response: {},
    })),
  },
});

test('a deprovision part carries its action name and its reason', async (t) => {
  const { google } = stubBatch(t, statusSucceeded);
  const result = await new GoogleDeviceReader({
    batch: fastBatch(),
  }).changeDeviceStatus(
    credential,
    'C0123456',
    [
      {
        deviceId: 'd1',
        action: 'deprovision',
        deprovisionReason: retireReason,
      },
      { deviceId: 'd2', action: 'disable' },
      { deviceId: 'd3', action: 'reenable' },
    ],
    signal(),
  );
  assert.deepEqual(
    google.sent[0].map((part) => [
      part.body.changeChromeOsDeviceStatusAction,
      part.body.deviceIds,
      part.body.deprovisionReason,
    ]),
    [
      [
        'CHANGE_CHROME_OS_DEVICE_STATUS_ACTION_DEPROVISION',
        ['d1'],
        retireReason,
      ],
      ['CHANGE_CHROME_OS_DEVICE_STATUS_ACTION_DISABLE', ['d2'], undefined],
      ['CHANGE_CHROME_OS_DEVICE_STATUS_ACTION_REENABLE', ['d3'], undefined],
    ],
    'Only the Deprovision part carries the reason.',
  );
  assert.deepEqual(
    google.sent[0].map((part) => Object.hasOwn(part.body, 'deprovisionReason')),
    [true, false, false],
    'A Disable or Re-enable part sends no reason key.',
  );
  assert.deepEqual(
    result.parts.map((part) => [part.action, part.deprovisionReason]),
    [
      ['deprovision', retireReason],
      ['disable', undefined],
      ['reenable', undefined],
    ],
    'The returned parts name the action and hold the reason of Deprovision alone.',
  );
  assert.deepEqual(
    result.answers.map((answer) => answer.result.outcome),
    ['succeeded', 'succeeded', 'succeeded'],
  );
});

test('a new deprovision reason starts a new part', async (t) => {
  const { google } = stubBatch(t, statusSucceeded);
  const result = await new GoogleDeviceReader({
    batch: fastBatch(),
  }).changeDeviceStatus(
    credential,
    'C0123456',
    [
      {
        deviceId: 'd1',
        action: 'deprovision',
        deprovisionReason: retireReason,
      },
      {
        deviceId: 'd2',
        action: 'deprovision',
        deprovisionReason: retireReason,
      },
      {
        deviceId: 'd3',
        action: 'deprovision',
        deprovisionReason: replacementReason,
      },
    ],
    signal(),
  );
  assert.deepEqual(
    google.sent[0].map((part) => [
      part.body.changeChromeOsDeviceStatusAction,
      part.body.deprovisionReason,
      part.body.deviceIds,
    ]),
    [
      [
        'CHANGE_CHROME_OS_DEVICE_STATUS_ACTION_DEPROVISION',
        retireReason,
        ['d1', 'd2'],
      ],
      [
        'CHANGE_CHROME_OS_DEVICE_STATUS_ACTION_DEPROVISION',
        replacementReason,
        ['d3'],
      ],
    ],
    'One part holds one reason.',
  );
  assert.deepEqual(
    result.parts.map((part) => [part.deprovisionReason, part.deviceIds.length]),
    [
      [retireReason, 2],
      [replacementReason, 1],
    ],
  );
});

test('a status change refuses a reason that does not match its action', async (t) => {
  const { google } = stubBatch(t, () => ({ status: 200, body: {} }));
  for (const change of [
    { deviceId: 'd1', action: 'deprovision' },
    { deviceId: 'd1', action: 'disable', deprovisionReason: retireReason },
    {
      deviceId: 'd1',
      action: 'reenable',
      deprovisionReason: replacementReason,
    },
  ]) {
    await assert.rejects(
      new GoogleDeviceReader({ batch: fastBatch() }).changeDeviceStatus(
        credential,
        'C0123456',
        [change],
        signal(),
      ),
      { name: 'GoogleConnectionError', code: 'invalid-response' },
      `${change.action} with ${change.deprovisionReason}`,
    );
  }
  assert.equal(google.sent.length, 0, 'No part leaves the worker.');
});

test('issueDeviceCommands sends one POST part per device with the write scope', async (t) => {
  const commands = { d1: '4100000001', d2: '4100000002' };
  const { google, scopes } = stubBatch(t, (part) => {
    const deviceId = part.path.includes('/d1:') ? 'd1' : 'd2';
    return { status: 200, body: { commandId: commands[deviceId] } };
  });
  const result = await new GoogleDeviceReader({
    batch: fastBatch(),
  }).issueDeviceCommands(
    credential,
    'C0123456',
    [
      { deviceId: 'd1', commandType: 'REBOOT' },
      { deviceId: 'd2', commandType: 'REBOOT' },
    ],
    signal(),
  );
  assert.deepEqual(
    scopes,
    [writeScope],
    'The issue token uses the write scope.',
  );
  assert.deepEqual(
    google.sent[0].map((part) => [part.method, part.path, part.body]),
    [
      [
        'POST',
        '/admin/directory/v1/customer/C0123456/devices/chromeos/d1:issueCommand',
        { commandType: 'REBOOT' },
      ],
      [
        'POST',
        '/admin/directory/v1/customer/C0123456/devices/chromeos/d2:issueCommand',
        { commandType: 'REBOOT' },
      ],
    ],
    'Reboot carries no payload.',
  );
  assert.deepEqual(result.succeeded.get('d1'), [{ commandId: '4100000001' }]);
  assert.deepEqual(result.succeeded.get('d2'), [{ commandId: '4100000002' }]);
});

test('issueDeviceCommands keeps a refusal and a body without a commandId apart', async (t) => {
  stubBatch(t, (part) =>
    part.path.includes('/d1:')
      ? {
          status: 400,
          body: {
            error: {
              code: 400,
              message: 'The device must be active to receive a command.',
              errors: [{ reason: 'failedPrecondition' }],
            },
          },
        }
      : { status: 200, body: {} },
  );
  const result = await new GoogleDeviceReader({
    batch: fastBatch(),
  }).issueDeviceCommands(
    credential,
    'C0123456',
    [
      { deviceId: 'd1', commandType: 'REBOOT' },
      { deviceId: 'd2', commandType: 'REBOOT' },
    ],
    signal(),
  );
  assert.deepEqual(
    [
      result.failed.get('d1').kind,
      result.failed.get('d1').status,
      result.failed.get('d1').reason,
    ],
    ['rejected', 400, 'failedPrecondition'],
  );
  assert.deepEqual(
    [result.failed.get('d2').kind, result.failed.get('d2').reason],
    ['invalid-response', 'parse-failed'],
  );
  assert.equal(result.succeeded.size, 0);
});

test('deviceCommands reads one command per device with the inventory scope', async (t) => {
  const { google, scopes } = stubBatch(t, (part) => {
    const commandId = part.path.split('/').at(-1);
    return {
      status: 200,
      body: {
        commandId,
        state: 'ACKED_BY_CLIENT',
        issueTime: '2026-10-21T12:00:00Z',
        commandExpireTime: '2026-10-27T12:00:00Z',
      },
    };
  });
  const result = await new GoogleDeviceReader({
    batch: fastBatch(),
  }).deviceCommands(
    credential,
    'C0123456',
    [
      { deviceId: 'd1', commandId: '4100000001' },
      { deviceId: 'd2', commandId: '4100000002' },
    ],
    signal(),
  );
  assert.deepEqual(
    scopes,
    [deviceScope],
    'The poll token uses the read-only inventory scope.',
  );
  assert.deepEqual(
    google.sent[0].map((part) => [part.method, part.path]),
    [
      [
        'GET',
        '/admin/directory/v1/customer/C0123456/devices/chromeos/d1/commands/4100000001',
      ],
      [
        'GET',
        '/admin/directory/v1/customer/C0123456/devices/chromeos/d2/commands/4100000002',
      ],
    ],
  );
  assert.deepEqual(result.succeeded.get('d1'), [
    {
      commandId: '4100000001',
      state: 'ACKED_BY_CLIENT',
      issuedAt: '2026-10-21T12:00:00.000Z',
      expiresAt: '2026-10-27T12:00:00.000Z',
      result: null,
      executedAt: null,
      errorMessage: null,
    },
  ]);
});

test('deviceCommands reads an execution result and passes an unknown state through', async (t) => {
  stubBatch(t, (part) =>
    part.path.includes('/d1/')
      ? {
          status: 200,
          body: {
            commandId: '4100000001',
            state: 'EXECUTED_BY_CLIENT',
            commandExpireTime: '2026-10-27T12:00:00Z',
            commandResult: {
              result: 'FAILURE',
              executeTime: '2026-10-21T12:05:00Z',
              errorMessage: 'The device failed to execute the command.',
            },
          },
        }
      : { status: 200, body: { commandId: '4100000002', state: 'NEW_STATE' } },
  );
  const result = await new GoogleDeviceReader({
    batch: fastBatch(),
  }).deviceCommands(
    credential,
    'C0123456',
    [
      { deviceId: 'd1', commandId: '4100000001' },
      { deviceId: 'd2', commandId: '4100000002' },
    ],
    signal(),
  );
  assert.deepEqual(result.succeeded.get('d1'), [
    {
      commandId: '4100000001',
      state: 'EXECUTED_BY_CLIENT',
      issuedAt: null,
      expiresAt: '2026-10-27T12:00:00.000Z',
      result: 'FAILURE',
      executedAt: '2026-10-21T12:05:00.000Z',
      errorMessage: 'The device failed to execute the command.',
    },
  ]);
  assert.equal(result.succeeded.get('d2')[0].state, 'NEW_STATE');
});

test('deviceCommands refuses an answer for another command', async (t) => {
  stubBatch(t, () => ({
    status: 200,
    body: { commandId: '4100000009', state: 'PENDING' },
  }));
  const result = await new GoogleDeviceReader({
    batch: fastBatch(),
  }).deviceCommands(
    credential,
    'C0123456',
    [{ deviceId: 'd1', commandId: '4100000001' }],
    signal(),
  );
  assert.equal(result.failed.get('d1').kind, 'invalid-response');
});

test('deviceCommands refuses a command ID that is not digits', async (t) => {
  const { google } = stubBatch(t, () => ({ status: 200, body: {} }));
  await assert.rejects(
    new GoogleDeviceReader({ batch: fastBatch() }).deviceCommands(
      credential,
      'C0123456',
      [{ deviceId: 'd1', commandId: '4-1' }],
      signal(),
    ),
    { name: 'GoogleConnectionError', code: 'invalid-response' },
  );
  assert.equal(google.sent.length, 0);
});

/** A batch service that records the options of each call and answers no part. */
function recordingBatch() {
  const calls = [];
  return {
    calls,
    async execute(options) {
      calls.push(options.options);
      return { succeeded: new Map(), failed: new Map() };
    },
  };
}

test('every device write and read call forwards the quota options', async () => {
  const batch = recordingBatch();
  const reader = new GoogleDeviceReader({ batch });
  const quota = { quotaTimeLimitMs: 900_000, maxDelayMs: 60_000 };
  await reader.patchDevices(
    credential,
    'C0123456',
    [{ deviceId: 'd1', fields: { annotatedLocation: '/School A' } }],
    signal(),
    quota,
  );
  await reader.issueDeviceCommands(
    credential,
    'C0123456',
    [{ deviceId: 'd1', commandType: 'REBOOT' }],
    signal(),
    quota,
  );
  await reader.deviceCommands(
    credential,
    'C0123456',
    [{ deviceId: 'd1', commandId: '4100000001' }],
    signal(),
    quota,
  );
  await reader.changeDeviceStatus(
    credential,
    'C0123456',
    [{ deviceId: 'd1', action: 'disable' }],
    signal(),
    quota,
  );
  await reader.deviceStates(credential, 'C0123456', ['d1'], signal(), quota);
  assert.equal(batch.calls.length, 5);
  for (const options of batch.calls) {
    assert.equal(options.quotaTimeLimitMs, 900_000);
    assert.equal(options.maxDelayMs, 60_000);
  }
});

test('a call without quota options keeps the batch defaults', async () => {
  const batch = recordingBatch();
  const reader = new GoogleDeviceReader({ batch });
  await reader.patchDevices(
    credential,
    'C0123456',
    [{ deviceId: 'd1', fields: { annotatedLocation: '/School A' } }],
    signal(),
  );
  assert.equal(batch.calls.length, 1);
  assert.equal('quotaTimeLimitMs' in batch.calls[0], false);
  assert.equal('maxDelayMs' in batch.calls[0], false);
  assert.equal(batch.calls[0].batchSize, 250);
});

/** A 2xx batchChangeStatus answer that accepts every device of the part. */
const statusAccepted = (part) => ({
  status: 200,
  body: {
    changeChromeOsDeviceStatusResults: part.body.deviceIds.map((deviceId) => ({
      deviceId,
      response: {},
    })),
  },
});

test('applyDeviceChanges sends PATCH parts and status parts in one multipart body', async (t) => {
  const { google, scopes } = stubBatch(t, (part) =>
    part.method === 'PATCH' ? patchedDevice(part) : statusAccepted(part),
  );
  const sent = [];
  const result = await new GoogleDeviceReader({
    batch: fastBatch(),
  }).applyDeviceChanges(
    credential,
    'C0123456',
    [
      { deviceId: 'd1', fields: { annotatedLocation: '/School B' } },
      { deviceId: 'd2', action: 'disable' },
      { deviceId: 'd3', action: 'disable' },
      {
        deviceId: 'd4',
        action: 'deprovision',
        deprovisionReason: retireReason,
      },
      { deviceId: 'd5', fields: { notes: null } },
    ],
    signal(),
    {
      onSend: (parts) =>
        void sent.push(
          parts.map((part) => [part.id, part.callType, part.deviceIds]),
        ),
    },
  );
  assert.deepEqual(
    scopes,
    [writeScope],
    'The mixed call reads the write scope.',
  );
  assert.equal(
    google.sent.length,
    1,
    'One mixed round leaves in one multipart request.',
  );
  assert.deepEqual(
    google.sent[0].map((part) => [part.method, part.key]),
    [
      ['PATCH', 'd1'],
      ['PATCH', 'd5'],
      ['POST', 'chromeos'],
      ['POST', 'chromeos'],
    ],
  );
  assert.deepEqual(google.sent[0][1].body, { notes: null });
  assert.deepEqual(
    google.sent[0]
      .slice(2)
      .map((part) => [
        part.body.changeChromeOsDeviceStatusAction,
        part.body.deviceIds,
        part.body.deprovisionReason ?? null,
      ]),
    [
      ['CHANGE_CHROME_OS_DEVICE_STATUS_ACTION_DISABLE', ['d2', 'd3'], null],
      [
        'CHANGE_CHROME_OS_DEVICE_STATUS_ACTION_DEPROVISION',
        ['d4'],
        retireReason,
      ],
    ],
  );
  assert.deepEqual(
    sent,
    [
      [
        ['patch:d1', 'patch', ['d1']],
        ['patch:d5', 'patch', ['d5']],
        ['status:1', 'status', ['d2', 'd3']],
        ['status:2', 'status', ['d4']],
      ],
    ],
    'onSend names the call type and the devices of every part.',
  );
  assert.deepEqual(
    result.parts.map((part) => [part.id, part.callType, part.deviceIds.length]),
    [
      ['patch:d1', 'patch', 1],
      ['patch:d5', 'patch', 1],
      ['status:1', 'status', 2],
      ['status:2', 'status', 1],
    ],
  );
  assert.equal(
    result.result.succeeded.get('patch:d1')[0].annotatedLocation,
    '/School B',
  );
  assert.deepEqual(
    result.result.succeeded.get('status:1')[0].map((answer) => answer.deviceId),
    ['d2', 'd3'],
  );
  assert.deepEqual(
    result.result.succeeded.get('status:2')[0].map((answer) => answer.outcome),
    ['succeeded'],
  );
});

test('a status part of a mixed call takes one action and one reason, with 50 devices at most', async (t) => {
  const { google } = stubBatch(t, (part) =>
    part.method === 'PATCH' ? patchedDevice(part) : statusAccepted(part),
  );
  const disabled = Array.from({ length: 51 }, (_, index) => `d${index + 1}`);
  await new GoogleDeviceReader({
    batch: fastBatch(),
  }).applyDeviceChanges(
    credential,
    'C0123456',
    [
      ...disabled.map((deviceId) => ({ deviceId, action: 'disable' })),
      { deviceId: 'd52', action: 'reenable' },
      {
        deviceId: 'd53',
        action: 'deprovision',
        deprovisionReason: retireReason,
      },
      {
        deviceId: 'd54',
        action: 'deprovision',
        deprovisionReason: replacementReason,
      },
    ],
    signal(),
  );
  assert.deepEqual(
    google.sent[0].map((part) => [
      part.body.changeChromeOsDeviceStatusAction,
      part.body.deviceIds.length,
      part.body.deprovisionReason ?? null,
    ]),
    [
      ['CHANGE_CHROME_OS_DEVICE_STATUS_ACTION_DISABLE', 50, null],
      ['CHANGE_CHROME_OS_DEVICE_STATUS_ACTION_DISABLE', 1, null],
      ['CHANGE_CHROME_OS_DEVICE_STATUS_ACTION_REENABLE', 1, null],
      ['CHANGE_CHROME_OS_DEVICE_STATUS_ACTION_DEPROVISION', 1, retireReason],
      [
        'CHANGE_CHROME_OS_DEVICE_STATUS_ACTION_DEPROVISION',
        1,
        replacementReason,
      ],
    ],
    'Each part holds one action and one reason, and 50 devices at most.',
  );
});

test('a transient answer on a status part of a mixed call stays final', async (t) => {
  const { google } = stubBatch(t, (part) =>
    part.method === 'PATCH'
      ? patchedDevice(part)
      : { status: 503, body: { error: { code: 503, message: 'Unavailable' } } },
  );
  const result = await new GoogleDeviceReader({
    batch: fastBatch(),
  }).applyDeviceChanges(
    credential,
    'C0123456',
    [
      { deviceId: 'd1', fields: { notes: 'a note' } },
      { deviceId: 'd2', action: 'disable' },
    ],
    signal(),
  );
  assert.equal(
    google.sent.length,
    1,
    'A status POST never repeats after a transient answer.',
  );
  assert.equal(result.result.failed.get('status:1').kind, 'transient');
  assert.ok(
    result.result.succeeded.has('patch:d1'),
    'The field write of the same request still answers.',
  );
  assert.equal(result.result.failed.has('status:1'), true);
});

test('a quota answer retries each part of a mixed call under the stall clock', async (t) => {
  const clock = quotaClock();
  const { google } = stubBatch(t, (part, round) =>
    round === 0
      ? quotaPart
      : part.method === 'PATCH'
        ? patchedDevice(part)
        : statusAccepted(part),
  );
  const result = await new GoogleDeviceReader({
    batch: new GoogleBatchService({
      sleep: clock.sleep,
      now: clock.now,
      random: clock.random,
    }),
  }).applyDeviceChanges(
    credential,
    'C0123456',
    [
      { deviceId: 'd1', fields: { notes: 'a note' } },
      { deviceId: 'd2', action: 'disable' },
    ],
    signal(),
    { quotaTimeLimitMs: 900_000, maxDelayMs: 60_000 },
  );
  assert.deepEqual(
    google.sent.map((round) => round.map((part) => part.method)),
    [
      ['PATCH', 'POST'],
      ['PATCH', 'POST'],
    ],
    'Every part of the round retries in the next round.',
  );
  assert.equal(result.result.succeeded.get('patch:d1')[0].deviceId, 'd1');
  assert.deepEqual(
    result.result.succeeded.get('status:1')[0].map((answer) => answer.deviceId),
    ['d2'],
  );
});

test('a quota stall past the limit fails both parts of a mixed call', async (t) => {
  // A zero jitter would schedule every retry at once and never advance the stall clock.
  const clock = quotaClock({ random: () => 1 });
  const { google } = stubBatch(t, () => quotaPart);
  const result = await new GoogleDeviceReader({
    batch: new GoogleBatchService({
      sleep: clock.sleep,
      now: clock.now,
      random: clock.random,
    }),
  }).applyDeviceChanges(
    credential,
    'C0123456',
    [
      { deviceId: 'd1', fields: { notes: 'a note' } },
      { deviceId: 'd2', action: 'disable' },
    ],
    signal(),
    { quotaTimeLimitMs: 5_000, maxDelayMs: 60_000 },
  );
  assert.ok(google.sent.length > 1);
  assert.deepEqual(
    [
      result.result.failed.get('patch:d1'),
      result.result.failed.get('status:1'),
    ].map((failure) => [failure.kind, failure.reason]),
    [
      ['quota', 'quota-time-limit'],
      ['quota', 'quota-time-limit'],
    ],
  );
});

test('a mixed call refuses more than 250 changes and a repeated field write', async (t) => {
  const { google } = stubBatch(t, (part) =>
    part.method === 'PATCH' ? patchedDevice(part) : statusAccepted(part),
  );
  const reader = new GoogleDeviceReader({ batch: fastBatch() });
  await assert.rejects(
    reader.applyDeviceChanges(
      credential,
      'C0123456',
      Array.from({ length: 251 }, (_, index) => ({
        deviceId: `d${index + 1}`,
        action: 'disable',
      })),
      signal(),
    ),
    { name: 'GoogleConnectionError', code: 'invalid-response' },
  );
  await assert.rejects(
    reader.applyDeviceChanges(
      credential,
      'C0123456',
      [
        { deviceId: 'd1', fields: { notes: 'one' } },
        { deviceId: 'd1', fields: { notes: 'two' } },
      ],
      signal(),
    ),
    { name: 'GoogleConnectionError', code: 'invalid-response' },
  );
  assert.equal(google.sent.length, 0, 'A refused call sends nothing.');
});

test('batch-size-limit: a device batch answer above the limit leaves once', async (t) => {
  const large = {
    deviceId: 'd1',
    serialNumber: 'S-d1',
    orgUnitPath: '/School A',
    notes: 'x'.repeat(4 * 1024 * 1024),
  };
  for (const form of ['declared', 'chunked', 'gzip']) {
    const { google } = await stubConnection(
      t,
      () => ({ status: 200, body: large }),
      form,
    );
    await assert.rejects(
      new GoogleDeviceReader({ batch: fastBatch() }).deviceBatch(
        credential,
        'C0123456',
        ['d1'],
        signal(),
      ),
      { name: 'GoogleConnectionError', code: 'invalid-response' },
      form,
    );
    assert.equal(google.sent.length, 1, `${form}: one request leaves`);
    t.mock.restoreAll();
  }
});
