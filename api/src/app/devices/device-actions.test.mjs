import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ForbiddenException } from '@nestjs/common';
import { ASSET_ACTIONS } from '@campus/application-contracts';
import {
  COMMAND_PREVIEW_FAMILY,
  STATUS_PREVIEW_FAMILY,
  DeviceActions,
  actionManifestDigest,
  actionTargetRow,
  actionTargets,
  statusExclusion,
} from './device-actions.ts';
import { DevicePreviewFiles } from './device-preview-files.ts';
import { UserPreviewFiles } from '../users/user-preview-files.ts';
import {
  DEVICE_ACTION_ROUTE_ACTIONS,
  requireDeviceAction,
  requireDeviceCoverage,
  requireReconcileActions,
} from './device-updates-actions.ts';

const customer = 'C0123456';
const actor = '11111111-1111-4111-8111-111111111111';
const correlationId = '22222222-2222-4222-8222-222222222222';
const key = { gridId: 'devices', tabId: 't1' };
const session = {
  identity: {
    id: actor,
    displayName: 'Test person',
    permissions: [],
    permissionVersion: 1,
    grants: [],
    preferences: {},
    assetCoverage: ASSET_ACTIONS.map((action) => ({
      action,
      coverage: 'all',
    })),
    scopeRevision: 1,
  },
  expiresAt: '2026-10-21T12:00:00.000Z',
  csrfToken: 'a'.repeat(64),
};
const current = {
  customerId: customer,
  generation: 1,
  status: 'ready',
  observedAt: null,
  deviceCount: 1,
  failure: null,
  telemetryFailure: null,
  startedAt: null,
  checkedAt: null,
  stale: false,
};
const stamp = new Date('2026-10-21T10:00:00.000Z');
const gateRow = {
  customer_id: customer,
  generation: 1,
  coverage: 'all',
  scope_revision: 1,
  covers_domain: true,
};
const device = (id, status, extra = {}) => ({
  device_id: id,
  serial_number: `SN-${id}`,
  org_unit_path: '/School A',
  status,
  status_observed_at: stamp,
  removed_at: null,
  ...extra,
});
const selectionJson = JSON.stringify({
  terms: [],
  groups: [],
  additions: ['d1'],
  exceptions: [],
  changedAt: new Date().toISOString(),
});
const previewId = '33333333-3333-4333-8333-333333333333';
const otherActor = '22222222-2222-4222-8222-222222222222';
const previewSummary = (extra = {}) => ({
  displayId: 'PV-001',
  createdBy: actor,
  permissionVersion: 1,
  customerId: customer,
  generation: 1,
  scopeRevision: 1,
  action: 'reenable',
  actionVersion: 1,
  deprovisionReason: null,
  changes: null,
  fieldChanges: 0,
  selected: 1,
  eligible: 0,
  unchanged: 0,
  excluded: 1,
  conflicts: 0,
  oldestObservedAt: null,
  stale: false,
  refreshJobId: null,
  preparedAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 600_000).toISOString(),
  manifestDigest: 'a'.repeat(64),
  ...extra,
});
/** An in-memory slice 8a store for the preview file class. */
function previewStore() {
  const summaries = new Map();
  const targets = new Map();
  const keyOf = (id, ordinal) => `${id}/${ordinal}`;
  const store = {
    summaries,
    targets,
    async writeSummary(id, value) {
      if (summaries.has(id)) throw new Error('The preview summary exists.');
      summaries.set(id, JSON.parse(JSON.stringify(value)));
    },
    async readSummary(id) {
      return summaries.get(id) ?? null;
    },
    async writeTargets(id, ordinal, value) {
      if (targets.has(keyOf(id, ordinal)))
        throw new Error('The preview target file exists.');
      targets.set(keyOf(id, ordinal), JSON.parse(JSON.stringify(value)));
    },
    async readTargets(id, ordinal) {
      return targets.get(keyOf(id, ordinal)) ?? null;
    },
    async writeJson(id, name, value, maximumBytes) {
      if (!Number.isSafeInteger(maximumBytes))
        throw new Error('The preview target file needs a byte bound.');
      if (name === 'summary.json') return this.writeSummary(id, value);
      const match = /^targets(\d+)\.json$/.exec(name);
      if (!match) throw new Error('The preview file name is invalid.');
      return this.writeTargets(id, Number(match[1]), value);
    },
    async readJson(id, name, maximumBytes) {
      if (!Number.isSafeInteger(maximumBytes))
        throw new Error('The preview target file needs a byte bound.');
      if (name === 'summary.json') return this.readSummary(id);
      const match = /^targets(\d+)\.json$/.exec(name);
      if (!match) throw new Error('The preview file name is invalid.');
      return this.readTargets(id, Number(match[1]));
    },
  };
  return { store, previews: new DevicePreviewFiles(store) };
}
/** Write one summary file into a fresh in-memory store. */
async function seededPreview(extra = {}) {
  const seeded = previewStore();
  await seeded.previews.write(previewId, [], previewSummary(extra));
  return seeded;
}
const unusedConfirmations = {
  async confirm() {
    throw new Error('This test confirms nothing.');
  },
};
const jobStartStub = {
  async start() {
    throw new Error('No job starts in this unit test.');
  },
};
const cacheOf = (get = async () => selectionJson) => ({
  get,
  addMembers: async () => [],
  removeMembers: async () => undefined,
});
const receipt = (overrides = {}) => ({
  jobId: '44444444-4444-4444-8444-444444444444',
  displayId: 'STS-001',
  status: 'accepted',
  deviceCount: 1,
  updateCount: 1,
  ...overrides,
});
const actionsWith = (
  database,
  previews = previewStore().previews,
  cache = cacheOf(),
) =>
  new DeviceActions(database, cache, unusedConfirmations, {
    previews,
    jobStart: jobStartStub,
  });
const databaseOf = (query) => ({
  connection: { query },
  transaction: async (run) => run({ query: async () => ({ rows: [] }) }),
});
const opened = (extra = {}) => ({
  outcome: 'opened',
  displayId: 'PV-001',
  preparedAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 900_000).toISOString(),
  ...extra,
});

test('a Reboot preview lists the exclusion reason of every cached status', () => {
  const targets = actionTargets(
    [
      device('active', 'ACTIVE'),
      device('disabled', 'DISABLED'),
      device('deprovisioned', 'DEPROVISIONED'),
      device('missing', null),
      device('other', 'UNSPECIFIED'),
    ],
    'reboot',
  );
  assert.deepEqual(
    targets.map((target) => [
      target.deviceId,
      target.disposition,
      target.exclusionReason,
    ]),
    [
      ['active', 'eligible', null],
      ['disabled', 'excluded', 'device-disabled'],
      ['deprovisioned', 'excluded', 'device-deprovisioned'],
      ['missing', 'excluded', 'status-unknown'],
      ['other', 'excluded', 'status-unknown'],
    ],
  );
});

