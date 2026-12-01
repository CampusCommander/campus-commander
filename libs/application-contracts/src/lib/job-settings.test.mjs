import assert from 'node:assert/strict';
import test from 'node:test';
import {
  effectiveJobSettingsSchema,
  jobSettingsReceiptSchema,
  jobSettingsSchema,
  jobSettingsStateSchema,
  jobSettingsWriteSchema,
} from './job-settings.ts';

const settings = {
  batchConcurrency: 8,
  jobBatchSize: 500,
  googleBatchLimit: 250,
  quotaTimeLimitSeconds: 900,
  quotaMaxWaitSeconds: 60,
};
const identifier = '11111111-1111-4111-8111-111111111111';
const customerId = 'C0123456';
const savedAt = '2026-11-30T15:42:15.123456+00:00';

test('the five job settings take their bounds, and a null batchConcurrency means the installer value', () => {
  assert.equal(jobSettingsSchema.safeParse(settings).success, true);
  assert.equal(
    jobSettingsSchema.safeParse({ ...settings, batchConcurrency: null })
      .success,
    true,
  );
  for (const [key, below, above] of [
    ['batchConcurrency', 0, 65],
    ['jobBatchSize', 0, 1001],
    ['googleBatchLimit', 0, 251],
    ['quotaTimeLimitSeconds', 59, 3601],
    ['quotaMaxWaitSeconds', 0, 301],
  ]) {
    for (const value of [below, above, 1.5])
      assert.equal(
        jobSettingsSchema.safeParse({ ...settings, [key]: value }).success,
        false,
        `${key}=${value} is outside the bound.`,
      );
  }
  for (const value of [
    {},
    { ...settings, extra: 1 },
    { ...settings, jobBatchSize: '500' },
    { ...settings, googleBatchLimit: null },
  ])
    assert.equal(jobSettingsSchema.safeParse(value).success, false);
  // The effective settings carry the installer value in place of a null.
  assert.equal(effectiveJobSettingsSchema.safeParse(settings).success, true);
  assert.equal(
    effectiveJobSettingsSchema.safeParse({
      ...settings,
      batchConcurrency: null,
    }).success,
    false,
  );
});

test('the write and receipt shapes match the customer settings shapes', () => {
  const write = {
    requestId: identifier,
    customerId,
    expectedRevision: 0,
    settings,
  };
  assert.equal(jobSettingsWriteSchema.safeParse(write).success, true);
  for (const value of [
    { ...write, requestId: 'not-a-uuid' },
    { ...write, customerId: 'not-a-customer' },
    { ...write, expectedRevision: -1 },
    { ...write, expectedRevision: 2147483647 },
    { ...write, extra: 1 },
    { ...write, settings: undefined },
  ])
    assert.equal(jobSettingsWriteSchema.safeParse(value).success, false);
  const receipt = {
    requestId: identifier,
    customerId,
    revision: 1,
    settings,
    savedAt,
  };
  assert.equal(jobSettingsReceiptSchema.safeParse(receipt).success, true);
  assert.equal(
    jobSettingsReceiptSchema.safeParse({ ...receipt, revision: 0 }).success,
    false,
  );
  assert.equal(
    jobSettingsReceiptSchema.safeParse({ ...receipt, savedAt: 'yesterday' })
      .success,
    false,
  );
});

test('the state holds the saved revision, the effective settings, the installer value, and the last change', () => {
  const state = {
    customerId,
    revision: 3,
    lastRequestId: identifier,
    settings,
    effective: settings,
    installerBatchConcurrency: 4,
    lastChange: {
      actorId: identifier,
      actorDisplayName: 'Grace Hopper',
      savedAt,
    },
  };
  assert.equal(jobSettingsStateSchema.safeParse(state).success, true);
  // A fresh install has no saved settings and no last change, and keeps the defaults.
  assert.equal(
    jobSettingsStateSchema.safeParse({
      ...state,
      revision: 0,
      lastRequestId: null,
      settings: null,
      lastChange: null,
    }).success,
    true,
  );
  // A saved revision can hold the installer value in place of a number.
  assert.equal(
    jobSettingsStateSchema.safeParse({
      ...state,
      settings: { ...settings, batchConcurrency: null },
    }).success,
    true,
  );
  for (const value of [
    { ...state, installerBatchConcurrency: null },
    { ...state, effective: { ...settings, batchConcurrency: null } },
    { ...state, lastChange: { ...state.lastChange, actorDisplayName: '' } },
    { ...state, lastChange: undefined },
    { ...state, extra: 1 },
  ])
    assert.equal(jobSettingsStateSchema.safeParse(value).success, false);
});
