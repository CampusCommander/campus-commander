import assert from 'node:assert/strict';
import test from 'node:test';
import {
  deviceOrgUnitTreeEntrySchema,
  deviceOrgUnitTreePickerEntrySchema,
  deviceOrgUnitTreeSchema,
} from './device-org-unit-tree.ts';

const scope =
  'https://www.googleapis.com/auth/admin.directory.orgunit.readonly';
const observedAt = '2026-12-15T12:00:00.000Z';
const refreshJobId = '33333333-3333-4333-8333-333333333333';
const orgUnits = [
  {
    orgUnitId: 'ou-root',
    name: 'example.org',
    orgUnitPath: '/',
    parentOrgUnitId: null,
    writable: true,
  },
];

const granted = (over = {}) => ({
  state: 'granted',
  scope,
  failure: null,
  orgUnits,
  observedAt,
  stale: false,
  refreshJobId: null,
  ...over,
});

test('a fresh granted tree parses without a refresh job', () => {
  assert.equal(deviceOrgUnitTreeSchema.safeParse(granted()).success, true);
});

test('a stale granted tree parses with or without a refresh job', () => {
  for (const jobId of [refreshJobId, null]) {
    assert.equal(
      deviceOrgUnitTreeSchema.safeParse(
        granted({ stale: true, refreshJobId: jobId }),
      ).success,
      true,
      String(jobId),
    );
  }
});

test('a denied or unavailable answer carries neither stale nor a refresh job', () => {
  for (const state of ['denied', 'unavailable']) {
    const failure = state === 'denied' ? 'scope-mismatch' : 'network-failure';
    assert.equal(
      deviceOrgUnitTreeSchema.safeParse({
        state,
        scope,
        failure,
        orgUnits: null,
        observedAt,
        stale: false,
        refreshJobId: null,
      }).success,
      true,
      state,
    );
  }
});

test('G1: stale parses only in a granted answer', () => {
  for (const state of ['denied', 'unavailable']) {
    const failure = state === 'denied' ? 'scope-mismatch' : 'network-failure';
    assert.equal(
      deviceOrgUnitTreeSchema.safeParse({
        state,
        scope,
        failure,
        orgUnits: null,
        observedAt,
        stale: true,
        refreshJobId: null,
      }).success,
      false,
      state,
    );
  }
});

test('G1: a refresh job parses only with stale true', () => {
  assert.equal(
    deviceOrgUnitTreeSchema.safeParse(granted({ stale: false, refreshJobId }))
      .success,
    false,
  );
  assert.equal(
    deviceOrgUnitTreeSchema.safeParse(
      granted({ stale: true, refreshJobId: 'not-a-uuid' }),
    ).success,
    false,
  );
});

test('both new keys are required', () => {
  const { stale: _stale, ...withoutStale } = granted();
  const { refreshJobId: _job, ...withoutJob } = granted();
  assert.equal(deviceOrgUnitTreeSchema.safeParse(withoutStale).success, false);
  assert.equal(deviceOrgUnitTreeSchema.safeParse(withoutJob).success, false);
});

test('the two existing refinements still apply', () => {
  assert.equal(
    deviceOrgUnitTreeSchema.safeParse(granted({ orgUnits: null })).success,
    false,
  );
  assert.equal(
    deviceOrgUnitTreeSchema.safeParse(granted({ failure: 'network-failure' }))
      .success,
    false,
  );
});

test('the picker entry schema requires writable and leaves the Google entry schema strict', () => {
  const googleEntry = {
    orgUnitId: 'ou-root',
    name: 'example.org',
    orgUnitPath: '/',
    parentOrgUnitId: null,
  };
  assert.equal(
    deviceOrgUnitTreeEntrySchema.safeParse(googleEntry).success,
    true,
  );
  assert.equal(
    deviceOrgUnitTreeEntrySchema.safeParse({ ...googleEntry, writable: true })
      .success,
    false,
  );
  assert.equal(
    deviceOrgUnitTreePickerEntrySchema.safeParse(googleEntry).success,
    false,
  );
  assert.equal(
    deviceOrgUnitTreePickerEntrySchema.safeParse({
      ...googleEntry,
      writable: false,
    }).success,
    true,
  );
  assert.equal(
    deviceOrgUnitTreeSchema.safeParse(granted({ orgUnits: [googleEntry] }))
      .success,
    false,
  );
});