test('a Disable preview accepts ACTIVE only and names each refusal', () => {
  assert.equal(statusExclusion('disable', 'ACTIVE'), null);
  assert.equal(statusExclusion('disable', 'DISABLED'), 'device-disabled');
  assert.equal(
    statusExclusion('disable', 'DEPROVISIONED'),
    'device-deprovisioned',
  );
  assert.equal(statusExclusion('disable', null), 'status-unknown');
});

test('a Re-enable preview excludes an ACTIVE device and accepts a DISABLED one', () => {
  const targets = actionTargets(
    [
      device('active', 'ACTIVE'),
      device('disabled', 'DISABLED'),
      device('deprovisioned', 'DEPROVISIONED'),
    ],
    'reenable',
  );
  assert.deepEqual(
    targets.map((target) => [
      target.deviceId,
      target.disposition,
      target.exclusionReason,
    ]),
    [
      ['active', 'excluded', 'device-active'],
      ['disabled', 'eligible', null],
      ['deprovisioned', 'excluded', 'device-deprovisioned'],
    ],
  );
});

test('a Powerwash preview accepts an ACTIVE device and names both refusals', () => {
  const targets = actionTargets(
    [
      device('active', 'ACTIVE'),
      device('disabled', 'DISABLED'),
      device('deprovisioned', 'DEPROVISIONED'),
      device('missing', null),
    ],
    'powerwash',
  );
  assert.deepEqual(
    targets.map((target) => [
      target.deviceId,
      target.disposition,
      target.exclusionReason,
    ]),
    [
      ['active', 'eligible', null],
      ['disabled', 'excluded', 'device-disabled'],
      ['deprovisioned', 'excluded', 'device-deprovisioned'],
      ['missing', 'excluded', 'status-unknown'],
    ],
  );
});

test('a Deprovision preview accepts ACTIVE and DISABLED and refuses a DEPROVISIONED device', () => {
  const targets = actionTargets(
    [
      device('active', 'ACTIVE'),
      device('disabled', 'DISABLED'),
      device('deprovisioned', 'DEPROVISIONED'),
      device('missing', null),
    ],
    'deprovision',
  );
  assert.deepEqual(
    targets.map((target) => [
      target.deviceId,
      target.disposition,
      target.exclusionReason,
    ]),
    [
      ['active', 'eligible', null],
      ['disabled', 'eligible', null],
      ['deprovisioned', 'excluded', 'device-deprovisioned'],
      ['missing', 'excluded', 'status-unknown'],
    ],
  );
});

test('a removed or invalid device stays excluded before its status is read', () => {
  const targets = actionTargets(
    [
      device('gone', 'ACTIVE', { removed_at: new Date() }),
      device('bad id!', 'ACTIVE'),
    ],
    'reboot',
  );
  assert.deepEqual(
    targets.map((target) => [target.disposition, target.exclusionReason]),
    [
      ['excluded', 'removed'],
      ['excluded', 'invalid-device-id'],
    ],
  );
});

test('a target freezes the cached status and its observation stamp', () => {
  const target = actionTargets([device('d1', 'DISABLED')], 'reenable')[0];
  assert.deepEqual(target, {
    ordinal: 0,
    deviceId: 'd1',
    serialNumber: 'SN-d1',
    orgUnitPath: '/School A',
    observedStatus: 'DISABLED',
    observedAt: '2026-10-21T10:00:00.000Z',
    disposition: 'eligible',
    exclusionReason: null,
  });
});

test('the action digest covers the action, its version, the Google action, and each eligible baseline', () => {
  const rows = [device('d2', 'ACTIVE'), device('d1', 'ACTIVE')];
  const digest = actionManifestDigest('reboot', actionTargets(rows, 'reboot'));
  assert.equal(
    digest,
    createHash('sha256')
      .update(
        JSON.stringify({
          action: 'reboot',
          actionVersion: 1,
          googleAction: 'REBOOT',
          targets: [
            ['d1', 'ACTIVE'],
            ['d2', 'ACTIVE'],
          ],
        }),
      )
      .digest('hex'),
  );
  assert.equal(
    digest,
    actionManifestDigest(
      'reboot',
      actionTargets([...rows].reverse(), 'reboot'),
    ),
    'The device order does not matter.',
  );
  assert.notEqual(
    digest,
    actionManifestDigest('disable', actionTargets(rows, 'disable')),
    'Another action has another Google action.',
  );
  assert.notEqual(
    digest,
    actionManifestDigest(
      'reboot',
      actionTargets([device('d1', 'ACTIVE')], 'reboot'),
    ),
    'A device outside the manifest changes the digest.',
  );
});

test('a Deprovision digest covers its reason, and the other actions keep their object', () => {
  const rows = [device('d1', 'ACTIVE')];
  const retiring = actionManifestDigest(
    'deprovision',
    actionTargets(rows, 'deprovision'),
    'DEPROVISION_REASON_RETIRING_DEVICE',
  );
  assert.equal(
    retiring,
    createHash('sha256')
      .update(
        JSON.stringify({
          action: 'deprovision',
          actionVersion: 1,
          googleAction: 'DEPROVISION',
          deprovisionReason: 'DEPROVISION_REASON_RETIRING_DEVICE',
          targets: [['d1', 'ACTIVE']],
        }),
      )
      .digest('hex'),
  );
  assert.notEqual(
    retiring,
    actionManifestDigest(
      'deprovision',
      actionTargets(rows, 'deprovision'),
      'DEPROVISION_REASON_SAME_MODEL_REPLACEMENT',
    ),
    'Another reason needs another preview.',
  );
  assert.equal(
    actionManifestDigest('powerwash', actionTargets(rows, 'powerwash')),
    createHash('sha256')
      .update(
        JSON.stringify({
          action: 'powerwash',
          actionVersion: 1,
          googleAction: 'REMOTE_POWERWASH',
          targets: [['d1', 'ACTIVE']],
        }),
      )
      .digest('hex'),
    'A command digest holds no reason key.',
  );
});

test('a frozen action target row carries the cached status and its reason', () => {
  assert.deepEqual(
    actionTargetRow({
      ordinal: 0,
      deviceId: 'd1',
      serialNumber: 'SN-d1',
      orgUnitPath: '/School A',
      observedStatus: 'DISABLED',
      observedAt: '2026-10-21T10:00:00.000Z',
      disposition: 'excluded',
      exclusionReason: 'device-disabled',
    }),
    {
      deviceId: 'd1',
      serialNumber: 'SN-d1',
      orgUnitPath: '/School A',
      observedStatus: 'DISABLED',
      observedAt: '2026-10-21T10:00:00.000Z',
      disposition: 'excluded',
      exclusionReason: 'device-disabled',
    },
  );
});

