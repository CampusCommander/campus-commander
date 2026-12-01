/**
 * One full device sync against admin-sdk-mock (FSQA). The domain answers every list call with
 * quota and a Retry-After hint, so the run stops at the Quota wait limit of the Job settings.
 * The reader clock and sleep are injected, so no real minute-long wait runs here.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { startMock } from '@campuscommander/admin-sdk-mock';
import {
  GoogleConnectionError,
  GoogleDeviceReader,
  validateServiceAccount,
} from '@campus/google-connection';
import { GOOGLE_CAPABILITIES } from '@campus/application-contracts';
import { DeviceSync } from './device-sync.ts';

const scopes = ['device-inventory', 'device-telemetry'].map(
  (id) => GOOGLE_CAPABILITIES.find((capability) => capability.id === id).scope,
);
const timeout = 60_000;
/** The saved settings of the run: `Quota wait limit` and `Longest single wait`. */
const settings = {
  quotaTimeLimitSeconds: 120,
  quotaMaxWaitSeconds: 30,
};

let mock;
let domain;
let credential;

/** The cache stand-in of the mock test. The mock is the subject, so no call is recorded. */
const cache = {
  publish: async () => undefined,
  increment: async () => undefined,
  remove: async () => undefined,
  removeMembers: async () => undefined,
  extendMembers: async () => undefined,
  setRecords: async () => undefined,
  close: async () => undefined,
};

/** A database that answers the full sync path and keeps every call. */
function database() {
  const calls = [];
  return {
    calls,
    async query(sql, values) {
      const name = /cc\.(\w+)/.exec(sql)[1];
      calls.push({ name, values });
      if (name === 'claim_device_sync')
        return {
          rows: [
            {
              result: {
                generation: 1,
                credentialId: randomUUID(),
                envelope: { sealed: true },
              },
            },
          ],
        };
      if (name === 'job_settings')
        return {
          rows: [
            {
              result: {
                batchConcurrency: 4,
                jobBatchSize: 500,
                googleBatchLimit: 250,
                ...settings,
              },
            },
          ],
        };
      if (name === 'job_cancel_requested') return { rows: [{ result: false }] };
      if (name === 'finish_device_sync')
        return {
          rows: [
            {
              result: {
                customerId: values[0],
                generation: 1,
                status: 'ready',
                observedAt: new Date().toISOString(),
                deviceCount: 0,
                failure: values[3],
                telemetryFailure: values[4],
                startedAt: new Date().toISOString(),
                checkedAt: new Date().toISOString(),
                stale: false,
              },
            },
          ],
        };
      return { rows: [{ result: null }] };
    },
  };
}

/** The injected clock, sleep, and jitter of the reader. */
function readerClock() {
  const waits = [];
  let time = Date.parse('2026-12-01T12:00:00.000Z');
  return {
    waits,
    now: () => time,
    random: () => 0,
    sleep: async (milliseconds) => {
      waits.push(milliseconds);
      time += milliseconds;
    },
    elapsed: () => time - Date.parse('2026-12-01T12:00:00.000Z'),
  };
}

/** The domain answers one list call a minute, with a Retry-After hint. */
async function quotaOnly() {
  await mock.control('PUT', `/domains/${domain.customerId}/settings`, {
    quota: { perMinute: 1, ceiling: 1, heavyRatio: 1, retryAfter: true },
    chromeQuota: { perMinute: 1, ceiling: 1, heavyRatio: 1, retryAfter: true },
  });
}

/**
 * Wait for a fresh epoch minute when this one is nearly over, so the one quota slot of the
 * minute covers the whole run. The mock quota window is one real minute.
 */
async function freshQuotaMinute() {
  const remaining = 60_000 - (Date.now() % 60_000);
  if (remaining < 10_000)
    await new Promise((resolve) => setTimeout(resolve, remaining + 100));
}

/** Use the only quota slot of the minute, so the refresh starts on a quota answer. */
async function consumeQuota() {
  try {
    for await (const page of new GoogleDeviceReader({
      sleep: async () => undefined,
      backoff: () => 0,
    }).devicePages(
      credential,
      domain.customerId,
      AbortSignal.timeout(timeout),
    )) {
      void page;
      break;
    }
  } catch (error) {
    if (!(error instanceof GoogleConnectionError) || error.code !== 'quota')
      throw error;
  }
}

before(async () => {
  mock = await startMock();
  // The proxy and its CA route every Google client of this process to the mock.
  mock.useInProcess();
  domain = await mock.createDomain({
    tier: 'small',
    seed: 'fsqa-device-quota',
  });
  const key = mock.credential(domain.customerId, scopes);
  credential = {
    serviceAccount: validateServiceAccount(key, key.client_id),
    subject: domain.adminEmail,
  };
});

after(async () => {
  await mock?.close();
});

test('a persistent quota answer ends the device sync at the wait limit', async () => {
  await quotaOnly();
  await freshQuotaMinute();
  await consumeQuota();
  const db = database();
  const clock = readerClock();
  const state = await new DeviceSync(
    db,
    { open: () => credential },
    new GoogleDeviceReader({
      sleep: clock.sleep,
      now: clock.now,
      random: clock.random,
    }),
    cache,
  ).run(
    {
      customerId: domain.customerId,
      syncId: randomUUID(),
      correlationId: randomUUID(),
    },
    AbortSignal.timeout(timeout),
  );
  assert.equal(state.failure, 'quota', 'The run records the quota failure.');
  assert.equal(
    state.telemetryFailure,
    null,
    'The device pages failed before the battery pages ran.',
  );
  const finish = db.calls.find((call) => call.name === 'finish_device_sync');
  assert.equal(finish.values[3], 'quota', 'The finish call holds quota.');
  assert.equal(finish.values[4], null);
  assert.equal(
    db.calls.filter((call) => call.name === 'job_settings').length,
    1,
    'The run reads the settings once.',
  );
  assert.equal(
    db.calls.filter((call) => call.name === 'stage_devices').length,
    0,
    'The first list call was denied, so the run staged no page.',
  );
  assert.ok(
    clock.waits.length > 0,
    'The reader honored the Retry-After hints.',
  );
  assert.ok(
    clock.waits.every((wait) => wait >= 5_000),
    `Every wait ${clock.waits.join(', ')} comes from the hint, not the backoff.`,
  );
  assert.ok(
    clock.elapsed() <= settings.quotaTimeLimitSeconds * 1_000,
    `The stall ${clock.elapsed()} ms fits the 120-second limit.`,
  );
});
