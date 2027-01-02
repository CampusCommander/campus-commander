import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import https from 'node:https';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { MOCK_SCOPES, mockExitedError } from './admin-sdk-mock-fixture.mjs';
import { GOOGLE_SETUP_SCOPES } from '../libs/application-contracts/src/lib/google-capabilities.ts';
import {
  assertPartSelector,
  parseAttackOnly,
  parseMockPart,
} from './mock-integration-parts.mjs';
import { qualifyDeviceWritesOnMock } from './device-write-mock.mjs';
import { qualifyDeviceWriteScopeOnMock } from './device-write-scope-mock.mjs';
import { sessionNeedsRenewal } from './review-session.mjs';
import { qualifyUserAccountsOnMock } from './user-account-mock.mjs';
import { qualifyPasswordSearchOnMock } from './user-password-search-mock.mjs';
import { qualifyUserExportOnMock } from './user-export-mock.mjs';
import { qualifyUserImportOnMock } from './user-import-mock.mjs';
import {
  DEVICE_WRITE_ACCESS_DENIED_MESSAGE,
  deviceOrgUnitTreeMessage,
  deviceWriteAccessMessage,
} from '../libs/application-contracts/src/lib/device-write-access-message.ts';

/** Google battery health values as Campus Commander classifies them. */
const batteryHealth = {
  BATTERY_HEALTH_NORMAL: 'normal',
  BATTERY_REPLACE_SOON: 'replace-soon',
  BATTERY_REPLACE_NOW: 'replace-now',
};
/** The mock reports at most this many rows per query in this flow. */
const queryLimit = 100;
/** The write scope the device write jobs request. */
const writeScope =
  'https://www.googleapis.com/auth/admin.directory.device.chromeos';

/** The full sync timeout. The scale run records an unfinished sync as a finding. */
function syncTimeoutMs() {
  const seconds = Number(process.env.CC_MOCK_SYNC_TIMEOUT_SECONDS ?? 3600);
  assert.ok(
    Number.isFinite(seconds) && seconds > 0,
    'CC_MOCK_SYNC_TIMEOUT_SECONDS must be a positive number of seconds.',
  );
  return seconds * 1000;
}

/**
 * Call one Google hostname through the mock's published Google port.
 *
 * The container network aliases carry the names inside the harness network. From the
 * harness, the request dials loopback and keeps the hostname for TLS and routing.
 */
function mockGoogle({ mock, host, path, token, method = 'GET', body }) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const request = https.request(
      {
        host,
        port: mock.googlePort,
        path,
        method,
        ca: mock.ca,
        servername: host,
        lookup: (_name, _options, done) =>
          done(null, [{ address: '127.0.0.1', family: 4 }]),
        headers: {
          host,
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(payload === undefined
            ? {}
            : {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(payload),
              }),
        },
        timeout: 20000,
      },
      (response) => {
        let text = '';
        response.on('data', (chunk) => (text += chunk));
        response.on('end', () =>
          resolve({ status: response.statusCode, text }),
        );
      },
    );
    request.on('error', reject);
    request.on('timeout', () =>
      request.destroy(new Error('The mock Google request timed out.')),
    );
    request.end(payload);
  });
}

/** Mint an access token for the mock's administrator through the control API. */
async function mockToken(mock, scope) {
  const response = await fetch(
    `${mock.controlUrl}/domains/${mock.customerId}/tokens`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ subject: mock.adminEmail, scopes: [scope] }),
    },
  );
  assert.equal(
    response.status,
    200,
    `The mock token request answered ${response.status}.`,
  );
  return (await response.json()).access_token;
}

/** The device telemetry the mock holds, read back over its Google surface. */
async function readMockTelemetry(mock, deviceId, scope) {
  const token = await mockToken(mock, scope);
  const host = 'chromemanagement.googleapis.com';
  const response = await mockGoogle({
    mock,
    host,
    path: `/v1/customers/${mock.customerId}/telemetry/devices/${encodeURIComponent(deviceId)}?readMask=deviceId,batteryInfo,batteryStatusReport`,
    token,
  });
  if (response.status === 404) return null;
  assert.equal(
    response.status,
    200,
    `The mock telemetry read answered ${response.status}: ${response.text}`,
  );
  return JSON.parse(response.text);
}

/** Every device the mock holds, read back over its Google surface. */
async function readMockDevices(mock) {
  const token = await mockToken(
    mock,
    'https://www.googleapis.com/auth/admin.directory.device.chromeos.readonly',
  );
  const devices = [];
  let pageToken = '';
  for (;;) {
    const response = await mockGoogle({
      mock,
      host: 'admin.googleapis.com',
      path: `/admin/directory/v1/customer/${mock.customerId}/devices/chromeos?maxResults=300&projection=FULL${
        pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''
      }`,
      token,
    });
    assert.equal(
      response.status,
      200,
      `The mock device list answered ${response.status}: ${response.text}`,
    );
    const body = JSON.parse(response.text);
    devices.push(...(body.chromeosdevices ?? []));
    if (!body.nextPageToken) return devices;
    pageToken = body.nextPageToken;
  }
}

/**
 * The battery class and capacity that Campus Commander derives from one telemetry
 * device: the newest report that names a known health value wins.
 * `libs/google-connection/src/lib/devices.ts` holds the same rule.
 */
export function expectedBattery(telemetry) {
  const design = Number(telemetry.batteryInfo?.[0]?.designCapacity);
  const reports = (telemetry.batteryStatusReport ?? [])
    .map((report) => ({
      reportedAt: new Date(report.reportTime).toISOString(),
      health: batteryHealth[report.batteryHealth] ?? null,
      capacityPercent:
        Number.isFinite(design) && design > 0
          ? Math.min(
              200,
              Math.round((Number(report.fullChargeCapacity) * 100) / design),
            )
          : null,
    }))
    .sort(
      (left, right) =>
        Date.parse(right.reportedAt) - Date.parse(left.reportedAt),
    );
  return reports.find((report) => report.health !== null) ?? null;
}

/**
 * The Fleet Status contracts of card FS1a. The repository test loader resolves their extensionless
 * imports, so the check reads the same schema, link builder, and expansion the API uses.
 */
async function fleetStatusContracts() {
  await import('../libs/application-contracts/test-register.mjs');
  return import('../libs/application-contracts/src/lib/fleet-status.ts');
}

/** Sign in as the review administrator through the simulated provider. */
async function reviewSignIn({ request, ca, publicOrigin }) {
  const start = await request(`${publicOrigin}/api/auth/login`, { ca });
  assert.equal(start.status, 303, start.text);
  const cookie = start.headers['set-cookie'][0].split(';')[0];
  const authorize = new URL(start.headers.location);
  authorize.searchParams.set('review_identity', 'administrator');
  const granted = await request(authorize, { ca });
  assert.equal(granted.status, 303, granted.text);
  const finish = await request(new URL(granted.headers.location), {
    ca,
    cookie,
  });
  assert.equal(finish.status, 303, finish.text);
  const sessionCookie = finish.headers['set-cookie']
    ?.find((entry) => entry.startsWith('__Host-cc-session='))
    ?.split(';')[0];
  assert.ok(
    sessionCookie,
    `The review sign-in returned no session: ${finish.status} ${String(finish.headers.location)}`,
  );
  return sessionCookie;
}

/**
 * B6 C4: run the real scoped client and the real write-access check against the
 * mock, with a recording transport at the provider request bound. The probe
 * asserts the issued scope set and every Directory request.
 */
async function qualifyWriteAccessProvider(mock) {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      '--import',
      './libs/application-contracts/test-register.mjs',
      'api-e2e/device-write-access-provider-probe.mjs',
    ],
    {
      cwd: process.cwd(),
      timeout: 120_000,
      env: {
        ...process.env,
        CC_PROBE_CA: mock.caFile,
        CC_PROBE_PORT: String(mock.googlePort),
        CC_PROBE_CUSTOMER: mock.customerId,
        CC_PROBE_KEY: mock.keyFile,
        CC_PROBE_SUBJECT: mock.adminEmail,
      },
    },
  );
  const trace = JSON.parse(stdout.trim().split('\n').at(-1));
  await mkdir('dist/client-review', { recursive: true });
  await writeFile(
    'dist/client-review/device-write-access-provider-trace.json',
    `${JSON.stringify(trace, null, 2)}\n`,
    { mode: 0o600 },
  );
  return trace;
}

/**
 * Run the shared setup that each part calls: sign-in, connection, schedule
 * seed, long Asset tag write, device refresh, and hierarchy refresh.
 */