test('a Re-enable preview of ACTIVE devices freezes zero eligible and excludes the device', async () => {
  const calls = [];
  const { store, previews } = previewStore();
  const actions = actionsWith(
    databaseOf(async (text, values) => {
      if (text.includes('cc.entity_read_scope')) return { rows: [gateRow] };
      calls.push({ text, values });
      if (text.includes('FROM cc.device_sync_state'))
        return { rows: [device('d1', 'ACTIVE')] };
      if (text.includes('cc.open_device_preview'))
        return { rows: [{ result: opened() }] };
      return { rows: [] };
    }),
    previews,
  );
  const preview = await actions.preview(session, current, 'reenable', key);
  assert.equal(preview.action, 'reenable');
  assert.equal(preview.statusAction, 'reenable');
  assert.equal(preview.commandType, null);
  assert.equal(preview.eligible, 0);
  assert.equal(preview.excluded, 1);
  const open = calls.find((call) =>
    call.text.includes('cc.open_device_preview'),
  );
  assert.equal(open.values[3], 'reenable', 'The open call names the action.');
  assert.equal(open.values[4], 15, 'The preview expires in 15 minutes.');
  const frozen = store.summaries.get(preview.previewId);
  assert.equal(frozen.selected, 1);
  assert.equal(frozen.eligible, 0);
  assert.equal(frozen.excluded, 1);
  assert.equal(frozen.deprovisionReason, null);
  const targets = store.targets.get(`${preview.previewId}/0`);
  assert.deepEqual(
    targets.map((target) => [
      target.deviceId,
      target.observedStatus,
      target.disposition,
      target.exclusionReason,
    ]),
    [['d1', 'ACTIVE', 'excluded', 'device-active']],
  );
  assert.deepEqual(frozen.targetFiles, [
    {
      ordinal: 0,
      count: 1,
      eligible: 0,
      unchanged: 0,
      excluded: 1,
      conflicts: 0,
    },
  ]);
});

test('a Deprovision preview freezes its reason and its digest in the summary file', async () => {
  const calls = [];
  const { store, previews } = previewStore();
  const reason = 'DEPROVISION_REASON_SAME_MODEL_REPLACEMENT';
  const actions = actionsWith(
    databaseOf(async (text, values) => {
      if (text.includes('cc.entity_read_scope')) return { rows: [gateRow] };
      calls.push({ text, values });
      if (text.includes('FROM cc.device_sync_state'))
        return { rows: [device('d1', 'ACTIVE'), device('d2', 'DISABLED')] };
      if (text.includes('cc.open_device_preview'))
        return { rows: [{ result: opened() }] };
      return { rows: [] };
    }),
    previews,
  );
  const preview = await actions.preview(
    session,
    current,
    'deprovision',
    key,
    undefined,
    reason,
  );
  assert.equal(preview.action, 'deprovision');
  assert.equal(preview.commandType, null);
  assert.equal(preview.statusAction, 'deprovision');
  assert.equal(preview.deprovisionReason, reason);
  const open = calls.find((call) =>
    call.text.includes('cc.open_device_preview'),
  );
  assert.equal(
    open.values[3],
    'deprovision',
    'The open call names the action.',
  );
  const frozen = store.summaries.get(preview.previewId);
  assert.equal(frozen.deprovisionReason, reason, 'The file stores the reason.');
  assert.equal(
    frozen.manifestDigest,
    actionManifestDigest(
      'deprovision',
      actionTargets(
        [device('d1', 'ACTIVE'), device('d2', 'DISABLED')],
        'deprovision',
      ),
      reason,
    ),
    'The digest covers the reason.',
  );
});

test('a confirmation delegates to the write confirmer with the trimmed phrase', async () => {
  const calls = [];
  const confirmations = {
    async confirm(request) {
      calls.push(request);
      return { receipt: receipt(), existing: false };
    },
  };
  const { previews } = await seededPreview({
    action: 'deprovision',
    deprovisionReason: 'DEPROVISION_REASON_RETIRING_DEVICE',
  });
  const actions = new DeviceActions(
    databaseOf(async (text) =>
      text.includes('cc.entity_read_scope')
        ? { rows: [gateRow] }
        : { rows: [] },
    ),
    cacheOf(),
    confirmations,
    { previews, jobStart: jobStartStub },
  );
  const result = await actions.confirm(
    session,
    current,
    previewId,
    {
      manifestDigest: 'a'.repeat(64),
      acknowledged: true,
      typedPhrase: ' DEPROVISION ',
    },
    STATUS_PREVIEW_FAMILY,
  );
  assert.equal(result.existing, false);
  assert.deepEqual(calls, [
    {
      actorId: actor,
      permissionVersion: 1,
      customerId: customer,
      previewId,
      manifestDigest: 'a'.repeat(64),
      typedPhrase: 'DEPROVISION',
    },
  ]);
});

test('a confirmation of another route family answers 404 before the confirmer', async () => {
  let confirmed = 0;
  const { previews } = await seededPreview({ action: 'reboot' });
  const actions = new DeviceActions(
    databaseOf(async (text) =>
      text.includes('cc.entity_read_scope')
        ? { rows: [gateRow] }
        : { rows: [] },
    ),
    cacheOf(),
    {
      confirm: async () => {
        confirmed += 1;
        return { receipt: receipt(), existing: false };
      },
    },
    { previews, jobStart: jobStartStub },
  );
  await assert.rejects(
    actions.confirm(
      session,
      current,
      previewId,
      { manifestDigest: 'a'.repeat(64), acknowledged: true },
      STATUS_PREVIEW_FAMILY,
    ),
    (error) => {
      assert.equal(error.getStatus(), 404);
      assert.deepEqual(error.getResponse(), { reason: 'preview-not-found' });
      return true;
    },
  );
  assert.equal(confirmed, 0, 'Another family reaches no confirmation.');
});

test('a status route does not read a command preview', async () => {
  const { previews } = await seededPreview({ action: 'reboot' });
  const actions = actionsWith(
    databaseOf(async (text) =>
      text.includes('cc.entity_read_scope')
        ? { rows: [gateRow] }
        : { rows: [] },
    ),
    previews,
  );
  await assert.rejects(
    actions.previewById(session, previewId, STATUS_PREVIEW_FAMILY),
    (error) => {
      assert.equal(error.getStatus(), 404);
      assert.deepEqual(error.getResponse(), { reason: 'preview-not-found' });
      return true;
    },
  );
});

test('a command route does not read a status preview', async () => {
  const { previews } = await seededPreview({ action: 'disable' });
  const actions = actionsWith(
    databaseOf(async (text) =>
      text.includes('cc.entity_read_scope')
        ? { rows: [gateRow] }
        : { rows: [] },
    ),
    previews,
  );
  await assert.rejects(
    actions.previewById(session, previewId, COMMAND_PREVIEW_FAMILY),
    (error) => {
      assert.equal(error.getStatus(), 404);
      assert.deepEqual(error.getResponse(), { reason: 'preview-not-found' });
      return true;
    },
  );
});

test('a forbidden action preview open answers 403 and writes no file', async () => {
  const calls = [];
  const { store, previews } = previewStore();
  const actions = actionsWith(
    databaseOf(async (text, values) => {
      if (text.includes('cc.entity_read_scope')) return { rows: [gateRow] };
      calls.push({ text, values });
      if (text.includes('FROM cc.device_sync_state'))
        return { rows: [device('d1', 'ACTIVE')] };
      if (text.includes('cc.open_device_preview'))
        return { rows: [{ result: { outcome: 'forbidden' } }] };
      return { rows: [] };
    }),
    previews,
  );
  await assert.rejects(
    actions.preview(session, current, 'reboot', key),
    (error) => {
      assert.equal(error.getStatus(), 403);
      return true;
    },
  );
  assert.ok(
    calls.some((call) => call.text.includes('cc.open_device_preview')),
    'The open call runs before any file write.',
  );
  assert.equal(store.summaries.size, 0, 'No preview summary file exists.');
  assert.equal(store.targets.size, 0, 'No preview target file exists.');
});

test('an empty selection answers 422 nothing-selected before any query', async () => {
  let queried = false;
  const actions = new DeviceActions(
    {
      connection: {
        query: async (text) => {
          if (text.includes('cc.entity_read_scope')) return { rows: [gateRow] };
          queried = true;
          return { rows: [] };
        },
      },
      transaction: async () => {
        throw new Error('No write is allowed.');
      },
    },
    cacheOf(async () => null),
    unusedConfirmations,
    { previews: previewStore().previews, jobStart: jobStartStub },
  );
  await assert.rejects(
    actions.preview(session, current, 'reboot', key),
    (error) => {
      assert.equal(error.getStatus(), 422);
      assert.deepEqual(error.getResponse(), { reason: 'nothing-selected' });
      return true;
    },
  );
  assert.equal(queried, false, 'An empty selection reaches no database.');
});

test('the family guard checks coverage of read and Bulk Actions, then the permission of each requested action', async () => {
  const calls = [];
  const auth = {
    authorize: async () => {
      throw new Error('The coverage route must not read direct grants.');
    },
    authorizeCoverage: async (_session, action) => {
      calls.push(action);
      return 'all';
    },
  };
  await requireDeviceCoverage(
    auth,
    session,
    correlationId,
    DEVICE_ACTION_ROUTE_ACTIONS,
  );
  for (const action of [
    'reboot',
    'wipe-users',
    'powerwash',
    'disable',
    'reenable',
    'deprovision',
  ])
    await requireDeviceAction(auth, session, correlationId, action);
  assert.deepEqual(calls, [
    'devices:read',
    'devices:bulk-actions',
    'devices:commands',
    'devices:wipe',
    'devices:wipe',
    'devices:status',
    'devices:status',
    'devices:deprovision',
  ]);
});

test('an action refusal answers 403 and the read checks still run first', async () => {
  const calls = [];
  const auth = {
    authorize: async () => {
      throw new Error('The coverage route must not read direct grants.');
    },
    authorizeCoverage: async (_session, action) => {
      calls.push(action);
      if (action === 'devices:wipe')
        throw new ForbiddenException(
          'This action requires additional permission.',
        );
      return 'all';
    },
  };
  await requireDeviceCoverage(
    auth,
    session,
    correlationId,
    DEVICE_ACTION_ROUTE_ACTIONS,
  );
  await assert.rejects(
    requireDeviceAction(auth, session, correlationId, 'powerwash'),
    (error) => {
      assert.ok(error instanceof ForbiddenException);
      assert.equal(error.getStatus(), 403);
      return true;
    },
  );
  assert.deepEqual(calls, [
    'devices:read',
    'devices:bulk-actions',
    'devices:wipe',
  ]);
});

test('a preview read checks the permission of the stored action', async () => {
  const calls = [];
  const reason = 'DEPROVISION_REASON_RETIRING_DEVICE';
  const { previews } = await seededPreview({
    action: 'deprovision',
    deprovisionReason: reason,
  });
  const actions = actionsWith(
    databaseOf(async (text) =>
      text.includes('cc.entity_read_scope')
        ? { rows: [gateRow] }
        : { rows: [] },
    ),
    previews,
  );
  const preview = await actions.previewById(
    session,
    previewId,
    STATUS_PREVIEW_FAMILY,
    async (action) => calls.push(action),
  );
  assert.equal(preview.action, 'deprovision');
  assert.equal(preview.deprovisionReason, reason);
  assert.deepEqual(calls, ['deprovision']);
});

test("another person's preview answers 404 before the action check", async () => {
  const calls = [];
  const { previews } = await seededPreview({ createdBy: otherActor });
  const actions = actionsWith(
    databaseOf(async (text) =>
      text.includes('cc.entity_read_scope')
        ? { rows: [gateRow] }
        : { rows: [] },
    ),
    previews,
  );
  await assert.rejects(
    actions.previewById(
      session,
      previewId,
      STATUS_PREVIEW_FAMILY,
      async (action) => calls.push(action),
    ),
    (error) => {
      assert.equal(error.getStatus(), 404);
      assert.deepEqual(error.getResponse(), { reason: 'preview-not-found' });
      return true;
    },
  );
  assert.deepEqual(calls, [], 'The refused lookup checks no action.');
});

test('a stored action that the person may not use answers 403', async () => {
  const { previews } = await seededPreview({
    action: 'deprovision',
    deprovisionReason: 'DEPROVISION_REASON_RETIRING_DEVICE',
  });
  const actions = actionsWith(
    databaseOf(async (text) =>
      text.includes('cc.entity_read_scope')
        ? { rows: [gateRow] }
        : { rows: [] },
    ),
    previews,
  );
  await assert.rejects(
    actions.previewById(session, previewId, STATUS_PREVIEW_FAMILY, async () => {
      throw new ForbiddenException(
        'This action requires additional permission.',
      );
    }),
    (error) => {
      assert.equal(error.getStatus(), 403);
      return true;
    },
  );
});