async function setupMockIntegration(options) {
  const { mock, watch, request, ca, publicOrigin, migrator } = options;
  // The shared loader resolves the extensionless TypeScript imports of the test contracts.
  await import('../libs/application-contracts/test-register.mjs');
  // Every step below depends on the running mock. A stopped container fails
  // this flow with the mock log instead of a later connection error.
  const check = () => watch?.assertRunning();
  check();
  let cookie = await reviewSignIn({ request, ca, publicOrigin });
  // The idle window slides on every request. A session inside its last 30
  // seconds signs in again before the next call, so a helper call never races
  // the absolute lifetime. Every sign-in also replaces the CSRF token the
  // callers send.
  let active;
  let earlyRenewals = 0;
  const readSession = async () => {
    const response = await request(`${publicOrigin}/api/auth/session`, {
      ca,
      cookie,
    });
    assert.equal(response.status, 200, response.text);
    active = JSON.parse(response.text);
    return active;
  };
  const signInAgain = async () => {
    cookie = await reviewSignIn({ request, ca, publicOrigin });
    return readSession();
  };
  const session = async () => {
    check();
    const response = await request(`${publicOrigin}/api/auth/session`, {
      ca,
      cookie,
    });
    if (response.status === 401) {
      return signInAgain();
    }
    assert.equal(response.status, 200, response.text);
    active = JSON.parse(response.text);
    if (!sessionNeedsRenewal(active.expiresAt)) return active;
    earlyRenewals += 1;
    return signInAgain();
  };
  active = await session();
  const headers = () => ({
    origin: publicOrigin,
    'x-csrf-token': active.csrfToken,
  });
  // Every call carries the session cookie.
  const call = async (path, options = {}) => {
    check();
    return request(`${publicOrigin}${path}`, { ca, cookie, ...options });
  };

  const staged = await call('/api/google-connection/candidates', {
    method: 'POST',
    headers: headers(),
    body: {
      id: randomUUID(),
      clientId: mock.key.client_id,
      subject: mock.adminEmail,
      serviceAccount: mock.key,
    },
  });
  assert.equal(staged.status, 201, staged.text);
  const candidate = JSON.parse(staged.text);
  assert.equal(candidate.status, 'ready');
  assert.equal(candidate.observation.customerId, mock.customerId);
  const confirmed = await call(
    `/api/google-connection/candidates/${candidate.id}/confirm`,
    {
      method: 'POST',
      headers: headers(),
      body: { customerId: mock.customerId, confirmed: true },
    },
  );
  assert.ok([200, 201].includes(confirmed.status), confirmed.text);
  const connection = JSON.parse(
    (await call('/api/google-connection')).text,
  ).connection;
  assert.equal(connection.customerId, mock.customerId);
  assert.equal(
    (await call('/api/google-connection')).text.includes(mock.key.private_key),
    false,
  );

  // FX-1: the connection confirm seeds the two system sync schedules without an
  // API restart. The confirm answer does not wait for the seed, so poll the
  // schedule list for up to 60 seconds before the next step.
  const scheduleDeadline = Date.now() + 60_000;
  let systemSchedules = [];
  for (;;) {
    const response = await call('/api/job-schedules?system=true');
    assert.equal(response.status, 200, response.text);
    systemSchedules = JSON.parse(response.text).schedules;
    if (systemSchedules.length === 2) break;
    assert.ok(
      Date.now() < scheduleDeadline,
      `The system sync schedules did not appear within 60 seconds: ${JSON.stringify(systemSchedules)}`,
    );
    await delay(1000);
  }
  const systemByEntity = new Map(
    systemSchedules.map((schedule) => [schedule.job.entityType, schedule]),
  );
  assert.deepEqual(
    [...systemByEntity.keys()].sort(),
    ['device', 'user'],
    JSON.stringify(systemSchedules),
  );
  for (const [entityType, runTime] of [
    ['device', '02:00'],
    ['user', '03:00'],
  ]) {
    const schedule = systemByEntity.get(entityType);
    assert.equal(schedule.system, true, JSON.stringify(schedule));
    assert.equal(schedule.enabled, true, JSON.stringify(schedule));
    assert.equal(schedule.frequency, 'daily', JSON.stringify(schedule));
    assert.equal(schedule.runTime, runTime, JSON.stringify(schedule));
    assert.equal(
      schedule.timeZone,
      'America/New_York',
      JSON.stringify(schedule),
    );
    assert.equal(schedule.status, 'active', JSON.stringify(schedule));
    assert.match(schedule.displayId, /^SCH-\d{3,}$/);
    assert.match(schedule.job.displayId, /^REF-\d{3,}$/);
  }
  const seededSchedules = (
    await migrator.query(
      `SELECT j.type,j.display_id,s.frequency,to_char(s.run_time,'HH24:MI') AS run_time,
              s.timezone,s.system,s.enabled
       FROM cc.job_schedules s JOIN cc.jobs j ON j.job_id=s.job_id
       WHERE j.customer_id=$1 ORDER BY s.run_time`,
      [mock.customerId],
    )
  ).rows;
  assert.deepEqual(
    seededSchedules.map(({ display_id: _displayId, ...row }) => row),
    [
      {
        type: 'deviceFullSync',
        frequency: 'daily',
        run_time: '02:00',
        timezone: 'America/New_York',
        system: true,
        enabled: true,
      },
      {
        type: 'userFullSync',
        frequency: 'daily',
        run_time: '03:00',
        timezone: 'America/New_York',
        system: true,
        enabled: true,
      },
    ],
  );
  assert.match(seededSchedules[0].display_id, /^REF-\d{3,}$/);
  assert.match(seededSchedules[1].display_id, /^REF-\d{3,}$/);

  // IB1: Google allows 1 KB for an Asset tag. One mock device carries 1,024
  // characters before Refresh all, so the published page must hold it whole.
  const longAssetTag = 'A'.repeat(1024);
  const mockDevices = await readMockDevices(mock);
  const longTagDevice = mockDevices.find((device) => device.serialNumber);
  assert.ok(longTagDevice, 'The mock holds a device with a serial number.');
  const tagged = await mockGoogle({
    mock,
    host: 'admin.googleapis.com',
    path: `/admin/directory/v1/customer/${mock.customerId}/devices/chromeos/${encodeURIComponent(longTagDevice.deviceId)}?projection=FULL`,
    method: 'PATCH',
    token: await mockToken(
      mock,
      'https://www.googleapis.com/auth/admin.directory.device.chromeos',
    ),
    body: { annotatedAssetId: longAssetTag },
  });
  assert.equal(
    tagged.status,
    200,
    `The mock Asset tag write answered ${tagged.status}: ${tagged.text}`,
  );
  assert.equal(JSON.parse(tagged.text).annotatedAssetId, longAssetTag);
  // The mock hides a written device from list reads until its search index
  // catches up. Refresh all reads the list, so settle the index first.
  const settled = await fetch(
    `${mock.controlUrl}/domains/${mock.customerId}/index/flush`,
    { method: 'POST' },
  );
  assert.equal(
    settled.status,
    200,
    `The mock index flush answered ${settled.status}.`,
  );

  const startedAt = Date.now();
  const started = await call('/api/devices/sync', {
    method: 'POST',
    headers: headers(),
    body: {},
  });
  assert.ok([200, 201].includes(started.status), started.text);
  const deadline = startedAt + syncTimeoutMs();
  let state;
  for (;;) {
    const response = await call('/api/devices/sync');
    if (response.status === 401) {
      await signInAgain();
      continue;
    }
    assert.equal(response.status, 200, response.text);
    state = JSON.parse(response.text).sync;
    if (state.status !== 'running') break;
    assert.ok(
      Date.now() < deadline,
      `The full sync did not settle within ${syncTimeoutMs() / 1000} seconds.`,
    );
    await delay(2000);
  }
  const syncSeconds = (Date.now() - startedAt) / 1000;
  assert.equal(state.status, 'ready', JSON.stringify(state));
  assert.equal(state.telemetryFailure, null);

  const counts = await mock.counts();
  assert.equal(state.deviceCount, counts.devices);
  // S1-B2 O10 (slice 7c1): the full sync no longer writes the hierarchy. The manual refresh
  // route starts `orgUnitSync` through the job model and waits for its execution, so the next
  // table read holds the row the device and user sync checks inspect.
  const hierarchy = async () => {
    const refreshed = await call('/api/access/org-units/refresh', {
      method: 'POST',
      headers: headers(),
      body: {},
    });
    assert.equal(refreshed.status, 200, refreshed.text);
    assert.equal(
      JSON.parse(refreshed.text).state,
      'granted',
      'The orgUnitSync refresh did not complete.',
    );
    return (
      await migrator.query(
        `SELECT unit_count,failure,refreshed_at::text AS refreshed_at
         FROM cc.org_unit_hierarchy WHERE customer_id=$1`,
        [mock.customerId],
      )
    ).rows[0];
  };
  const deviceHierarchy = await hierarchy();
  assert.equal(
    deviceHierarchy.unit_count,
    counts.orgUnits,
    'The hierarchy holds the orgUnits mock count after the device sync.',
  );
  assert.equal(
    deviceHierarchy.failure,
    null,
    'The device sync records no hierarchy failure.',
  );
  const page = JSON.parse(
    (
      await call('/api/devices/query', {
        method: 'POST',
        headers: headers(),
        body: { limit: queryLimit },
      })
    ).text,
  ).page;
  assert.equal(page.total, counts.devices);
  assert.equal(page.matching, counts.devices);

  return {
    results: [
      `the mock credential connects with the mock administrator and customer ${mock.customerId}: pass`,
      'the Google connection confirm seeds the two system sync schedules: pass',
      `Refresh all publishes ${state.deviceCount} devices in ${syncSeconds.toFixed(1)} seconds: pass`,
    ],
    call,
    headers,
    session,
    signInAgain,
    earlyRenewals: () => earlyRenewals,
    state,
    counts,
    syncSeconds,
    page,
    deviceHierarchy,
    hierarchy,
    longAssetTag,
    longTagDevice,
  };
}

/**
 * Drive the review environment through the same API endpoints as the UI:
 * connect the mock credential, run Refresh all, and check the published devices
 * against the mock's own count and telemetry.
 *
 * Every failure path consults the mock watch before the caller tears the
 * environment down. A stopped mock explains the run, whatever request failed
 * first, so a request error never hides the container log.
 */
export async function qualifyAdminSdkMockIntegration(options) {
  const { watch } = options;
  try {
    return await runAdminSdkMockIntegration(options);
  } catch (error) {
    const log = watch?.exitedLog?.() ?? null;
    throw log === null ? error : mockExitedError(log, error);
  }
}