test('each Reconcile check runs its own coverage action', async () => {
  const cases = [
    { check: 'read', action: 'jobs:read' },
    { check: 'update', action: 'devices:write' },
    { check: 'status', action: 'devices:status' },
    { check: 'deprovision', action: 'devices:deprovision' },
  ];
  for (const { check, action } of cases) {
    const limited = {
      ...session,
      identity: {
        ...session.identity,
        grants: [],
        assetCoverage: [{ action, coverage: 'scoped' }],
      },
    };
    const calls = [];
    const auth = {
      authorize: async () => {
        throw new Error('The Reconcile coverage check must not read grants.');
      },
      authorizeCoverage: async (_session, granted, correlation) => {
        calls.push([granted, correlation]);
        return 'scoped';
      },
    };
    await requireReconcileActions(
      auth,
      limited,
      customer,
      correlationId,
      check,
      neverRequested,
    );
    assert.deepEqual(calls, [[action, correlationId]]);
  }
});

/** The requester test serves the read check of a caller without a job permission alone. */
const neverRequested = async () => {
  throw new Error('The Reconcile check asked for the requester.');
};

test('the requester passes the read check without a denial, and no write check', async () => {
  const requester = {
    ...session,
    identity: { ...session.identity, grants: [], assetCoverage: [] },
  };
  const calls = [];
  const auth = {
    authorize: async () => {
      throw new Error('The Reconcile coverage check must not read grants.');
    },
    authorizeCoverage: async (_session, action) => {
      calls.push(action);
      throw new ForbiddenException(
        'This action requires additional permission.',
      );
    },
  };
  const run = (check) =>
    requireReconcileActions(
      auth,
      requester,
      customer,
      correlationId,
      check,
      async () => true,
    );
  await run('read');
  assert.deepEqual(calls, []);
  for (const check of ['update', 'status', 'deprovision'])
    await assert.rejects(run(check), ForbiddenException);
  assert.deepEqual(calls, [
    'devices:write',
    'devices:status',
    'devices:deprovision',
  ]);
});

test('a jobs:manage coverage reads and reconciles with the manage action', async () => {
  const manager = {
    ...session,
    identity: {
      ...session.identity,
      grants: [],
      assetCoverage: [
        { action: 'jobs:manage', coverage: 'all' },
        { action: 'devices:write', coverage: 'all' },
      ],
    },
  };
  const calls = [];
  const auth = {
    authorize: async () => {
      throw new Error('The Reconcile coverage check must not read grants.');
    },
    authorizeCoverage: async (_session, action, correlation) => {
      calls.push([action, correlation]);
      return 'all';
    },
  };
  await requireReconcileActions(
    auth,
    manager,
    customer,
    correlationId,
    'read',
    neverRequested,
  );
  // The manage coverage carries the job read, so the check never asks for jobs:read as well.
  assert.deepEqual(calls, [['jobs:manage', correlationId]]);
  // The device action of each Reconcile stays.
  calls.length = 0;
  await requireReconcileActions(
    auth,
    manager,
    customer,
    correlationId,
    'update',
    neverRequested,
  );
  assert.deepEqual(calls, [['devices:write', correlationId]]);
});

test('a read refusal asks for jobs:read', async () => {
  const reader = {
    ...session,
    identity: {
      ...session.identity,
      grants: [],
      assetCoverage: [],
    },
  };
  const coverageCalls = [];
  const grantCalls = [];
  const auth = {
    authorize: async (_session, action, resource, correlation) => {
      grantCalls.push([action, resource, correlation]);
    },
    authorizeCoverage: async (_session, action, correlation) => {
      coverageCalls.push([action, correlation]);
      throw new ForbiddenException(
        'This action requires additional permission.',
      );
    },
  };
  await assert.rejects(
    requireReconcileActions(
      auth,
      reader,
      customer,
      correlationId,
      'read',
      async () => false,
    ),
    ForbiddenException,
  );
  assert.deepEqual(coverageCalls, [['jobs:read', correlationId]]);
  assert.deepEqual(grantCalls, []);
});

test('Ruling 6: a stale status-excluded Re-enable target refreshes once after the open', async () => {
  const calls = [];
  const events = [];
  const dispatched = [];
  const job = '77777777-7777-4777-8777-777777777777';
  const { store, previews } = previewStore();
  const actions = new DeviceActions(
    databaseOf(async (text, values) => {
      if (text.includes('cc.entity_read_scope')) return { rows: [gateRow] };
      calls.push({ text, values });
      if (text.includes('FROM cc.device_sync_state'))
        return {
          rows: [
            device('d1', 'ACTIVE', {
              status_observed_at: '2020-01-01T00:00:00.000Z',
            }),
          ],
        };
      if (text.includes('cc.open_device_preview')) {
        events.push('open');
        return { rows: [{ result: opened() }] };
      }
      return { rows: [] };
    }),
    cacheOf(),
    unusedConfirmations,
    {
      previews,
      jobStart: jobStartStub,
      refresh: {
        dispatch: async (...args) => {
          events.push('dispatch');
          dispatched.push(args);
          return job;
        },
      },
    },
  );
  const preview = await actions.preview(
    session,
    current,
    'reenable',
    key,
    undefined,
    null,
    correlationId,
  );
  assert.deepEqual(dispatched, [[session, customer, ['d1'], correlationId]]);
  assert.deepEqual(
    events,
    ['open', 'dispatch'],
    'The preview opens once, then starts one refresh for its excluded stale target.',
  );
  assert.equal(preview.eligible, 0);
  assert.equal(preview.stale, false, 'The stale flag keeps the released rule.');
  assert.equal(preview.refreshJobId, job);
  const frozen = store.summaries.get(preview.previewId);
  assert.equal(frozen.stale, false);
  assert.equal(frozen.refreshJobId, job);
  const read = await actions.previewById(
    session,
    preview.previewId,
    STATUS_PREVIEW_FAMILY,
  );
  assert.equal(
    read.refreshJobId,
    job,
    'GET answers the stored refresh job ID.',
  );
  assert.deepEqual(
    store.targets
      .get(`${preview.previewId}/0`)
      .map((target) => [
        target.deviceId,
        target.observedStatus,
        target.disposition,
        target.exclusionReason,
      ]),
    [['d1', 'ACTIVE', 'excluded', 'device-active']],
  );
  assert.equal(
    calls.some((call) =>
      /(?:INSERT\s+INTO|UPDATE\s+cc\.|DELETE\s+FROM)/i.test(call.text),
    ),
    false,
    'No preview row is written to the database.',
  );
});

test('Ruling 6: a stale action preview refreshes exactly its stale non-removed targets', async () => {
  const dispatched = [];
  const events = [];
  const job = '77777777-7777-4777-8777-777777777777';
  const freshAt = new Date().toISOString();
  const oldAt = '2020-01-01T00:00:00.000Z';
  const { previews } = previewStore();
  const actions = new DeviceActions(
    databaseOf(async (text) => {
      if (text.includes('cc.entity_read_scope')) return { rows: [gateRow] };
      if (text.includes('FROM cc.device_sync_state'))
        return {
          rows: [
            device('d1', 'ACTIVE', { status_observed_at: freshAt }),
            device('d2', 'ACTIVE', { status_observed_at: oldAt }),
            device('d3', 'ACTIVE', {
              status_observed_at: oldAt,
              removed_at: new Date(),
            }),
            device('bad id!', 'ACTIVE', { status_observed_at: oldAt }),
            device('d4', 'DISABLED', { status_observed_at: freshAt }),
            device('d5', 'DISABLED', { status_observed_at: oldAt }),
          ],
        };
      if (text.includes('cc.open_device_preview')) {
        events.push('open');
        return { rows: [{ result: opened() }] };
      }
      return { rows: [] };
    }),
    cacheOf(),
    unusedConfirmations,
    {
      previews,
      jobStart: jobStartStub,
      refresh: {
        dispatch: async (...args) => {
          events.push('dispatch');
          dispatched.push(args);
          return job;
        },
      },
    },
  );
  const preview = await actions.preview(
    session,
    current,
    'disable',
    key,
    undefined,
    null,
    correlationId,
  );
  assert.deepEqual(dispatched, [
    [session, customer, ['d2', 'd5'], correlationId],
  ]);
  assert.deepEqual(events, ['open', 'dispatch']);
  assert.equal(preview.refreshJobId, job);
  const read = await actions.previewById(
    session,
    preview.previewId,
    STATUS_PREVIEW_FAMILY,
  );
  assert.equal(read.refreshJobId, job);
});

test('a fresh action preview starts no refresh and answers a null refreshJobId', async () => {
  let dispatched = 0;
  const freshAt = new Date().toISOString();
  const { previews } = previewStore();
  const actions = new DeviceActions(
    databaseOf(async (text) => {
      if (text.includes('cc.entity_read_scope')) return { rows: [gateRow] };
      if (text.includes('FROM cc.device_sync_state'))
        return {
          rows: [device('d1', 'ACTIVE', { status_observed_at: freshAt })],
        };
      if (text.includes('cc.open_device_preview'))
        return { rows: [{ result: opened() }] };
      return { rows: [] };
    }),
    cacheOf(),
    unusedConfirmations,
    {
      previews,
      jobStart: jobStartStub,
      refresh: {
        dispatch: async () => {
          dispatched += 1;
          return '77777777-7777-4777-8777-777777777777';
        },
      },
    },
  );
  const preview = await actions.preview(
    session,
    current,
    'disable',
    key,
    undefined,
    null,
    correlationId,
  );
  assert.equal(dispatched, 0);
  assert.equal(preview.refreshJobId, null);
});

test('a failed refresh start answers the stale action preview with a null refreshJobId', async () => {
  let dispatched = 0;
  const { store, previews } = previewStore();
  const actions = new DeviceActions(
    databaseOf(async (text) => {
      if (text.includes('cc.entity_read_scope')) return { rows: [gateRow] };
      if (text.includes('FROM cc.device_sync_state'))
        return {
          rows: [
            device('d1', 'ACTIVE', {
              status_observed_at: '2020-01-01T00:00:00.000Z',
            }),
          ],
        };
      if (text.includes('cc.open_device_preview'))
        return { rows: [{ result: opened() }] };
      return { rows: [] };
    }),
    cacheOf(),
    unusedConfirmations,
    {
      previews,
      jobStart: jobStartStub,
      refresh: {
        dispatch: async () => {
          dispatched += 1;
          return null;
        },
      },
    },
  );
  const preview = await actions.preview(session, current, 'reboot', key);
  assert.equal(dispatched, 1);
  assert.equal(preview.stale, true);
  assert.equal(preview.refreshJobId, null);
  const frozen = store.summaries.get(preview.previewId);
  assert.equal(frozen.stale, true);
  assert.equal(frozen.refreshJobId, null);
  assert.ok(store.targets.get(`${preview.previewId}/0`));
});

test('an expired action preview answers 410 with expiresAt', async () => {
  const expiredAt = '2020-01-01T00:00:00.000Z';
  const { previews } = await seededPreview({ expiresAt: expiredAt });
  const actions = actionsWith(
    databaseOf(async (text) => {
      if (text.includes('cc.entity_read_scope')) return { rows: [gateRow] };
      throw new Error('An expired preview reads no database row.');
    }),
    previews,
  );
  await assert.rejects(
    actions.previewById(session, previewId, STATUS_PREVIEW_FAMILY),
    (error) => {
      assert.equal(error.getStatus(), 410);
      assert.deepEqual(error.getResponse(), {
        reason: 'preview-expired',
        expiresAt: expiredAt,
      });
      return true;
    },
  );
});

/**
 * Review round 1 R1: 1,000 status targets with the accepted 4,096-character path bound exceed
 * the shared store's 4 MiB default.
 */
test('a status preview of 1,000 targets at the 4,096-character path bound writes and reads through the real store', async () => {
  const location = await mkdtemp(join(tmpdir(), 'cc-device-status-boundary-'));
  try {
    const path = `/${'a'.repeat(4095)}`;
    assert.equal(path.length, 4096);
    const rows = Array.from({ length: 1000 }, (_, index) =>
      device(`d${String(index).padStart(4, '0')}`, 'DISABLED', {
        org_unit_path: path,
        status_observed_at: new Date().toISOString(),
      }),
    );
    let answerRows = rows;
    const actions = actionsWith(
      databaseOf(async (text) => {
        if (text.includes('cc.entity_read_scope')) return { rows: [gateRow] };
        if (text.includes('cc.open_device_preview'))
          return { rows: [{ result: opened() }] };
        return { rows: answerRows };
      }),
      new DevicePreviewFiles(new UserPreviewFiles(location)),
    );
    const preview = await actions.preview(session, current, 'reenable', key);
    assert.equal(preview.selected, 1000);
    assert.equal(preview.eligible, 1000);
    const file = join(location, 'previews', preview.previewId, 'targets0.json');
    assert.ok(
      (await stat(file)).size > 4 * 1024 * 1024,
      'The frozen chunk exceeds the shared store default of 4 MiB.',
    );
    const page = await actions.targets(
      session,
      preview.previewId,
      STATUS_PREVIEW_FAMILY,
      undefined,
      undefined,
      100,
    );
    assert.equal(page.targets.length, 100);
    assert.equal(page.targets[0].orgUnitPath, path);
    assert.notEqual(page.nextCursor, null);

    // The ordinary control: a ten-device status preview keeps working.
    answerRows = rows.slice(0, 10);
    const control = await actions.preview(session, current, 'reenable', key);
    assert.equal(control.selected, 10);
    const controlPage = await actions.targets(
      session,
      control.previewId,
      STATUS_PREVIEW_FAMILY,
      undefined,
      undefined,
      100,
    );
    assert.equal(controlPage.targets.length, 10);
    assert.equal(controlPage.nextCursor, null);
  } finally {
    await rm(location, { recursive: true, force: true });
  }
});