async function runAdminSdkMockIntegration(options) {
  const {
    mock,
    watch,
    request,
    ca,
    publicOrigin,
    redis,
    customer,
    migrator,
    artifactsRoot,
    kestra,
    docker,
    restartApi,
    restartWorker,
    redisName,
    connectRedis,
    restartRedis,
    baseCommit,
    groupRoleUserIds,
    runDirectory,
    containers,
    apiLog,
    readRedis,
  } = options;
  const part = parseMockPart();
  assertPartSelector(part, parseAttackOnly());
  const setup = await setupMockIntegration(options);
  const {
    results: setupResults,
    call,
    headers,
    session,
    signInAgain,
    earlyRenewals,
    state,
    counts,
    syncSeconds,
    page,
    deviceHierarchy,
    hierarchy,
    longAssetTag,
    longTagDevice,
  } = setup;

  if (part === 'device-writes') {
    const results = await runMockDeviceWrites(options, setup);
    results.push(await runMockAttacks(options, 'device-writes'));
    return [...setupResults, ...results];
  }
  if (part === 'reconcile-waits') {
    return [...setupResults, await runMockAttacks(options, 'reconcile-waits')];
  }

  // FS1b: the Fleet Status device counts, and the T4 grid equality on the mock (T9, L2).
  const {
    deviceDrillThroughSchema,
    deviceFleetStatusLink,
    deviceFleetStatusSchema,
    expandDeviceDrillThrough,
  } = await fleetStatusContracts();
  const fleetResponse = await call(
    '/api/devices/fleet-status?timeZone=America%2FNew_York',
  );
  assert.equal(fleetResponse.status, 200, fleetResponse.text);
  const fleet = deviceFleetStatusSchema.parse(JSON.parse(fleetResponse.text));
  assert.equal(fleet.sync.status, 'ready', JSON.stringify(fleet.sync));
  assert.equal(fleet.timeZone, 'America/New_York');
  assert.equal(
    fleet.devices.population +
      fleet.devices.deprovisioned +
      fleet.devices.otherStatus,
    counts.devices,
    'Population plus Deprovisioned plus Other status equals deviceCount.',
  );
  // V3: the Device status section counts the whole district, and its rows partition it.
  assert.equal(
    fleet.devices.total,
    counts.devices,
    'The device total equals deviceCount.',
  );
  assert.equal(
    fleet.devices.active +
      fleet.devices.disabled +
      fleet.devices.deprovisioned +
      fleet.devices.otherStatus,
    fleet.devices.total,
    'Active, Disabled, Deprovisioned, and Other status add up to In district.',
  );
  assert.equal(
    fleet.devices.active + fleet.devices.disabled,
    fleet.devices.population,
    'Active and Disabled add up to the built population.',
  );
  const contactKeys = [
    'days0to7',
    'days8to28',
    'days29to90',
    'over90',
    'never',
  ];
  assert.equal(
    contactKeys.reduce((total, key) => total + fleet.contact[key], 0),
    fleet.devices.population,
    'The contact bands add up to the population.',
  );
  assert.equal(
    fleet.contact.noRecentContact,
    fleet.contact.days29to90 + fleet.contact.over90 + fleet.contact.never,
    'The headline adds 29 to 90 days, over 90 days, and never.',
  );
  assert.equal(
    ['normal', 'replaceSoon', 'replaceNow', 'noReport', 'unavailable'].reduce(
      (total, key) => total + fleet.battery[key],
      0,
    ),
    fleet.devices.population,
    'The battery classes add up to the population.',
  );
  // FS2b: the Auto-update expiration bands of section 7.2.
  const autoUpdateKeys = ['expired', 'within12Months', 'later', 'noData'];
  assert.equal(
    autoUpdateKeys.reduce((total, key) => total + fleet.autoUpdate[key], 0),
    fleet.devices.population,
    'The support-date bands add up to the population.',
  );
  assert.ok(
    fleet.autoUpdate.noData > 0,
    'The harness domain holds a device without a support date (M1).',
  );
  // M2: the harness domain holds a device that never synced.
  assert.ok(
    fleet.contact.never > 0,
    'The harness domain holds a device with no lastSync (M2).',
  );
  const datePage = async (body) =>
    JSON.parse(
      (
        await call('/api/devices/query', {
          method: 'POST',
          headers: headers(),
          body,
        })
      ).text,
    ).page;
  // A device without the stored date has an empty cell and counts as No data.
  const noDate = await datePage({
    predicates: [
      { field: 'status', operator: 'is', values: ['ACTIVE', 'DISABLED'] },
      { field: 'autoUpdateThrough', operator: 'isEmpty' },
    ],
    limit: queryLimit,
  });
  assert.equal(
    noDate.matching,
    fleet.autoUpdate.noData,
    'The grid count of the population without a date equals the No data count.',
  );
  assert.ok(
    noDate.rows.length > 0,
    'A device without a support date is a row.',
  );
  assert.ok(
    noDate.rows.every(
      (row) =>
        row.autoUpdateThrough === null || row.autoUpdateThrough === undefined,
    ),
    'A device without a support date holds an empty cell.',
  );
  // The grid carries the stored calendar date, with no time and no zone.
  const dated = await datePage({
    sort: { field: 'autoUpdateThrough', direction: 'desc' },
    limit: 1,
  });
  assert.equal(dated.rows.length, 1);
  assert.match(
    dated.rows[0].autoUpdateThrough,
    /^\d{4}-\d{2}-\d{2}$/,
    `The grid carries a support date: ${JSON.stringify(dated.rows[0])}`,
  );
  const fleetCounts = [
    [
      'devices.population',
      { section: 'devices', key: 'population' },
      fleet.devices.population,
    ],
    [
      'devices.total',
      { section: 'devices', key: 'total' },
      fleet.devices.total,
    ],
    [
      'devices.active',
      { section: 'devices', key: 'active' },
      fleet.devices.active,
    ],
    [
      'devices.disabled',
      { section: 'devices', key: 'disabled' },
      fleet.devices.disabled,
    ],
    [
      'devices.deprovisioned',
      { section: 'devices', key: 'deprovisioned' },
      fleet.devices.deprovisioned,
    ],
    ...Object.entries(fleet.contact).map(([key, value]) => [
      `contact.${key}`,
      { section: 'contact', key },
      value,
    ]),
    ...Object.entries(fleet.battery).map(([key, value]) => [
      `battery.${key}`,
      { section: 'battery', key },
      value,
    ]),
    ...Object.entries(fleet.autoUpdate).map(([key, value]) => [
      `autoUpdate.${key}`,
      { section: 'autoUpdate', key },
      value,
    ]),
    ...fleet.orgUnits.rows.map((row) => [
      `orgUnits ${row.path}`,
      { section: 'orgUnits', path: row.path },
      row.total,
    ]),
  ];
  let fleetLinks = 0;
  for (const [label, countKey, count] of fleetCounts) {
    const link = deviceFleetStatusLink(fleet, countKey);
    if (count === 0) {
      assert.equal(link, null, `${label} holds no link at zero.`);
      continue;
    }
    assert.ok(link, `${label} holds a link.`);
    fleetLinks += 1;
    const filters = new URL(link, 'http://localhost').searchParams.get(
      'filters',
    );
    const predicates = expandDeviceDrillThrough(
      deviceDrillThroughSchema.parse(JSON.parse(filters)),
      fleet.orgUnits,
    );
    assert.ok(predicates, `${label} expands over the answer.`);
    const linked = JSON.parse(
      (
        await call('/api/devices/query', {
          method: 'POST',
          headers: headers(),
          body: { predicates, limit: 1 },
        })
      ).text,
    ).page;
    assert.equal(linked.matching, count, `${label} matches the grid count.`);
  }
  assert.ok(
    fleetLinks > 0,
    'The answer holds at least one drill-through link.',
  );

  // IB1 acceptance: Refresh all lists a device whose Asset tag holds 1,024 characters.
  const taggedPage = JSON.parse(
    (
      await call('/api/devices/query', {
        method: 'POST',
        headers: headers(),
        body: {
          predicates: [
            {
              field: 'serialNumber',
              operator: 'equals',
              value: longTagDevice.serialNumber,
            },
          ],
          limit: queryLimit,
        },
      })
    ).text,
  ).page;
  const taggedRow = taggedPage.rows.find(
    (row) => row.deviceId === longTagDevice.deviceId,
  );
  assert.ok(
    taggedRow,
    `The grid lists the tagged device: ${JSON.stringify(taggedPage.rows)}`,
  );
  assert.equal(taggedRow.assetTag, longAssetTag);
  assert.equal(taggedRow.assetTag.length, 1024);
  const storedTag = (
    await migrator.query(
      'SELECT asset_tag FROM cc.devices WHERE customer_id=$1 AND device_id=$2',
      [mock.customerId, longTagDevice.deviceId],
    )
  ).rows[0].asset_tag;
  assert.equal(storedTag, longAssetTag, 'The stored row keeps the whole tag.');

  // U1: the sync stores the annotated user that the mock seeds.
  const seeded = await readMockDevices(mock);
  const withUser = seeded.find((device) => device.annotatedUser);
  const withoutUser = seeded.find((device) => !device.annotatedUser);
  assert.ok(withUser, 'The mock seed annotates one device with a user.');
  assert.ok(
    withoutUser,
    'The mock seed leaves one device without an annotated user.',
  );
  const withUserRecord = JSON.parse(
    (await call(`/api/devices/${withUser.deviceId}`)).text,
  ).device;
  assert.equal(withUserRecord.annotatedUser, withUser.annotatedUser);
  const withoutUserRecord = JSON.parse(
    (await call(`/api/devices/${withoutUser.deviceId}`)).text,
  ).device;
  assert.equal(withoutUserRecord.annotatedUser, null);
  const userPage = JSON.parse(
    (
      await call('/api/devices/query', {
        method: 'POST',
        headers: headers(),
        body: {
          predicates: [
            {
              field: 'annotatedUser',
              operator: 'equals',
              value: withUser.annotatedUser,
            },
          ],
          limit: queryLimit,
        },
      })
    ).text,
  ).page;
  const expectedUsers = (
    await migrator.query(
      'SELECT device_id FROM cc.devices WHERE customer_id=$1 AND removed_at IS NULL AND lower(annotated_user)=lower($2)',
      [mock.customerId, withUser.annotatedUser],
    )
  ).rows.map((row) => row.device_id);
  assert.ok(
    expectedUsers.includes(withUser.deviceId),
    'The stored row holds the seeded annotated user.',
  );
  assert.deepEqual(
    userPage.rows.map((row) => row.deviceId).sort(),
    [...expectedUsers].sort(),
    'The annotated-user text filter returns the seeded device.',
  );
  assert.equal(userPage.matching, expectedUsers.length);
  assert.equal(userPage.rows[0].annotatedUser, withUser.annotatedUser);
  const sortedPage = JSON.parse(
    (
      await call('/api/devices/query', {
        method: 'POST',
        headers: headers(),
        body: {
          sort: { field: 'annotatedUser', direction: 'asc' },
          limit: 1000,
        },
      })
    ).text,
  ).page;
  const expectedOrder = (
    await migrator.query(
      'SELECT device_id FROM cc.devices WHERE customer_id=$1 AND removed_at IS NULL ORDER BY annotated_user ASC NULLS LAST,device_id ASC',
      [mock.customerId],
    )
  ).rows.map((row) => row.device_id);
  assert.equal(sortedPage.rows.length, counts.devices);
  assert.deepEqual(
    sortedPage.rows.map((row) => row.deviceId),
    expectedOrder,
    'The annotated-user sort returns every device in the column order.',
  );
  assert.ok(
    sortedPage.rows.some((row) => row.deviceId === withUser.deviceId),
    'The annotated-user sort returns the seeded device.',
  );
  assert.equal(
    sortedPage.rows.at(-1).annotatedUser,
    null,
    'The annotated-user sort places a device without the value last.',
  );

  let compared = null;
  for (const row of page.rows.filter(
    (entry) => entry.battery.status === 'reported',
  )) {
    const telemetry = await readMockTelemetry(
      mock,
      row.deviceId,
      'https://www.googleapis.com/auth/chrome.management.telemetry.readonly',
    );
    const expected = telemetry ? expectedBattery(telemetry) : null;
    if (!expected) continue;
    const detail = JSON.parse(
      (await call(`/api/devices/${row.deviceId}`)).text,
    ).device;
    assert.equal(detail.battery.status, 'reported');
    assert.equal(detail.battery.health, expected.health);
    assert.equal(detail.battery.capacityPercent, expected.capacityPercent);
    assert.equal(
      Date.parse(detail.battery.reportedAt),
      Date.parse(expected.reportedAt),
    );
    compared = {
      deviceId: row.deviceId,
      health: expected.health,
      capacityPercent: expected.capacityPercent,
      reportedAt: expected.reportedAt,
    };
    break;
  }
  assert.ok(compared, 'No synced device matched the mock battery telemetry.');

  // K8: the Users API. Refresh Users syncs the directory, Grade level filters the
  // grid with the C1 attribute ID, Refresh Selected starts one job, and one user
  // reads by ID.
  const usersStarted = await call('/api/users/sync', {
    method: 'POST',
    headers: headers(),
    body: {},
  });
  assert.ok([200, 201].includes(usersStarted.status), usersStarted.text);
  const usersDeadline = Date.now() + syncTimeoutMs();
  let usersState;
  for (;;) {
    const response = await call('/api/users/sync');
    if (response.status === 401) {
      await signInAgain();
      continue;
    }
    assert.equal(response.status, 200, response.text);
    usersState = JSON.parse(response.text).sync;
    if (usersState.status !== 'running') break;
    assert.ok(
      Date.now() < usersDeadline,
      `The user sync did not settle within ${syncTimeoutMs() / 1000} seconds.`,
    );
    await delay(2000);
  }
  assert.equal(usersState.status, 'ready', JSON.stringify(usersState));
  assert.equal(usersState.failure, null);
  const userCounts = await mock.counts();
  assert.equal(usersState.userCount, userCounts.users);
  // S1-B2 O10: the full user sync refreshed the hierarchy again, and the failure stays null.
  const userHierarchy = await hierarchy();
  assert.equal(
    userHierarchy.failure,
    null,
    'The user sync records no hierarchy failure.',
  );
  assert.ok(
    userHierarchy.refreshed_at > deviceHierarchy.refreshed_at,
    'The user sync refreshes the hierarchy after the device sync.',
  );

  // D7: a Users grid refresh reads up to 500 held rows in one by-ids request. The mock
  // holds more than 500 users, so this body exceeds the 4,096-byte edge default and
  // proves the batch crosses the edge.
  const heldUsers = JSON.parse(
    (
      await call('/api/users/query', {
        method: 'POST',
        headers: headers(),
        body: { limit: 1000 },
      })
    ).text,
  ).page.rows;
  assert.ok(
    heldUsers.length >= 500,
    `The mock sync holds ${heldUsers.length} users, fewer than the 500 a grid refresh sends.`,
  );
  const byIdsBody = {
    userIds: heldUsers.slice(0, 500).map((row) => row.userId),
  };
  assert.ok(
    Buffer.byteLength(JSON.stringify(byIdsBody)) > 4096,
    'The by-ids body exceeds the 4,096-byte edge default.',
  );
  const byIds = await call('/api/users/by-ids', {
    method: 'POST',
    headers: headers(),
    body: byIdsBody,
  });
  assert.equal(byIds.status, 200, byIds.text);
  assert.equal(JSON.parse(byIds.text).rows.length, 500);

  // FS3b: the Fleet Status user counts, and the T4 grid equality on the mock (L4).
  const {
    expandUserDrillThrough,
    userDrillThroughSchema,
    userFleetStatusLink,
    userFleetStatusSchema,
  } = await fleetStatusContracts();
  const userFleetResponse = await call('/api/users/fleet-status');
  assert.equal(userFleetResponse.status, 200, userFleetResponse.text);
  const userFleet = userFleetStatusSchema.parse(
    JSON.parse(userFleetResponse.text),
  );
  assert.equal(userFleet.sync.status, 'ready', JSON.stringify(userFleet.sync));
  assert.equal(
    userFleet.users.total,
    userCounts.users,
    'The user total equals userCount.',
  );
  assert.equal(userFleet.sync.userCount, userFleet.users.total);
  const userMatching = async (predicates) =>
    JSON.parse(
      (
        await call('/api/users/query', {
          method: 'POST',
          headers: headers(),
          body: { predicates, limit: 1 },
        })
      ).text,
    ).page.matching;
  assert.equal(
    userFleet.users.suspended,
    await userMatching([
      { field: 'status', operator: 'is', values: ['suspended'] },
    ]),
    'The suspended total equals the grid status predicate.',
  );
  // V3: the status rows partition the district, and the admin counts cover active admins.
  assert.equal(
    userFleet.users.active +
      userFleet.users.suspended +
      userFleet.users.archived,
    userFleet.users.total,
    'Active, Suspended, and Archived add up to In district.',
  );
  assert.ok(
    userFleet.users.admins > 0,
    'The mock seeds an active admin (V3-4 A).',
  );
  assert.ok(
    userFleet.users.adminsWithoutTwoStep > 0,
    'The mock seeds an active admin without 2-step verification.',
  );
  assert.equal(
    await userMatching([
      { field: 'status', operator: 'is', values: ['active'] },
      { field: 'adminRole', operator: 'is', values: ['super', 'delegated'] },
    ]),
    userFleet.users.admins,
    'Admins equals the grid count of its link entries.',
  );
  assert.equal(
    await userMatching([
      { field: 'status', operator: 'is', values: ['active'] },
      { field: 'adminRole', operator: 'is', values: ['super', 'delegated'] },
      { field: 'twoStep', operator: 'is', values: ['not-enrolled'] },
    ]),
    userFleet.users.adminsWithoutTwoStep,
    'Admins without 2-step verification equals the grid count of its link entries.',
  );
  assert.ok(
    (await userMatching([
      { field: 'adminRole', operator: 'is', values: ['delegated'] },
    ])) > 0,
    'The mock seeds a delegated admin, so the role value selects a user.',
  );
  // Every count with a link answers the same matching count on the Users grid.
  const userFleetCounts = [
    ['users.total', { section: 'users', key: 'total' }, userFleet.users.total],
    ...[
      'active',
      'suspended',
      'archived',
      'admins',
      'adminsWithoutTwoStep',
    ].map((key) => [
      `users.${key}`,
      { section: 'users', key },
      userFleet.users[key],
    ]),
    ...userFleet.orgUnits.rows.map((row) => [
      `orgUnits ${row.path}`,
      { section: 'orgUnits', path: row.path },
      row.totalUsers,
    ]),
  ];
  let userFleetLinks = 0;
  for (const [label, countKey, count] of userFleetCounts) {
    const link = userFleetStatusLink(userFleet, countKey);
    if (count === 0) {
      assert.equal(link, null, `${label} holds no link at zero.`);
      continue;
    }
    assert.ok(link, `${label} holds a link.`);
    userFleetLinks += 1;
    const filters = new URL(link, 'http://localhost').searchParams.get(
      'filters',
    );
    const predicates = expandUserDrillThrough(
      userDrillThroughSchema.parse(JSON.parse(filters)),
      userFleet.orgUnits,
    );
    assert.ok(predicates, `${label} expands over the answer.`);
    assert.equal(
      await userMatching(predicates),
      count,
      `${label} matches the grid count.`,
    );
  }
  assert.ok(
    userFleetLinks > 0,
    'The user answer holds at least one drill-through link.',
  );
  assert.ok(
    userFleet.users.suspended > 0,
    'The mock users hold a suspended user.',
  );

  const gradePage = JSON.parse(
    (
      await call('/api/users/query', {
        method: 'POST',
        headers: headers(),
        body: {
          predicates: [
            {
              field: 'attribute',
              schemaName: 'StudentInfo',
              fieldName: 'GradeLevel',
              operator: 'numberRange',
              from: 6,
              to: 8,
            },
          ],
          limit: 1000,
        },
      })
    ).text,
  ).page;
  const expectedGrades = (
    await migrator.query(
      `SELECT count(*)::integer AS n FROM cc.users u
       WHERE u.customer_id=$1 AND u.removed_at IS NULL AND EXISTS(
         SELECT 1 FROM unnest(cc.user_attribute_numbers(u.custom_schemas #> '{StudentInfo,GradeLevel}'::text[])) n
         WHERE n BETWEEN 6 AND 8)`,
      [mock.customerId],
    )
  ).rows[0].n;
  assert.ok(expectedGrades > 0, 'The mock seeds a student in grades 6 to 8.');
  assert.equal(gradePage.total, userCounts.users);
  assert.equal(gradePage.matching, expectedGrades);
  assert.equal(gradePage.rows.length > 0, true);
  for (const row of gradePage.rows) {
    const grade = row.customSchemas?.StudentInfo?.GradeLevel;
    assert.ok(
      Number(grade) >= 6 && Number(grade) <= 8,
      `The page holds a user outside the grade range: ${row.userId} ${grade}.`,
    );
  }

  const usersTabId = randomUUID();
  const selectedIds = gradePage.rows.slice(0, 3).map((row) => row.userId);
  const before = {};
  for (const id of selectedIds) {
    const detail = JSON.parse(
      (await call(`/api/users/${encodeURIComponent(id)}`)).text,
    ).user;
    before[id] = detail.lastEntitySync;
  }
  const selected = await call('/api/users/selection/ops', {
    method: 'POST',
    headers: headers(),
    body: {
      gridId: 'users',
      tabId: usersTabId,
      ops: [{ op: 'select', ids: selectedIds }],
    },
  });
  assert.equal(selected.status, 200, selected.text);
  assert.equal(JSON.parse(selected.text).selection.added, selectedIds.length);
  const selectionRefresh = await call('/api/users/selection/refresh', {
    method: 'POST',
    headers: headers(),
    body: { gridId: 'users', tabId: usersTabId },
  });
  assert.equal(selectionRefresh.status, 201, selectionRefresh.text);
  const refreshed = JSON.parse(selectionRefresh.text).refresh;
  assert.equal(refreshed.selected, selectedIds.length);
  assert.match(
    refreshed.jobId,
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    'Refresh Selected starts one job.',
  );
  // Every selected user is claimed now, so the second request starts no job and answers 200.
  const claimed = await call('/api/users/selection/refresh', {
    method: 'POST',
    headers: headers(),
    body: { gridId: 'users', tabId: usersTabId },
  });
  assert.equal(claimed.status, 200, claimed.text);
  assert.equal(JSON.parse(claimed.text).refresh.jobId, null);
  // The worker re-reads the claimed users. The job settles and every observation time advances.
  const refreshDeadline = Date.now() + 60_000;
  let refreshJob;
  for (;;) {
    const listed = await call('/api/jobs?action=refresh-inventory&limit=100');
    assert.equal(listed.status, 200, listed.text);
    refreshJob = JSON.parse(listed.text).jobs.find(
      (entry) => entry.jobId === refreshed.jobId,
    );
    if (refreshJob?.status === 'completed') break;
    assert.ok(
      Date.now() < refreshDeadline,
      `The Refresh Selected job did not complete: ${JSON.stringify(refreshJob)}`,
    );
    await delay(500);
  }
  for (const id of selectedIds) {
    const detail = JSON.parse(
      (await call(`/api/users/${encodeURIComponent(id)}`)).text,
    ).user;
    assert.equal(detail.userId, id);
    assert.ok(
      Date.parse(detail.lastEntitySync) > Date.parse(before[id]),
      `Refresh Selected did not re-read ${id}: ${before[id]} -> ${detail.lastEntitySync}`,
    );
  }

  const userDetail = JSON.parse(
    (await call(`/api/users/${encodeURIComponent(selectedIds[0])}`)).text,
  ).user;
  assert.equal(userDetail.userId, selectedIds[0]);
  assert.equal(userDetail.stale, false);
  assert.equal(typeof userDetail.customSchemas, 'object');

  const categories = JSON.parse(
    (await call('/api/users/attribute-categories')).text,
  );
  const studentInfo = categories.categories.find(
    (category) => category.schemaName === 'StudentInfo',
  );
  assert.ok(studentInfo, 'The category read lists StudentInfo.');
  assert.ok(
    studentInfo.fields.some((field) => field.fieldName === 'GradeLevel'),
    'The category read lists GradeLevel.',
  );

  // K16: one create, one edit, and one delete reach Google through the job service and settle.
  const categoryResults = [];
  const categoryField = (name) => ({
    fieldId: null,
    fieldName: name,
    displayName: name,
    fieldType: 'STRING',
    multiValued: false,
    indexed: true,
    readAccessType: 'ADMINS_AND_SELF',
    numericIndexingSpec: null,
  });
  const categoryPlan = async (body) => {
    const answer = await call('/api/users/attribute-categories/plans', {
      method: 'POST',
      headers: headers(),
      body,
    });
    assert.equal(answer.status, 201, answer.text);
    return JSON.parse(answer.text);
  };
  const categoryJob = async (plan) => {
    const answer = await call(
      `/api/users/attribute-categories/plans/${plan.planId}/confirm`,
      {
        method: 'POST',
        headers: headers(),
        body: {
          digest: plan.digest,
          acknowledged: true,
          ...(plan.phrase === null ? {} : { typedPhrase: plan.phrase }),
        },
      },
    );
    assert.equal(answer.status, 201, answer.text);
    const receipt = JSON.parse(answer.text);
    assert.match(receipt.displayId, /^CAT-\d+$/);
    return receipt;
  };
  const settledCategoryJob = async (receipt, label) => {
    const deadline = Date.now() + 90_000;
    for (;;) {
      const listed = await call(
        `/api/jobs?jobId=${encodeURIComponent(receipt.displayId)}&limit=1`,
      );
      assert.equal(listed.status, 200, listed.text);
      const [job] = JSON.parse(listed.text).jobs;
      if (job?.status === 'completed') return job;
      if (job?.status === 'failed' || job?.status === 'needs-review')
        assert.fail(`${label} settled ${job.status}: ${JSON.stringify(job)}`);
      assert.ok(
        Date.now() < deadline,
        `${label} did not settle: ${JSON.stringify(job ?? null)}`,
      );
      await delay(500);
    }
  };
  const categoriesNow = async () =>
    JSON.parse((await call('/api/users/attribute-categories')).text).categories;
  const categoryOf = async (schemaName) =>
    (await categoriesNow()).find(
      (category) => category.schemaName === schemaName,
    );

  const schemaName = `ClubInfo${randomUUID().replace(/-/g, '').slice(0, 8)}`;
  const creation = await categoryPlan({
    kind: 'create-category',
    draft: {
      schemaName,
      displayName: 'Club info',
      fields: [categoryField('ClubName')],
    },
  });
  const createReceipt = await categoryJob(creation);
  const confirmBody = {
    digest: creation.digest,
    acknowledged: true,
  };
  const replayed = await call(
    `/api/users/attribute-categories/plans/${creation.planId}/confirm`,
    {
      method: 'POST',
      headers: headers(),
      body: confirmBody,
    },
  );
  assert.equal(replayed.status, 200, replayed.text);
  assert.equal(JSON.parse(replayed.text).jobId, createReceipt.jobId);
  const storedPlan = await call(
    `/api/users/attribute-categories/plans/${creation.planId}`,
  );
  assert.equal(storedPlan.status, 200, storedPlan.text);
  assert.equal(JSON.parse(storedPlan.text).schemaName, schemaName);
  const createJob = await settledCategoryJob(
    createReceipt,
    'The category create',
  );
  // J4: the title takes the action, and the scope line takes the category display name.
  assert.equal(createJob.action, 'create-category', JSON.stringify(createJob));
  assert.deepEqual(createJob.category, { scopeName: 'Club info' });
  const createDetail = JSON.parse(
    (await call(`/api/jobs/${createJob.displayId}`)).text,
  );
  assert.equal(createDetail.action, 'create-category');
  assert.deepEqual(createDetail.category, {
    scopeName: 'Club info',
    previousName: null,
    rows: [
      {
        change: 'added',
        displayName: 'ClubName',
        fieldType: 'STRING',
        range: null,
        holders: null,
        previousName: null,
        properties: [],
        outcome: 'succeeded',
      },
    ],
    total: 1,
    nextCursor: null,
  });
  const filtered = JSON.parse(
    (await call('/api/jobs?action=create-category&limit=50')).text,
  );
  assert.ok(
    filtered.jobs.some((job) => job.displayId === createJob.displayId),
    `The action filter lists ${createJob.displayId}: ${filtered.jobs
      .map((job) => job.displayId)
      .join(',')}`,
  );
  const created = await categoryOf(schemaName);
  assert.ok(created, `The category read lists ${schemaName}.`);
  assert.equal(created.displayName, 'Club info');
  categoryResults.push(
    `a category create settles ${createJob.status} and the read lists ${schemaName}: pass`,
  );

  const editPlan = await categoryPlan({
    kind: 'edit-category',
    schemaId: created.schemaId,
    baseEtag: created.etag,
    draft: {
      displayName: 'Club details',
      fields: created.fields.map((field) => ({
        fieldId: field.fieldId,
        fieldName: field.fieldName,
        displayName: field.fieldName,
        fieldType: field.fieldType,
        multiValued: field.multiValued,
        indexed: field.indexed,
        readAccessType: field.readAccessType,
        numericIndexingSpec: field.numericIndexingSpec,
      })),
    },
  });
  const editJob = await settledCategoryJob(
    await categoryJob(editPlan),
    'The category edit',
  );
  // J4: the edit reads the new label, the rename row, and the kept attribute of CA state 07.
  assert.equal(editJob.action, 'edit-category', JSON.stringify(editJob));
  assert.deepEqual(editJob.category, { scopeName: 'Club details' });
  const editDetail = JSON.parse(
    (await call(`/api/jobs/${editJob.displayId}`)).text,
  );
  assert.equal(editDetail.action, 'edit-category');
  assert.equal(editDetail.category.scopeName, 'Club details');
  assert.equal(editDetail.category.previousName, 'Club info');
  // The edit moves the category label alone, so the table holds the rename row.
  assert.deepEqual(editDetail.category.rows, [
    {
      change: 'rename',
      displayName: 'Club details',
      fieldType: null,
      range: null,
      holders: null,
      previousName: 'Club info',
      properties: [],
      outcome: 'succeeded',
    },
  ]);
  assert.equal(editDetail.category.total, 1);
  assert.equal(editDetail.category.nextCursor, null);
  const edited = await categoryOf(schemaName);
  assert.ok(edited, `The category read still lists ${schemaName}.`);
  assert.equal(edited.displayName, 'Club details');
  assert.notEqual(edited.etag, created.etag, 'The edit moves the cached etag.');
  categoryResults.push(
    `a category edit settles ${editJob.status} and the read shows Club details: pass`,
  );

  // R6: the settlement publishes the schema change and moves the user query generation.
  const schemaSubscriber = redis.duplicate();
  const schemaEvents = [];
  schemaSubscriber.on('error', () => undefined);
  await schemaSubscriber.connect();
  await schemaSubscriber.subscribe(
    `cc:entity-events:${mock.customerId}`,
    (message) => {
      try {
        schemaEvents.push(JSON.parse(message));
      } catch {
        /* The assertion below reports a malformed message. */
      }
    },
  );
  const generationKey = `cc:query-gen:user:${mock.customerId}`;
  const generationBefore = (await redis.get(generationKey)) ?? '0';
  const deletion = await categoryPlan({
    kind: 'delete-category',
    schemaId: edited.schemaId,
    baseEtag: edited.etag,
  });
  const deleteJob = await settledCategoryJob(
    await categoryJob(deletion),
    'The category delete',
  );
  // J4: a delete keeps the cached category label as its scope, and its rows carry the removed
  // attribute, its info type, and the holder count of the plan.
  assert.equal(deleteJob.action, 'delete-category', JSON.stringify(deleteJob));
  assert.deepEqual(deleteJob.category, { scopeName: 'Club details' });
  const deleteDetail = JSON.parse(
    (await call(`/api/jobs/${deleteJob.displayId}`)).text,
  );
  assert.equal(deleteDetail.category.scopeName, 'Club details');
  assert.equal(deleteDetail.category.previousName, null);
  assert.deepEqual(deleteDetail.category.rows, [
    {
      change: 'removed',
      displayName: 'ClubName',
      fieldType: 'STRING',
      range: null,
      holders: edited.fields[0].holders,
      previousName: null,
      properties: [],
      outcome: 'succeeded',
    },
  ]);
  assert.equal(deleteDetail.category.total, 1);
  assert.equal(deleteDetail.category.nextCursor, null);
  assert.equal(
    await categoryOf(schemaName),
    undefined,
    `The delete purges ${schemaName} from the cache.`,
  );
  categoryResults.push(
    `a category delete settles ${deleteJob.status} and purges the cached category: pass`,
  );
  {
    const deadline = Date.now() + 20_000;
    while (
      !schemaEvents.some((event) => event.type === 'schema-change') &&
      Date.now() < deadline
    )
      await delay(100);
    await schemaSubscriber.unsubscribe(`cc:entity-events:${mock.customerId}`);
    await schemaSubscriber.quit();
    assert.ok(
      schemaEvents.some((event) => event.type === 'schema-change'),
      `The delete publishes one schema change: ${JSON.stringify(schemaEvents)}`,
    );
    assert.notEqual(
      (await redis.get(generationKey)) ?? '0',
      generationBefore,
      'The delete moves the user query generation.',
    );
    categoryResults.push(
      'a category delete publishes the schema change and moves the user query generation: pass',
    );
  }

  // K24: one value reaches Google from each entry point of the K23 routes: an edit list of one
  // user, an edit list of several users, and a selection. Each confirm starts a value job, the
  // worker writes the value, and the settlement reaches the user read and the job counters.
  const valueResults = [];
  const valueField = 'GradeLevel';
  const valueCategory = 'StudentInfo';
  const attribute = `attr:${valueCategory}.${valueField}`;
  const customOf = async (userId) => {
    const answer = await call(`/api/users/${encodeURIComponent(userId)}`);
    assert.equal(answer.status, 200, answer.text);
    return JSON.parse(answer.text).user.customSchemas?.[valueCategory]?.[
      valueField
    ];
  };
  const valuePreview = async (body) => {
    const answer = await call('/api/users/attribute-previews', {
      method: 'POST',
      headers: headers(),
      body,
    });
    assert.equal(answer.status, 201, answer.text);
    return JSON.parse(answer.text);
  };
  const valueConfirm = async (preview) => {
    const answer = await call(
      `/api/users/attribute-previews/${preview.previewId}/confirm`,
      {
        method: 'POST',
        headers: headers(),
        body: { manifestDigest: preview.manifestDigest, acknowledged: true },
      },
    );
    assert.equal(answer.status, 201, answer.text);
    const receipt = JSON.parse(answer.text);
    assert.match(receipt.displayId, /^UAT-\d+$/, answer.text);
    return receipt;
  };
  const settledValueJob = async (receipt, label, expected) => {
    const deadline = Date.now() + 120_000;
    for (;;) {
      const listed = await call(
        `/api/jobs?jobId=${encodeURIComponent(receipt.displayId)}&limit=1`,
      );
      assert.equal(listed.status, 200, listed.text);
      const [job] = JSON.parse(listed.text).jobs;
      if (job?.status === 'completed') {
        assert.equal(job.progress.succeeded, expected, JSON.stringify(job));
        assert.equal(job.progress.failed, 0, JSON.stringify(job));
        assert.equal(job.progress.unknown, 0, JSON.stringify(job));
        return job;
      }
      if (job?.status === 'failed' || job?.status === 'needs-review')
        assert.fail(`${label} settled ${job.status}: ${JSON.stringify(job)}`);
      assert.ok(
        Date.now() < deadline,
        `${label} did not settle: ${JSON.stringify(job ?? null)}`,
      );
      await delay(500);
    }
  };
  const valueUsers = selectedIds.slice(0, 2);
  assert.ok(
    valueUsers.length === 2,
    'The selection holds two users for the value checks.',
  );

  // 1. An edit list of one user.
  const oneUser = valueUsers[0];
  const oneBaseline = (await customOf(oneUser)) ?? null;
  const oneValue = 9;
  const onePreview = await valuePreview({
    edits: [
      {
        userId: oneUser,
        attribute,
        mode: 'set',
        values: [oneValue],
        baselineValue: oneBaseline,
      },
    ],
  });
  assert.equal(onePreview.eligible, 1, JSON.stringify(onePreview));
  const oneReceipt = await valueConfirm(onePreview);
  const oneJob = await settledValueJob(oneReceipt, 'The one-user value job', 1);
  assert.equal(await customOf(oneUser), oneValue);
  // The new path answers the replay receipt from the derived job ID (Ruling 7).
  const oneReplay = await call(
    `/api/users/attribute-previews/${onePreview.previewId}/confirm`,
    {
      method: 'POST',
      headers: headers(),
      body: { manifestDigest: onePreview.manifestDigest, acknowledged: true },
    },
  );
  assert.equal(oneReplay.status, 200, oneReplay.text);
  assert.deepEqual(JSON.parse(oneReplay.text), oneReceipt);
  // J4: the value job reads set-attributes and counts the eligible users in its scope.
  assert.equal(oneJob.action, 'set-attributes', JSON.stringify(oneJob));
  assert.deepEqual(oneJob.scope, { kind: 'devices', deviceCount: 1 });
  const oneRows = JSON.parse(
    (await call(`/api/jobs/${oneJob.displayId}/attribute-rows`)).text,
  );
  const oneUserRead = JSON.parse(
    (await call(`/api/users/${encodeURIComponent(oneUser)}`)).text,
  ).user;
  const valueDisplayName = JSON.parse(
    (await call('/api/users/attribute-categories')).text,
  )
    .categories.find((category) => category.schemaName === valueCategory)
    ?.fields.find((field) => field.fieldName === valueField)?.displayName;
  assert.ok(valueDisplayName, `The cache names ${valueField}.`);
  assert.deepEqual(oneRows.totals, { all: 1, failed: 0 });
  assert.equal(oneRows.nextCursor, null);
  assert.deepEqual(oneRows.rows, [
    {
      operation: 1,
      userId: oneUser,
      userName: oneUserRead.fullName ?? null,
      primaryEmail: oneUserRead.primaryEmail,
      attribute,
      displayName: valueDisplayName,
      currentValue: oneBaseline,
      newValue: oneValue,
      outcome: 'succeeded',
      failureText: null,
    },
  ]);
  valueResults.push(
    'an edit list of one user settles completed, the user read holds the value, and a replay answers the same receipt: pass',
  );

  // 2. An edit list of several users.
  const multiValue = 10;
  const multiBaselines = [];
  for (const userId of valueUsers) multiBaselines.push(await customOf(userId));
  const multiPreview = await valuePreview({
    edits: valueUsers.map((userId, index) => ({
      userId,
      attribute,
      mode: 'set',
      values: [multiValue],
      baselineValue: multiBaselines[index] ?? null,
    })),
  });
  assert.equal(multiPreview.eligible, 2, JSON.stringify(multiPreview));
  const multiJob = await settledValueJob(
    await valueConfirm(multiPreview),
    'The multi-user value job',
    2,
  );
  for (const userId of valueUsers)
    assert.equal(await customOf(userId), multiValue);
  assert.equal(multiJob.progress.succeeded, valueUsers.length);
  // J4: the All view lists both users, and the Failed view lists none of them.
  const multiRows = JSON.parse(
    (await call(`/api/jobs/${multiJob.displayId}/attribute-rows?limit=100`))
      .text,
  );
  assert.deepEqual(multiRows.totals, { all: 2, failed: 0 });
  assert.deepEqual(
    multiRows.rows.map((row) => [row.operation, row.userId, row.outcome]),
    valueUsers.map((userId, index) => [index + 1, userId, 'succeeded']),
  );
  assert.deepEqual(
    multiRows.rows.map((row) => row.newValue),
    [multiValue, multiValue],
  );
  const multiFailed = JSON.parse(
    (await call(`/api/jobs/${multiJob.displayId}/attribute-rows?view=failed`))
      .text,
  );
  assert.deepEqual(multiFailed.totals, { all: 2, failed: 0 });
  assert.deepEqual(multiFailed.rows, []);
  valueResults.push(
    'an edit list of two users settles completed and both reads hold the value: pass',
  );

  // 3. A selection preview of the same users.
  const selectionTab = randomUUID();
  const selectionKey = { gridId: 'users', tabId: selectionTab };
  const selectionCreated = await call('/api/users/selection', {
    method: 'POST',
    headers: headers(),
    body: selectionKey,
  });
  assert.equal(selectionCreated.status, 200, selectionCreated.text);
  const selectionSet = await call('/api/users/selection/ops', {
    method: 'POST',
    headers: headers(),
    body: { ...selectionKey, ops: [{ op: 'select', ids: valueUsers }] },
  });
  assert.equal(selectionSet.status, 200, selectionSet.text);
  const selectionValue = 11;
  const selectionPreview = await valuePreview({
    ...selectionKey,
    changes: [
      {
        schemaName: valueCategory,
        fieldName: valueField,
        mode: 'set',
        values: [selectionValue],
      },
    ],
  });
  assert.equal(selectionPreview.eligible, 2, JSON.stringify(selectionPreview));
  const selectionJob = await settledValueJob(
    await valueConfirm(selectionPreview),
    'The selection value job',
    2,
  );
  for (const userId of valueUsers)
    assert.equal(await customOf(userId), selectionValue);
  assert.equal(selectionJob.progress.succeeded, valueUsers.length);
  valueResults.push(
    'a selection of two users settles completed and both reads hold the value: pass',
  );

  // B6: the write scope, its check, and the write-access projection.
  // Every Google call in this block goes to the mock. The scope removal, the
  // delegation grant, and the list fault use the mock control API.
  const control = async (path, { method = 'GET', body } = {}) => {
    const response = await fetch(`${mock.controlUrl}${path}`, {
      method,
      ...(body === undefined
        ? {}
        : {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }),
    });
    assert.ok(
      [200, 201, 204].includes(response.status),
      `The mock control API answered ${response.status} for ${path}.`,
    );
    return response.status === 204 ? null : response.json();
  };
  const clearFaults = () =>
    control(`/domains/${mock.customerId}/faults`, { method: 'DELETE' });
  const addFault = (rule) =>
    control(`/domains/${mock.customerId}/faults`, {
      method: 'POST',
      body: rule,
    });
  const writeAccess = async () => {
    const response = await call('/api/devices/updates/access');
    assert.equal(response.status, 200, response.text);
    return JSON.parse(response.text);
  };
  // The check holds a 30-second interval per customer and generation. Each
  // unrelated assertion clears that key so the next check runs. The application
  // Redis user cannot list keys, so build the small known key set instead.
  const clearBusy = async () => {
    const keys = [];
    for (let generation = 1; generation <= 8; generation += 1)
      keys.push(`cc:device-write-access-busy:${customer}:${generation}`);
    await redis.del(keys);
  };
  const postCheck = () =>
    call('/api/devices/updates/access/check', {
      method: 'POST',
      headers: headers(),
      body: {},
    });
  const checkWriteAccess = async () => {
    await clearBusy();
    const response = await postCheck();
    assert.ok([200, 201].includes(response.status), response.text);
    return JSON.parse(response.text);
  };
  assert.equal(
    GOOGLE_SETUP_SCOPES.includes(writeScope),
    true,
    'The setup scopes include the write scope.',
  );
  assert.equal(
    MOCK_SCOPES.includes(writeScope),
    true,
    'The mock grants the write scope to the delegation client.',
  );

  await clearFaults();
  assert.deepEqual(
    await writeAccess(),
    { state: 'unchecked', scope: null, failure: null, checkedAt: null },
    'write access starts unchecked without a check',
  );
  const granted = await checkWriteAccess();
  assert.equal(
    granted.state,
    'granted',
    `the write scope check grants access: ${JSON.stringify(granted)}`,
  );
  assert.equal(granted.scope, writeScope, 'the check names the write scope');
  assert.equal(granted.failure, null, 'a granted check carries no failure');
  assert.ok(
    Number.isFinite(Date.parse(granted.checkedAt)),
    'a granted check records its time',
  );
  // C7: the check holds one interval per customer and generation.
  const repeat = await postCheck();
  assert.equal(
    repeat.status,
    429,
    `a second check inside the interval answers 429: ${repeat.text}`,
  );
  assert.equal(
    JSON.parse(repeat.text).reason,
    'busy',
    'a busy check answers the busy route reason',
  );
  assert.deepEqual(
    await writeAccess(),
    granted,
    'GET answers the cached check',
  );

  // The mock keeps a remaining count for each fault. A patch fault that still
  // waits after the check proves that the check sent no write.
  const patchFault = await addFault({
    kind: 'status',
    method: 'directory.chromeosdevices.patch',
    status: 500,
    reason: 'backendError',
    count: 1,
  });
  assert.equal(
    (await checkWriteAccess()).state,
    'granted',
    'the check grants access while a patch fault waits',
  );
  const waiting = (await control(`/domains/${mock.customerId}/faults`)).find(
    (fault) => fault.id === patchFault.id,
  );
  assert.equal(
    waiting.remaining,
    1,
    'the check sends no write, so the patch fault never runs',
  );
  await clearFaults();

  // Removing the write scope denies the check and the cached projection.
  await addFault({
    kind: 'remove-scope',
    clientId: mock.key.client_id,
    scope: writeScope,
  });
  const denied = await checkWriteAccess();
  assert.equal(
    denied.state,
    'denied',
    `removing the write scope denies access: ${JSON.stringify(denied)}`,
  );
  assert.equal(
    denied.failure,
    'delegation-not-authorized',
    'a removed write scope reports delegation-not-authorized',
  );
  const deniedRead = await writeAccess();
  assert.equal(
    deniedRead.state,
    'denied',
    'GET answers the denied state after the scope removal',
  );
  assert.equal(
    deniedRead.failure,
    'delegation-not-authorized',
    'GET answers the denied failure after the scope removal',
  );
  assert.equal(
    deviceWriteAccessMessage(deniedRead),
    DEVICE_WRITE_ACCESS_DENIED_MESSAGE,
    'GET carries the exact scope-named denied message',
  );

  // A delegation grant through the mock control restores granted.
  await clearFaults();
  await control(
    `/domains/${mock.customerId}/delegation/${mock.key.client_id}`,
    {
      method: 'PUT',
      body: { scopes: MOCK_SCOPES },
    },
  );
  assert.equal(
    (await checkWriteAccess()).state,
    'granted',
    'a delegation grant through the mock control restores granted',
  );

  // A revoked delegation denies the check.
  await addFault({
    kind: 'revoke-delegation',
    clientId: mock.key.client_id,
  });
  const revoked = await checkWriteAccess();
  assert.equal(
    revoked.state,
    'denied',
    `a revoked delegation denies access: ${JSON.stringify(revoked)}`,
  );
  assert.equal(
    revoked.failure,
    'delegation-not-authorized',
    'a revoked delegation reports delegation-not-authorized',
  );
  await clearFaults();
  assert.equal(
    (await checkWriteAccess()).state,
    'granted',
    'clearing the revocation grants access again',
  );

  // A 403 on the list is unavailable, never denied.
  await addFault({
    kind: 'status',
    method: 'directory.chromeosdevices.list',
    status: 403,
    reason: 'forbidden',
    count: 1,
  });
  const forbidden = await checkWriteAccess();
  assert.equal(
    forbidden.state,
    'unavailable',
    `a 403 on the list reads unavailable: ${JSON.stringify(forbidden)}`,
  );
  assert.equal(
    forbidden.failure,
    'permission-denied',
    'a 403 on the list reports permission-denied',
  );
  await clearFaults();
  assert.equal(
    (await checkWriteAccess()).state,
    'granted',
    'the check recovers after the list fault clears',
  );

  // C4: the real scoped client records one write-scope token, one
  // introspection, and one Directory GET with maxResults=1 against the mock.
  const providerTrace = await qualifyWriteAccessProvider(mock);
  assert.equal(
    providerTrace.result.state,
    'granted',
    'the provider probe grants the write scope',
  );

  // U2: the organization unit tree of the connected customer (design section 6).
  {
    const orgUnitScope =
      'https://www.googleapis.com/auth/admin.directory.orgunit.readonly';
    const refreshTree = async () => {
      const refreshed = await call('/api/access/org-units/refresh', {
        method: 'POST',
        headers: headers(),
        body: {},
      });
      assert.equal(refreshed.status, 200, refreshed.text);
      return JSON.parse(refreshed.text);
    };
    const tree = async () => {
      const response = await call('/api/devices/updates/org-units');
      assert.equal(response.status, 200, response.text);
      return JSON.parse(response.text);
    };
    const firstRefresh = await refreshTree();
    assert.equal(firstRefresh.state, 'granted', JSON.stringify(firstRefresh));
    const grantedTree = await tree();
    assert.equal(grantedTree.state, 'granted', JSON.stringify(grantedTree));
    assert.equal(grantedTree.scope, orgUnitScope);
    assert.equal(grantedTree.failure, null);
    assert.match(grantedTree.observedAt, /^\d{4}-\d{2}-\d{2}T/);
    const seeded = (await control('/domains')).find(
      (record) => record.customerId === mock.customerId,
    );
    assert.ok(seeded, 'The mock lists the connected domain.');
    assert.equal(
      grantedTree.orgUnits.length,
      seeded.counts.orgUnits,
      'The route answers the whole seeded tree.',
    );
    const root = grantedTree.orgUnits.find((unit) => unit.orgUnitPath === '/');
    assert.ok(root, 'The tree holds the root unit.');
    assert.equal(root.parentOrgUnitId, null, 'The root names no parent.');
    const ids = new Set(grantedTree.orgUnits.map((unit) => unit.orgUnitId));
    assert.equal(
      ids.size,
      grantedTree.orgUnits.length,
      'Every unit of the tree holds its own id.',
    );
    for (const unit of grantedTree.orgUnits) {
      assert.match(unit.orgUnitPath, /^\//, unit.orgUnitPath);
      assert.ok(unit.name.length > 0, 'A unit names its name.');
      assert.equal(
        unit.writable,
        true,
        `${unit.orgUnitPath} is writable for the administrator.`,
      );
      if (unit !== root)
        assert.ok(
          ids.has(unit.parentOrgUnitId),
          `${unit.orgUnitPath} names a unit of the tree as its parent.`,
        );
    }
    assert.equal(
      JSON.stringify(grantedTree).includes('envelope'),
      false,
      'The answer carries no credential envelope.',
    );

    // Removing the OU scope denies the refresh answer.
    await addFault({
      kind: 'remove-scope',
      clientId: mock.key.client_id,
      scope: orgUnitScope,
    });
    const deniedRefresh = await refreshTree();
    assert.equal(deniedRefresh.state, 'denied', JSON.stringify(deniedRefresh));
    assert.equal(
      deniedRefresh.hierarchy.failure,
      'delegation-not-authorized',
      'The denied refresh carries delegation-not-authorized.',
    );
    assert.equal(deniedRefresh.units.length, grantedTree.orgUnits.length);
    // Ruling 8: a stored tree still answers granted; the denied state is on the refresh answer.
    const cachedTree = await tree();
    assert.equal(cachedTree.state, 'granted', JSON.stringify(cachedTree));
    assert.equal(cachedTree.failure, null);
    assert.equal(cachedTree.orgUnits.length, grantedTree.orgUnits.length);
    assert.equal(deviceOrgUnitTreeMessage(cachedTree), null);
    await clearFaults();
    const restoredRefresh = await refreshTree();
    assert.equal(
      restoredRefresh.state,
      'granted',
      'Clearing the scope fault grants the tree again.',
    );
    assert.equal(restoredRefresh.hierarchy.failure, null);
    const restoredTree = await tree();
    assert.equal(
      restoredTree.state,
      'granted',
      'Clearing the scope fault grants the tree again.',
    );
    assert.equal(restoredTree.orgUnits.length, grantedTree.orgUnits.length);
  }

  // Refresh Selected re-reads the selected devices through the get-by-IDs pipeline.
  const refreshResults = [];
  {
    const chosen = page.rows.slice(0, 3).map((row) => row.deviceId);
    assert.equal(chosen.length, 3, 'The grid holds three devices to refresh.');
    const tabId = randomUUID();
    const key = { gridId: 'devices', tabId };
    const changed = await call('/api/devices/selection/ops', {
      method: 'POST',
      headers: headers(),
      body: { ...key, ops: [{ op: 'select', ids: chosen }] },
    });
    assert.equal(changed.status, 200, changed.text);
    assert.equal(
      JSON.parse(changed.text).selection.selectedCount,
      3,
      'The stored selection holds three devices.',
    );
    const subscriber = redis.duplicate();
    const events = [];
    subscriber.on('error', () => undefined);
    await subscriber.connect();
    await subscriber.subscribe(
      `cc:entity-events:${mock.customerId}`,
      (message) => {
        try {
          events.push(JSON.parse(message));
        } catch {
          /* The assertion below reports a malformed message. */
        }
      },
    );
    try {
      const refreshed = await call('/api/devices/selection/refresh', {
        method: 'POST',
        headers: headers(),
        body: key,
      });
      assert.equal(refreshed.status, 201, refreshed.text);
      const answer = JSON.parse(refreshed.text).refresh;
      assert.equal(answer.selected, 3);
      assert.ok(answer.jobId, 'Refresh Selected starts one job.');
      const deadline = Date.now() + 60_000;
      let batch;
      for (;;) {
        batch = events.find(
          (event) =>
            event.type === 'entity-batch' && event.jobId === answer.jobId,
        );
        if (batch) break;
        assert.ok(
          Date.now() < deadline,
          `Refresh Selected published no entity-batch for three devices: ${JSON.stringify(events)}`,
        );
        await delay(500);
      }
      assert.deepEqual([...batch.ids].sort(), [...chosen].sort());
      let job;
      const jobDeadline = Date.now() + 60_000;
      for (;;) {
        const listed = await call(
          '/api/jobs?action=refresh-inventory&limit=100',
        );
        assert.equal(listed.status, 200, listed.text);
        job = JSON.parse(listed.text).jobs.find(
          (entry) => entry.jobId === answer.jobId,
        );
        if (job?.status === 'completed') break;
        assert.ok(
          Date.now() < jobDeadline,
          `The Refresh Selected job did not complete: ${JSON.stringify(job)}`,
        );
        await delay(500);
      }
      assert.match(job.displayId, /^REF-\d{3,}$/);
      assert.deepEqual(job.scope, { kind: 'devices', deviceCount: 3 });
      refreshResults.push(
        'Refresh Selected publishes an entity-batch for three devices and the Jobs list shows a completed REF job with three devices: pass',
      );
    } finally {
      await subscriber.unsubscribe(`cc:entity-events:${mock.customerId}`);
      await subscriber.quit();
    }
  }

  // Refresh Domain reads the domain details again, then runs the full device sync.
  {
    const before = JSON.parse(
      (await call('/api/google-connection')).text,
    ).connection;
    assert.ok(
      before?.observedAt,
      'The connection records an observation time before Refresh Domain.',
    );
    const refreshed = await call('/api/devices/domain/refresh', {
      method: 'POST',
      headers: headers(),
      body: {},
    });
    assert.equal(refreshed.status, 201, refreshed.text);
    const answer = JSON.parse(refreshed.text).refresh;
    assert.deepEqual(answer.domain, { status: 'refreshed', reason: null });
    assert.equal(answer.sync.status, 'running');
    const after = JSON.parse(
      (await call('/api/google-connection')).text,
    ).connection;
    assert.ok(
      Date.parse(after.observedAt) > Date.parse(before.observedAt),
      'Refresh Domain records a newer observation time.',
    );
    const deadline = Date.now() + syncTimeoutMs();
    let domainState;
    for (;;) {
      const response = await call('/api/devices/sync');
      assert.equal(response.status, 200, response.text);
      domainState = JSON.parse(response.text).sync;
      if (domainState.status !== 'running') break;
      assert.ok(
        Date.now() < deadline,
        `The Refresh Domain sync did not settle within ${syncTimeoutMs() / 1000} seconds.`,
      );
      await delay(2000);
    }
    assert.equal(domainState.status, 'ready', JSON.stringify(domainState));
    refreshResults.push(
      'Refresh Domain answers refreshed, records a newer observation time, and the full sync ends ready: pass',
    );
  }

  const accountResults = await qualifyUserAccountsOnMock({
    mock,
    migrator,
    customer,
    call,
    headers,
    session,
    control,
    groupRoleUserIds,
  });
  // The password resets run inside the password search. It gives each case its own password.
  const resetResults = await qualifyPasswordSearchOnMock({
    mock,
    migrator,
    customer,
    call,
    headers,
    session,
    control,
    restartApi,
    groupRoleUserIds,
    redis,
    runDirectory,
    containers,
    apiLog,
    readRedis,
  });
  const exportResults = await qualifyUserExportOnMock({
    migrator,
    customer,
    call,
    headers,
    session,
    groupRoleUserIds,
  });
  const importResults = await qualifyUserImportOnMock({
    mock,
    migrator,
    customer,
    call,
    headers,
    session,
    control,
    containers,
    apiLog,
    groupRoleUserIds,
  });
  process.stdout.write(`Session renewals before expiry: ${earlyRenewals()}\n`);

  const quota = await mock.quota();
  const record = {
    tier: mock.tier,
    delays: mock.delays,
    devices: state.deviceCount,
    syncSeconds,
    battery: compared,
    quota,
  };
  await mkdir('dist/client-review', { recursive: true });
  await writeFile(
    'dist/client-review/admin-sdk-mock-run.json',
    `${JSON.stringify(record, null, 2)}\n`,
    { mode: 0o600 },
  );
  process.stdout.write(
    `Admin SDK mock run: tier ${mock.tier}, ${state.deviceCount} devices, sync ${syncSeconds.toFixed(1)} s\n`,
  );
  process.stdout.write(
    `Mock battery for ${compared.deviceId}: ${compared.health} at ${compared.capacityPercent} percent of design capacity\n`,
  );
  process.stdout.write(
    `Mock quota buckets after the sync: ${JSON.stringify(quota.buckets.map(({ api, projectId, subject, snapshot }) => ({ api, projectId, subject, count: snapshot.count, limit: snapshot.limit })))}\n`,
  );
  const applicationResults = [
    `the published count equals the mock count and a device battery class matches the mock telemetry: pass`,
    `Refresh Users publishes ${usersState.userCount} users: pass`,
    `the Fleet Status user total equals userCount, and every link's grid count equals its count: pass`,
    `Grade level filters ${gradePage.matching} users with the C1 attribute ID: pass`,
    `Refresh Selected starts one job, claims every user, and refreshes ${refreshed.selected} users: pass`,
    'a fully claimed Refresh Selected answers 200 and starts no job: pass',
    'the category read lists StudentInfo with GradeLevel: pass',
    ...categoryResults,
    ...valueResults,
    'Refresh all lists a device whose Asset tag holds 1,024 characters: pass',
    'the write scope check lists one device for the mock administrator and sends no write: pass',
    'the provider probe mints one write-scope token and sends one GET with maxResults=1 to the mock: pass',
    'removing the write scope denies access, and a delegation grant through the mock control restores granted: pass',
    'a revoked delegation denies access, and a 403 on the list reads unavailable with permission-denied: pass',
    ...refreshResults,
    ...accountResults,
    ...resetResults,
    ...exportResults,
    ...importResults,
  ];
  if (part === 'application') return [...setupResults, ...applicationResults];
  const writeResults = await runMockDeviceWrites(options, setup);
  if (process.env.CC_Q1_ATTACKS === '1')
    writeResults.push(await runMockAttacks(options, null));
  return [...setupResults, ...applicationResults, ...writeResults];
}

async function runMockDeviceWrites(options, setup) {
  const { migrator, mock, kestra, customer, redis, request, ca, publicOrigin } =
    options;
  const { call, headers, session } = setup;
  const writeResults = await qualifyDeviceWritesOnMock({
    migrator,
    mock,
    kestra,
    customer,
    call,
    headers,
    redis,
    writeScope,
    session,
  });
  // OU access S2-B5 scenario case 6: the scoped writer runs both save outcomes on the mock.
  writeResults.push(
    ...(await qualifyDeviceWriteScopeOnMock({
      migrator,
      mock,
      request,
      ca,
      publicOrigin,
      customer,
      writeScope,
    })),
  );
  return writeResults;
}

async function runMockAttacks(options, part) {
  const {
    docker,
    mock,
    kestra,
    migrator,
    artifactsRoot,
    redis,
    request,
    ca,
    publicOrigin,
    customer,
    restartApi,
    restartWorker,
    redisName,
    connectRedis,
    restartRedis,
    baseCommit,
  } = options;
  const { runDeviceWriteAttacks } = await import('./device-write-attacks.mjs');
  const summary = await runDeviceWriteAttacks({
    docker,
    mock,
    kestra,
    migrator,
    artifactsRoot,
    redis,
    request,
    ca,
    publicOrigin,
    customer,
    restartApi,
    restartWorker,
    redisName,
    kestraName: kestra.kestraName,
    workerName: kestra.workerName,
    connectRedis,
    restartRedis,
    baseCommit,
    part,
  });
  const failed = summary.results.filter((result) => result.status === 'fail');
  const unverified = summary.results.filter(
    (result) => result.status === 'unverified',
  );
  const observed = summary.results.filter(
    (result) => result.status === 'observed',
  );
  const line = `Q1b attacks: ${summary.results.length} ran, ${failed.length} with a failed check${
    failed.length === 0
      ? ''
      : ` (${failed.map((result) => result.id).join(', ')})`
  }, ${unverified.length} with no check${
    unverified.length === 0
      ? ''
      : ` (${unverified.map((result) => result.id).join(', ')})`
  }, ${observed.length} observations only${
    observed.length === 0
      ? ''
      : ` (${observed.map((result) => result.id).join(', ')})`
  }: ${failed.length === 0 ? 'pass' : 'fail'}`;
  if (failed.length > 0) {
    const detail = failed
      .map((result) => {
        const labels = result.checks
          .filter((check) => !check.pass)
          .map((check) => check.label);
        return `${result.id}: ${labels.join('; ')}`;
      })
      .join(' | ');
    const ids = failed.map((result) => result.id).join(', ');
    throw new Error(
      `Q1b attacks reported failed checks (${ids}): ${detail}. The complete record is dist/q1b/attacks.json.`,
    );
  }
  return line;
}