/**
 * Review round 1 R1: 1,000 command targets with the accepted 4,096-character path bound exceed
 * the shared store's 4 MiB default.
 */
test('a command preview of 1,000 targets at the 4,096-character path bound writes and reads through the real store', async () => {
  const location = await mkdtemp(join(tmpdir(), 'cc-device-command-boundary-'));
  try {
    const path = `/${'a'.repeat(4095)}`;
    assert.equal(path.length, 4096);
    const rows = Array.from({ length: 1000 }, (_, index) =>
      device(`d${String(index).padStart(4, '0')}`, 'ACTIVE', {
        org_unit_path: path,
        status_observed_at: new Date().toISOString(),
      }),
    );
    let answerRows = rows;
    const actions = actionsWith(
      databaseOf(async (text) => {
        if (text.includes('cc.entity_read_scope')) return { rows: [gateRow] };
        if (text.includes('cc.open_device_preview'))
          return { rows: [{ result: opened() }] };
        return { rows: answerRows };
      }),
      new DevicePreviewFiles(new UserPreviewFiles(location)),
    );
    const preview = await actions.preview(session, current, 'reboot', key);
    assert.equal(preview.selected, 1000);
    assert.equal(preview.eligible, 1000);
    const file = join(location, 'previews', preview.previewId, 'targets0.json');
    assert.ok(
      (await stat(file)).size > 4 * 1024 * 1024,
      'The frozen chunk exceeds the shared store default of 4 MiB.',
    );
    const page = await actions.targets(
      session,
      preview.previewId,
      COMMAND_PREVIEW_FAMILY,
      undefined,
      undefined,
      100,
    );
    assert.equal(page.targets.length, 100);
    assert.equal(page.targets[0].orgUnitPath, path);
    assert.notEqual(page.nextCursor, null);

    // The ordinary control: a ten-device command preview keeps working.
    answerRows = rows.slice(0, 10);
    const control = await actions.preview(session, current, 'reboot', key);
    assert.equal(control.selected, 10);
    const controlPage = await actions.targets(
      session,
      control.previewId,
      COMMAND_PREVIEW_FAMILY,
      undefined,
      undefined,
      100,
    );
    assert.equal(controlPage.targets.length, 10);
    assert.equal(controlPage.nextCursor, null);
  } finally {
    await rm(location, { recursive: true, force: true });
  }
});

test('a Reboot confirmation forwards its schedule to the write confirmer', async () => {
  const calls = [];
  const schedule = {
    frequency: 'daily',
    runTime: '09:00',
    timeZone: 'America/New_York',
    startDate: '2026-12-01',
  };
  const { previews } = await seededPreview({ action: 'reboot' });
  const actions = new DeviceActions(
    databaseOf(async (text) =>
      text.includes('cc.entity_read_scope')
        ? { rows: [gateRow] }
        : { rows: [] },
    ),
    cacheOf(),
    {
      async confirm(request) {
        calls.push(request);
        return { receipt: receipt(), existing: false };
      },
    },
    { previews, jobStart: jobStartStub },
  );
  await actions.confirm(
    session,
    current,
    previewId,
    { manifestDigest: 'a'.repeat(64), acknowledged: true, schedule },
    COMMAND_PREVIEW_FAMILY,
  );
  assert.deepEqual(calls, [
    {
      actorId: actor,
      permissionVersion: 1,
      customerId: customer,
      previewId,
      manifestDigest: 'a'.repeat(64),
      typedPhrase: null,
      schedule,
    },
  ]);
});

test('a status schedule and a non-Reboot command schedule refuse 409 before the confirmer', async () => {
  const schedule = {
    frequency: 'daily',
    runTime: '09:00',
    timeZone: 'America/New_York',
    startDate: '2026-12-01',
  };
  for (const [action, family, type] of [
    ['disable', STATUS_PREVIEW_FAMILY, 'deviceStatus'],
    ['reenable', STATUS_PREVIEW_FAMILY, 'deviceStatus'],
    ['deprovision', STATUS_PREVIEW_FAMILY, 'deviceStatus'],
    ['wipe-users', COMMAND_PREVIEW_FAMILY, 'deviceCommand'],
    ['powerwash', COMMAND_PREVIEW_FAMILY, 'deviceCommand'],
  ]) {
    let confirmed = 0;
    const { previews } = await seededPreview({ action });
    const actions = new DeviceActions(
      databaseOf(async (text) =>
        text.includes('cc.entity_read_scope')
          ? { rows: [gateRow] }
          : { rows: [] },
      ),
      cacheOf(),
      {
        async confirm() {
          confirmed += 1;
          return { receipt: receipt(), existing: false };
        },
      },
      { previews, jobStart: jobStartStub },
    );
    await assert.rejects(
      actions.confirm(
        session,
        current,
        previewId,
        { manifestDigest: 'a'.repeat(64), acknowledged: true, schedule },
        family,
      ),
      (error) => {
        assert.equal(error.getStatus(), 409);
        assert.deepEqual(error.getResponse(), {
          error: 'job-type-unschedulable',
          type,
          action,
        });
        return true;
      },
    );
    assert.equal(confirmed, 0);
    const runNow = await actions.confirm(
      session,
      current,
      previewId,
      { manifestDigest: 'a'.repeat(64), acknowledged: true },
      family,
    );
    assert.equal(confirmed, 1);
    assert.equal('schedule' in runNow.receipt, false);
  }
});

test('a null schedule refuses 400 before the confirmer', async () => {
  let confirmed = 0;
  const { previews } = await seededPreview({ action: 'reboot' });
  const actions = new DeviceActions(
    databaseOf(async (text) =>
      text.includes('cc.entity_read_scope')
        ? { rows: [gateRow] }
        : { rows: [] },
    ),
    cacheOf(),
    {
      async confirm() {
        confirmed += 1;
        return { receipt: receipt(), existing: false };
      },
    },
    { previews, jobStart: jobStartStub },
  );
  await assert.rejects(
    actions.confirm(
      session,
      current,
      previewId,
      { manifestDigest: 'a'.repeat(64), acknowledged: true, schedule: null },
      COMMAND_PREVIEW_FAMILY,
    ),
    (error) => {
      assert.equal(error.getStatus(), 400);
      assert.deepEqual(error.getResponse(), { error: 'invalid-schedule' });
      return true;
    },
  );
  assert.equal(confirmed, 0);
});

test('outside-write-scope wins over removed, invalid, and status reasons in actionTargets', () => {
  const targets = actionTargets(
    [
      device('bad id!', 'ACTIVE', {
        outside_write_scope: true,
        removed_at: new Date(),
      }),
      device('d2', 'DEPROVISIONED', {
        outside_write_scope: true,
      }),
    ],
    'reenable',
  );
  for (const target of targets) {
    assert.equal(target.disposition, 'excluded');
    assert.equal(target.exclusionReason, 'outside-write-scope');
  }
});

test('an action preview counts outside selected IDs and uses the bulk and action scope tests', async () => {
  const calls = [];
  const { store, previews } = previewStore();
  const cache = cacheOf(async () =>
    JSON.stringify({
      terms: [],
      groups: [],
      additions: ['d1', 'd2', 'd3-outside'],
      exceptions: [],
      changedAt: new Date().toISOString(),
    }),
  );
  const actions = actionsWith(
    databaseOf(async (text, values) => {
      if (text.includes('cc.entity_read_scope'))
        return {
          rows: [
            {
              ...gateRow,
              coverage: 'scoped',
              scope_revision: 3,
              covers_domain: false,
            },
          ],
        };
      calls.push({ text, values });
      if (text.includes('FROM cc.device_sync_state'))
        return {
          rows: [
            device('d1', 'ACTIVE', { outside_write_scope: false }),
            device('d2', 'ACTIVE', { outside_write_scope: true }),
          ],
        };
      if (text.includes('cc.open_device_preview'))
        return { rows: [{ result: opened() }] };
      return { rows: [] };
    }),
    previews,
    cache,
  );
  const scoped = {
    ...session,
    identity: {
      ...session.identity,
      scopeRevision: 3,
      assetCoverage: [
        { action: 'devices:read', coverage: 'scoped' },
        { action: 'devices:bulk-actions', coverage: 'scoped' },
        { action: 'devices:commands', coverage: 'scoped' },
        { action: 'devices:status', coverage: 'scoped' },
      ],
    },
  };
  const preview = await actions.preview(scoped, current, 'reboot', key);
  assert.equal(preview.selected, 3);
  assert.equal(preview.eligible, 1);
  assert.equal(preview.excluded, 2);
  const summary = store.summaries.get(preview.previewId);
  assert.equal(summary.selected, 3);
  assert.equal(summary.excluded, 2);
  assert.equal(summary.scopeRevision, 3);
  assert.equal(JSON.stringify(summary).includes('d3-outside'), false);
  assert.equal(
    JSON.stringify([...store.targets.values()]).includes('d3-outside'),
    false,
  );
  const selection = calls.find((call) =>
    call.text.includes('FROM cc.device_sync_state'),
  );
  assert.match(selection.text, /cc\.access_scope_paths/);
  assert.ok(selection.values.includes('devices:read'));
  assert.ok(selection.values.includes('devices:bulk-actions'));
  assert.ok(selection.values.includes('devices:commands'));
  const targets = store.targets.get(`${preview.previewId}/0`);
  assert.equal(
    targets.find((target) => target.deviceId === 'd2').exclusionReason,
    'outside-write-scope',
  );
});

test('stored action preview reads answer 409 scope-changed after the scope revision moves', async () => {
  const { previews } = await seededPreview({ scopeRevision: 2 });
  const actions = actionsWith(
    databaseOf(async () => ({ rows: [] })),
    previews,
  );
  const moved = {
    ...session,
    identity: { ...session.identity, scopeRevision: 3 },
  };
  const authorize = async () => undefined;
  for (const call of [
    () =>
      actions.previewById(moved, previewId, STATUS_PREVIEW_FAMILY, authorize),
    () =>
      actions.targets(
        moved,
        previewId,
        STATUS_PREVIEW_FAMILY,
        undefined,
        undefined,
        100,
        authorize,
      ),
  ]) {
    await assert.rejects(call(), (error) => {
      assert.equal(error.getStatus(), 409);
      assert.deepEqual(error.getResponse(), { reason: 'scope-changed' });
      return true;
    });
  }
});

test('a preview whose action coverage is missing fails every write test', async () => {
  for (const missing of ['devices:bulk-actions', 'devices:status']) {
    const calls = [];
    const { store, previews } = previewStore();
    const cache = cacheOf(async () =>
      JSON.stringify({
        terms: [],
        groups: [],
        additions: ['d1'],
        exceptions: [],
        changedAt: new Date().toISOString(),
      }),
    );
    const actions = actionsWith(
      databaseOf(async (text, values) => {
        if (text.includes('cc.entity_read_scope'))
          return {
            rows: [
              {
                ...gateRow,
                coverage: 'scoped',
                scope_revision: 3,
                covers_domain: false,
              },
            ],
          };
        calls.push({ text, values });
        if (text.includes('FROM cc.device_sync_state'))
          return {
            rows: [device('d1', 'ACTIVE', { outside_write_scope: true })],
          };
        if (text.includes('cc.open_device_preview'))
          return { rows: [{ result: opened() }] };
        return { rows: [] };
      }),
      previews,
      cache,
    );
    const incomplete = {
      ...session,
      identity: {
        ...session.identity,
        scopeRevision: 3,
        assetCoverage: [
          { action: 'devices:read', coverage: 'scoped' },
          { action: 'devices:bulk-actions', coverage: 'scoped' },
          { action: 'devices:status', coverage: 'scoped' },
        ].filter((entry) => entry.action !== missing),
      },
    };
    const preview = await actions.preview(incomplete, current, 'disable', key);
    assert.equal(preview.selected, 1);
    assert.equal(preview.eligible, 0);
    assert.equal(preview.excluded, 1);
    const selection = calls.find((call) =>
      call.text.includes('FROM cc.device_sync_state'),
    );
    assert.ok(selection.text.includes('NOT (FALSE) AS outside_write_scope'));
    const targets = store.targets.get(`${preview.previewId}/0`);
    assert.equal(targets[0].exclusionReason, 'outside-write-scope');
  }
});
