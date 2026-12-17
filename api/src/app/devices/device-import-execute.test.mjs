import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import esbuild from 'esbuild';

/**
 * Execute of one import plan (design section 7, card XBA, row A2). The suite runs the real
 * controller, the real import services, the real `AuthGuard`, and the real exception filter against
 * a fake database, store, and admission. The database double holds the plan rows, the previews, and
 * the jobs of one Execute, so a refused link rolls back the state that the confirmations created.
 *
 * The double applies the bind rule of PostgreSQL and the bounds of the plan functions: one target
 * page carries 250 targets, one mark call carries 250 devices and 250 reasons, and the link refuses
 * a change that holds neither a link nor a reason.
 *
 * `device-imports.test.mjs` compiles the TypeScript the same way, because Node's type stripping does
 * not transform the Nest decorators.
 */
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.ts') && url.includes('/api/src/')) {
      const file = fileURLToPath(url);
      const { code } = esbuild.transformSync(readFileSync(file, 'utf8'), {
        loader: 'ts',
        format: 'esm',
        target: 'node22',
        tsconfigRaw: {
          compilerOptions: {
            experimentalDecorators: true,
            useDefineForClassFields: false,
          },
        },
        sourcefile: file,
      });
      return { format: 'module', shortCircuit: true, source: code };
    }
    return nextLoad(url, context);
  },
});

const require = createRequire(import.meta.url);
const { ForbiddenException, Module } = require('@nestjs/common');
const { Test } = require('@nestjs/testing');
const { Reflector } = require('@nestjs/core');

const customer = 'C0123456';
const actor = '11111111-1111-4111-8111-111111111111';
const jobId = '44444444-4444-4444-8444-444444444444';
const planId = '66666666-6666-4666-8666-666666666666';
const HOUR = 60 * 60 * 1000;
/** A fixture time relative to the clock of the run. The plan lives one hour (design section 7). */
const at = (offsetMs = 0) => new Date(Date.now() + offsetMs);

/** The bind rule of PostgreSQL: one value for each named parameter, with no gap. */
function assertBound(text, values) {
  const named = new Set();
  for (const match of text.matchAll(/\$(\d+)/g)) named.add(Number(match[1]));
  const highest = Math.max(0, ...named);
  assert.equal(
    values.length,
    highest,
    `The statement binds ${values.length} values for ${highest} parameters: ${text}`,
  );
  for (let index = 1; index <= highest; index += 1)
    assert.ok(named.has(index), `The statement skips parameter $${index}.`);
}

/**
 * The driver boundary of `pg`: a JavaScript array becomes a PostgreSQL array, which a `jsonb` cast
 * rejects with 22P02. A JSON argument therefore arrives as one string (review round 1, R1).
 */
function assertJsonDocument(text, values) {
  if (!text.includes('::jsonb')) return;
  for (const [index, value] of values.entries())
    if (Array.isArray(value))
      throw Object.assign(
        new Error(`invalid input syntax for type json: $${index + 1}`),
        { code: '22P02' },
      );
}

/** The clock of the suite, relative to the wall clock unless a test moves it. */
const testClock = () => Date.now() + (nowOffset ?? 0);

const session = {
  identity: {
    id: actor,
    displayName: 'Test person',
    permissions: [],
    permissionVersion: 7,
    grants: [],
    preferences: {},
  },
  expiresAt: at(HOUR).toISOString(),
  csrfToken: 'a'.repeat(64),
};
const connected = { customerId: customer, generation: 3 };

/** The status actions whose reason a change carries (design section 3). */
const STATUS_REASONS = [
  'status-unknown',
  'device-deprovisioned',
  'device-active',
  'device-disabled',
];

/** The status permissions that the job recorded at submission. */
let statusPermissions;
/** The plan of the job, as the routes read it. */
let plan;
/** The change rows of the plan, mutated by the mark and link calls. */
let changes;
/** The devices of the inventory, by device ID. */
let devices;
/** The person rows of the plan changes. */
let people;
/** The answer of `cc.lock_device_import_plan`. */
let lockResult;
/** Whether the job reads as visible to the signed-in person. */
let jobVisible;
/** Whether the link call refuses, as an incomplete link refuses in 017-jobs.sql. */
let linkRefuses;
/** The previews of the current test, by preview ID. */
let previews;
/** The jobs that the confirmations created. */
let createdJobs;
/** The plan state after the last link. */
let planState;
/** The recorded statements and their values. */
let statements;
/** The pages that the add call received, in order. */
let addedPages;
/** The digests that the seal call received, by preview ID. */
let sealedDigests;
/** The artifacts that the store staged, in order. */
let artifacts;
/** The attempt files that a rolled-back Execute asked the store to remove. */
let discards;
/** The confirmations that ran, in order. */
let confirmations;
/** The commits and rollbacks of the fake transaction. */
let transactions;
/** The receipts that `cc.link_device_import_jobs` stored on the plan. */
let planReceipts;
/** Whether the mark function reads the clock past the plan expiry. */
let markExpires;
/** The offset of the test clock from the wall clock. */
let nowOffset;
/** The application pool of `DatabaseService`: four connections, as production configures them. */
let pool;
/** The global access lock of the plan, held until its transaction ends. */
let planLock;
/** The actions that the signed-in person holds. */
let allowed;
/** The action checks that the route ran, in order. */
let checks;
/** The dispatcher passes that ran after the commit. */
let dispatches;
/** Header checks that the guard refused. */
let denied;

let app;
let origin;
/** The service under test, which the concurrency tests call without the route. */
let executeService;
/** The plan modules under test. */
let executeModule;
let manifestDigest;
let editPreviewTargets;
let actionManifestDigest;
let actionTargets;

const importActions = ['devices:read', 'devices:write', 'devices:bulk-actions'];

/** One device row of `cc.devices`, as the page statement joins it. */
function deviceRow(deviceId, overrides = {}) {
  return {
    device_id: deviceId,
    serial_number: `SN-${deviceId}`,
    org_unit_path: '/School A',
    annotated_location: null,
    asset_tag: null,
    annotated_user: null,
    notes: null,
    status: 'ACTIVE',
    status_observed_at: at(-HOUR).toISOString(),
    last_entity_sync: at(-HOUR).toISOString(),
    removed_at: null,
    ...overrides,
  };
}

/** One field change row of the plan. */
function fieldChange(ordinal, deviceId, overrides = {}) {
  return {
    ordinal,
    source_row: ordinal + 1,
    device_id: deviceId,
    change_type: 'field',
    field: 'notes',
    mode: 'replace',
    status_action: null,
    deprovision_reason: null,
    current_value: null,
    new_value: `Note ${deviceId}`,
    not_run_reason: null,
    linked_job_id: null,
    operation_number: null,
    ...overrides,
  };
}

/** One status change row of the plan. */
function statusChange(ordinal, deviceId, action, overrides = {}) {
  return {
    ordinal,
    source_row: ordinal + 1,
    device_id: deviceId,
    change_type: 'status',
    field: null,
    mode: null,
    status_action: action,
    deprovision_reason:
      action === 'deprovision' ? 'DEPROVISION_REASON_RETIRING_DEVICE' : null,
    current_value: 'ACTIVE',
    new_value: action === 'disable' ? 'DISABLED' : 'ACTIVE',
    not_run_reason: null,
    linked_job_id: null,
    operation_number: null,
    ...overrides,
  };
}

/** The plan row of the job, as the lock answers it. */
function sqlPlan(overrides = {}) {
  return {
    planId,
    revision: 1,
    state: 'open',
    expiresAt: at(HOUR).toISOString(),
    changedBy: null,
    changedAt: null,
    ...overrides,
  };
}

const storedReceipt = (job, status = 'accepted') => ({
  jobId: job.jobId,
  displayId: job.displayId,
  status,
  deviceCount: job.deviceCount,
});

const ids = (list) => list.map((value) => String(value));
/** A jsonb value as the client binds it: one JSON text or one array. */
const jsonb = (value) =>
  typeof value === 'string' ? JSON.parse(value) : value;
/** The device ID order of the plan read: the JavaScript order of plain IDs. */
const collateC = (left, right) => (left < right ? -1 : left > right ? 1 : 0);

/** Reset every fixture to one open plan of one eligible field change. */
function reset({ actions, recordedStatuses = null } = {}) {
  // The permission that each status action requires, and the actions of the plan.
  statusPermissions = recordedStatuses;
  plan = sqlPlan();
  planState = 'open';
  changes = [fieldChange(0, 'dev-a')];
  devices = new Map([['dev-a', deviceRow('dev-a')]]);
  people = new Map([[actor, { id: actor, display_name: 'Test person' }]]);
  lockResult = { outcome: 'locked', plan: sqlPlan() };
  jobVisible = true;
  linkRefuses = false;
  previews = new Map();
  createdJobs = [];
  statements = [];
  addedPages = [];
  sealedDigests = new Map();
  artifacts = [];
  discards = [];
  confirmations = [];
  transactions = [];
  planReceipts = [];
  markExpires = false;
  nowOffset = 0;
  pool = { inUse: 0, peak: 0, failures: 0 };
  planLock = { owner: null, waiters: [] };
  dispatches = [];
  checks = [];
  denied = [];
  allowed = new Set(
    actions ?? [...importActions, 'devices:status', 'devices:deprovision'],
  );
}

/** One page of the plan, with the current values of each device, as the page statement answers. */
function pageRows(values) {
  const [, after, limit] = values;
  const order = [...new Set(changes.map((row) => row.device_id))].sort(
    collateC,
  );
  const page = order
    .filter((deviceId) => after === null || collateC(deviceId, after) > 0)
    .slice(0, limit);
  const wanted = new Set(page);
  return changes
    .filter((row) => wanted.has(row.device_id))
    .sort(
      (left, right) =>
        collateC(left.device_id, right.device_id) ||
        left.ordinal - right.ordinal,
    )
    .map((row) => {
      const device = devices.get(row.device_id) ?? {};
      return {
        device_id: row.device_id,
        ordinal: row.ordinal,
        change_type: row.change_type,
        field: row.field,
        mode: row.mode,
        status_action: row.status_action,
        deprovision_reason: row.deprovision_reason,
        current_value: row.current_value,
        new_value: row.new_value,
        not_run_reason: row.not_run_reason,
        linked_job_id: row.linked_job_id,
        found_device_id: device.device_id ?? null,
        serial_number: device.serial_number ?? null,
        org_unit_path: device.org_unit_path ?? null,
        annotated_location: device.annotated_location ?? null,
        asset_tag: device.asset_tag ?? null,
        annotated_user: device.annotated_user ?? null,
        notes: device.notes ?? null,
        status: device.status ?? null,
        status_observed_at: device.status_observed_at ?? null,
        last_entity_sync: device.last_entity_sync ?? null,
        removed_at: device.removed_at ?? null,
      };
    });
}

/** The plan row that the mark call changes, as `cc.mark_device_import_changes` changes it. */
function markAnswer(values) {
  const [, , , , , devices, reasons] = values;
  const markedDevices = jsonb(devices);
  const dispositions = jsonb(reasons);
  assert.ok(markedDevices.length <= 250, 'One mark call names 250 devices.');
  assert.ok(dispositions.length <= 250, 'One mark call names 250 reasons.');
  assert.equal(
    new Set(markedDevices).size,
    markedDevices.length,
    'One mark call repeats no device.',
  );
  let marked = 0;
  let disposed = 0;
  for (const row of changes) {
    if (
      markedDevices.includes(row.device_id) &&
      row.linked_job_id === null &&
      row.not_run_reason === null
    ) {
      row.not_run_reason = 'changed-after-validation';
      marked += 1;
    }
  }
  for (const disposition of dispositions) {
    const row = changes.find((one) => one.ordinal === disposition.ordinal);
    if (row && row.linked_job_id === null && row.not_run_reason === null) {
      row.not_run_reason = disposition.reason;
      disposed += 1;
    }
  }
  return { outcome: 'marked', marked, disposed };
}

/** The preview row of one open or sealed preview. */
function previewRow(preview) {
  return {
    preview_id: preview.preview_id,
    display_id: preview.display_id,
    customer_id: preview.customer_id,
    created_by: preview.created_by,
    permission_version: preview.permission_version,
    generation: preview.generation,
    action: preview.action,
    deprovision_reason: preview.deprovision_reason,
    selected: preview.selected,
    eligible: preview.eligible,
    unchanged: preview.unchanged,
    excluded: preview.excluded,
    conflicts: preview.conflicts,
    field_changes: preview.field_changes,
    oldest_observed_at: preview.oldest_observed_at,
    prepared_at: preview.prepared_at,
    expires_at: preview.expires_at,
    manifest_digest: preview.manifest_digest,
  };
}

/** The preview that the open call creates, as `cc.open_device_update_preview` creates it. */
function openAnswer(values) {
  const [, version, customerId, generation, action, , minutes, reason] = values;
  const preview = {
    preview_id: randomUUID(),
    display_id: `PV-${String(previews.size + 1).padStart(3, '0')}`,
    customer_id: customerId,
    created_by: actor,
    permission_version: version,
    generation,
    action,
    deprovision_reason: reason,
    selected: 0,
    eligible: 0,
    unchanged: 0,
    excluded: 0,
    conflicts: 0,
    field_changes: 0,
    oldest_observed_at: null,
    prepared_at: at().toISOString(),
    expires_at: at(minutes * 60 * 1000).toISOString(),
    manifest_digest: null,
    targets: [],
  };
  previews.set(preview.preview_id, preview);
  return { outcome: 'opened', preview: previewRow(preview) };
}

/** The seal of one filled preview, as `cc.seal_device_update_preview` writes it. */
function sealAnswer(values) {
  const [, , , previewId, digest] = values;
  const preview = previews.get(previewId);
  assert.ok(preview, 'A seal names one preview of this Execute.');
  preview.selected = preview.targets.length;
  preview.eligible = preview.targets.filter(
    (target) => target.disposition === 'eligible',
  ).length;
  preview.conflicts = preview.targets.filter(
    (target) => target.disposition === 'conflict',
  ).length;
  preview.field_changes = preview.targets.reduce(
    (count, target) =>
      count +
      (target.fields ?? []).filter((field) => field.disposition === 'eligible')
        .length,
    0,
  );
  preview.manifest_digest = digest;
  sealedDigests.set(previewId, digest);
  return { outcome: 'sealed', preview: previewRow(preview) };
}

/** One manifest page, as `cc.read_device_update_preview_manifest_page` answers it. */
function manifestAnswer(values) {
  const [, , , previewId, afterOrdinal] = values;
  const preview = previews.get(previewId);
  const ordered = preview.targets
    .filter((target) => afterOrdinal === null || target.ordinal > afterOrdinal)
    .sort((left, right) => left.ordinal - right.ordinal);
  const page = ordered.slice(0, 250);
  assert.ok(page.length <= 250, 'One manifest read answers 250 targets.');
  return {
    outcome: 'page',
    // One stored target as the read answers it: the keys that the add call wrote, in that order.
    targets: page.map((target) => ({
      ordinal: target.ordinal,
      device_id: target.device_id,
      serial_number: target.serial_number,
      org_unit_path: target.org_unit_path,
      observed_at: target.observed_at,
      disposition: target.disposition,
      exclusion_reason: target.exclusion_reason,
      fields: (target.fields ?? []).map((field) => ({
        field: field.field,
        requestedValue: field.requested_value,
        observedValue: field.observed_value,
        baselineValue: field.baseline_value,
        disposition: field.disposition,
      })),
    })),
    nextOrdinal: page.length === 250 ? page[page.length - 1].ordinal : null,
    total: preview.targets.length,
    manifestDigest: preview.manifest_digest,
  };
}

/**
 * The one import confirmation of an Execute (IMP-2 addendum section 3), as
 * `DeviceWriteConfirm.confirmImportWithin` answers it. The begin check, the planner, and the finish
 * check run in their own unit tests and in the device write confirm integration suite. This double
 * checks every preview of the request, stages one job manifest, and answers the one plan.
 */
function confirmImportWithinAnswer(client, request, options) {
  assert.equal(
    client.transaction,
    true,
    'The confirmation runs on the Execute transaction.',
  );
  assert.ok(
    request.previews.length >= 1 && request.previews.length <= 7,
    'One import confirmation names one to seven previews.',
  );
  const devices = new Set();
  for (const asked of request.previews) {
    const preview = previews.get(asked.previewId);
    assert.ok(preview, 'A confirmation names one preview of this Execute.');
    assert.equal(
      asked.manifestDigest,
      preview.manifest_digest,
      'The seal digest is confirmed.',
    );
    assert.equal(
      asked.typedPhrase,
      preview.action === 'deprovision' ? 'DEPROVISION' : null,
      'Only a Deprovision preview carries the phrase.',
    );
    for (const target of preview.targets)
      if (target.disposition === 'eligible') devices.add(target.device_id);
    confirmations.push({
      previewId: asked.previewId,
      phrase: asked.typedPhrase,
      digest: asked.manifestDigest,
    });
  }
  // One import job holds every preview of the plan (IMP-2 addendum section 14 E1).
  const job = {
    jobId: randomUUID(),
    displayId: `CHG-${String(createdJobs.length + 1).padStart(3, '0')}`,
    action: 'import-changes',
    deviceCount: devices.size,
    customerId: request.customerId,
  };
  createdJobs.push(job);
  for (const preview of previews.values()) preview.job = job;
  const staged = {
    artifactId: `artifact-job-${createdJobs.length}`,
    attemptId: `attempt-job-${createdJobs.length}`,
    sizeBytes: 10,
    sha256: 'b'.repeat(64),
  };
  options.staged.push(staged);
  artifacts.push(
    Buffer.from(
      JSON.stringify({
        jobId: job.jobId,
        displayId: job.displayId,
        action: job.action,
        previews: request.previews.map((asked) => asked.previewId),
        deviceCount: job.deviceCount,
      }),
    ),
  );
  return {
    plan: {
      jobId: job.jobId,
      displayId: job.displayId,
      batchSize: 100,
      batchCount: 1,
      targetCount: request.previews.reduce(
        (count, asked) =>
          count +
          previews
            .get(asked.previewId)
            .targets.filter((target) => target.disposition === 'eligible')
            .length,
        0,
      ),
      deviceCount: job.deviceCount,
      batches: [],
      manifestArtifactId: staged.artifactId,
      files: [staged],
      previews: request.previews.map((asked) => ({
        previewId: asked.previewId,
        action: previews.get(asked.previewId).action,
        reason: previews.get(asked.previewId).deprovision_reason,
        digest: asked.manifestDigest,
      })),
    },
  };
}

/** The links, the waits, and the executed plan, as `cc.link_device_import_jobs` writes them. */
function linkAnswer(values) {
  const [, , , , linkedPlanId, previewIds, notRun] = values;
  // The driver sends a JavaScript array as a PostgreSQL array, which `$6::jsonb` rejects with
  // 22P02. Both arguments arrive as JSON text (review round 1, R1).
  assert.equal(
    typeof previewIds,
    'string',
    'The preview IDs arrive as one JSON document.',
  );
  assert.equal(
    typeof notRun,
    'string',
    'The not-run reasons arrive as one JSON document.',
  );
  const linkedPreviews = jsonb(previewIds);
  const reasons = jsonb(notRun);
  assert.ok(
    linkedPreviews.length >= 1 && linkedPreviews.length <= 7,
    'One Execute links one to seven previews.',
  );
  assert.deepEqual(reasons, [], 'The reasons of the plan are already stored.');
  if (linkRefuses) throw new Error('The import links are incomplete.');
  const runs = linkedPreviews.map((previewId) => {
    const preview = previews.get(previewId);
    assert.ok(preview?.job, 'Every linked preview holds a job.');
    return preview;
  });
  // One import job holds every eligible target of every preview, in the order of the link: the
  // device ID in `COLLATE "C"` order, then the field target before the status target (IMP-2
  // addendum section 2.3).
  const items = [];
  for (const preview of runs)
    for (const target of preview.targets)
      if (target.disposition === 'eligible') items.push({ preview, target });
  items.sort(
    (left, right) =>
      collateC(left.target.device_id, right.target.device_id) ||
      (left.preview.action === 'annotated-location' ? 0 : 1) -
        (right.preview.action === 'annotated-location' ? 0 : 1) ||
      collateC(left.preview.preview_id, right.preview.preview_id) ||
      left.target.ordinal - right.target.ordinal,
  );
  const ranks = new Map(
    items.map((item, index) => [
      `${item.preview.preview_id}\u0000${item.target.ordinal}`,
      index + 1,
    ]),
  );
  for (const row of changes) {
    if (row.linked_job_id !== null || row.not_run_reason !== null) continue;
    const run = runs.find(
      (preview) =>
        preview.targets.some(
          (target) =>
            target.device_id === row.device_id &&
            target.disposition === 'eligible',
        ) &&
        (row.change_type === 'field'
          ? preview.action === 'annotated-location'
          : preview.action === row.status_action),
    );
    // 017-jobs.sql raises when a change holds neither a link nor a reason.
    if (!run) throw new Error('The import links are incomplete.');
    const target = run.targets.find(
      (one) =>
        one.device_id === row.device_id && one.disposition === 'eligible',
    );
    row.linked_job_id = run.job.jobId;
    row.operation_number = ranks.get(
      `${run.preview_id}\u0000${target.ordinal}`,
    );
  }
  planState = 'executed';
  const receipt = storedReceipt(runs[0].job);
  planReceipts = [receipt];
  plan = sqlPlan({
    revision: plan.revision + 1,
    state: 'executed',
    changedBy: actor,
    changedAt: at().toISOString(),
  });
  return {
    outcome: 'executed',
    plan: plan,
    receipts: [receipt],
    linked: changes.filter((row) => row.linked_job_id !== null).length,
  };
}

/** The counts of the changes that Execute left out, as the answer counts them. */
function countsAnswer() {
  return {
    conflicts: changes.filter(
      (row) => row.not_run_reason === 'changed-after-validation',
    ).length,
    excluded: changes.filter((row) =>
      STATUS_REASONS.includes(row.not_run_reason),
    ).length,
  };
}

/** One job row of the plan, as both job statements join it. */
function jobAnswer(customerId, displayId, width) {
  if (displayId !== 'IMP-001' || customerId !== customer || !jobVisible)
    return { rows: [] };
  const recorded =
    statusPermissions ??
    ['disable', 'reenable', 'deprovision'].filter((action) =>
      changes.some(
        (row) => row.change_type === 'status' && row.status_action === action,
      ),
    );
  const row = {
    job_id: jobId,
    display_id: 'IMP-001',
    requested_by: actor,
    plan_id: plan.planId,
    plan_revision: plan.revision,
    plan_state: planState,
    plan_expires_at: plan.expiresAt,
    plan_changed_at: plan.changedAt,
    plan_changed_by_id: plan.changedBy,
    plan_changed_by_name: plan.changedBy
      ? people.get(plan.changedBy)?.display_name
      : null,
  };
  return {
    rows: [
      width === 'wide'
        ? {
            ...row,
            status: 'completed',
            visible: true,
            status_permissions: recorded,
          }
        : row,
    ],
  };
}

/** The plan lock of Execute, as `cc.lock_device_import_plan` answers it from the stored plan. */
function lockAnswer(values) {
  // A test that names one answer keeps it: another revision, an expiry, or a refusal.
  if (lockResult.outcome !== 'locked') return lockResult;
  const [, , , , requestPlanId, revision] = values;
  if (requestPlanId !== plan.planId) return { outcome: 'conflict' };
  // The lock reads the plan row after the global access lock, so a waiter reads the commit before
  // it. An executed plan answers its stored receipts.
  if (planState === 'executed')
    return { outcome: 'executed', plan: { ...plan }, receipts: planReceipts };
  if (planState !== 'open') return { outcome: 'conflict', plan: { ...plan } };
  if (Date.parse(plan.expiresAt) <= testClock())
    return { outcome: 'expired', plan: { ...plan }, expiresAt: plan.expiresAt };
  if (Number(revision) !== plan.revision)
    return { outcome: 'conflict', plan: { ...plan } };
  return { outcome: 'locked', plan: { ...plan } };
}

before(async () => {
  const [
    controllerModule,
    importsServiceModule,
    executeServiceModule,
    executeModule,
    devicesModule,
    authModule,
    guardModule,
    securityModule,
    updatesModule,
    actionsModule,
  ] = await Promise.all([
    import('./device-imports.controller.ts'),
    import('./device-imports.service.ts'),
    import('./device-import-execute.service.ts'),
    import('./device-import-execute.ts'),
    import('./devices.service.ts'),
    import('../auth/auth.service.ts'),
    import('../auth/auth.guard.ts'),
    import('../security.ts'),
    import('./device-updates.ts'),
    import('./device-actions.ts'),
  ]);
  const { DeviceImportsController } = controllerModule;
  const { DeviceImportsService } = importsServiceModule;
  const { DeviceImportExecute } = executeModule;
  const { DeviceImportExecuteService } = executeServiceModule;
  const { DevicesService } = devicesModule;
  const { AuthService } = authModule;
  const { AuthGuard } = guardModule;
  const { ApplicationExceptionFilter, securityHeaders } = securityModule;
  manifestDigest = updatesModule.manifestDigest;
  editPreviewTargets = updatesModule.editPreviewTargets;
  actionManifestDigest = actionsModule.actionManifestDigest;
  actionTargets = actionsModule.actionTargets;

  reset();

  const answer = (text, values) => {
    if (text.includes('cc.lock_device_import_plan'))
      return { rows: [{ result: lockAnswer(values) }] };
    if (text.includes('cc.mark_device_import_changes')) {
      // The mark reads the clock again, so a plan that expires after the lock answers `expired`
      // here (review round 1, R2).
      if (markExpires) {
        nowOffset = 2 * HOUR;
        return {
          rows: [{ result: { outcome: 'expired', expiresAt: plan.expiresAt } }],
        };
      }
      return { rows: [{ result: markAnswer(values) }] };
    }
    if (text.includes('cc.open_device_update_preview'))
      return { rows: [{ result: openAnswer(values) }] };
    if (text.includes('cc.add_device_update_preview_targets')) {
      const [, , , previewId, document] = values;
      const targets = jsonb(document);
      assert.ok(targets.length <= 250, 'One add call carries one page.');
      const preview = previews.get(previewId);
      addedPages.push({ previewId, action: preview.action, page: targets });
      preview.targets.push(...targets);
      return {
        rows: [
          {
            result: {
              outcome: 'added',
              added: targets.length,
              targets: preview.targets.length,
            },
          },
        ],
      };
    }
    if (text.includes('cc.seal_device_update_preview'))
      return { rows: [{ result: sealAnswer(values) }] };
    if (text.includes('cc.read_device_update_preview_manifest_page'))
      return { rows: [{ result: manifestAnswer(values) }] };
    if (text.includes('cc.link_device_import_jobs'))
      return { rows: [{ result: linkAnswer(values) }] };
    if (text.includes('cc.drop_confirmed_preview_targets')) {
      const dropped = jsonb(values[0]);
      assert.ok(
        dropped.length >= 1,
        'One drop names every preview of the plan.',
      );
      return {
        rows: [{ result: { outcome: 'dropped', dropped: dropped.length } }],
      };
    }
    if (text.includes('FROM page p')) return { rows: pageRows(values) };
    if (text.includes("change_type='status' AND status_action='deprovision'"))
      return {
        rows: [
          {
            rows: changes.filter(
              (row) =>
                row.change_type === 'status' &&
                row.status_action === 'deprovision',
            ).length,
          },
        ],
      };
    if (
      text.includes('FROM cc.device_import_changes WHERE job_id=$1') &&
      text.includes('AS conflicts')
    )
      return { rows: [countsAnswer()] };
    if (text.includes('JOIN cc.device_update_jobs u'))
      return {
        rows: createdJobs
          .filter((job) => ids(values[0]).includes(job.jobId))
          .map((job) => ({ job_id: job.jobId, action: job.action })),
      };
    if (text.includes('i.status_permissions'))
      // `statusActions` binds [actor, version, customer, display ID].
      return jobAnswer(values[2], values[3], 'wide');
    if (text.includes('WHERE j.customer_id=$1 AND j.display_id=$2'))
      // Execute binds [customer, display ID, actor, version].
      return jobAnswer(values[0], values[1], 'narrow');
    if (text.includes('FROM cc.application_principals p WHERE p.id=$1')) {
      const person = people.get(values[0]);
      return { rows: person ? [person] : [] };
    }
    throw new Error(`The test answered no statement: ${text}`);
  };

  /** The connection lease of `DatabaseService`: four connections, and a request waits three seconds. */
  const POOL_CAPACITY = 4;
  const connect = () => {
    if (pool.inUse >= POOL_CAPACITY) {
      pool.failures += 1;
      throw new Error('timeout exceeded when trying to connect');
    }
    pool.inUse += 1;
    pool.peak = Math.max(pool.peak, pool.inUse);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      pool.inUse -= 1;
    };
  };

  /** The global access lock of the plan: one transaction holds it until its commit or rollback. */
  const acquirePlanLock = async (client) => {
    while (planLock.owner !== null)
      await new Promise((resolve) => planLock.waiters.push(resolve));
    planLock.owner = client;
  };
  const releasePlanLock = (client) => {
    if (planLock.owner !== client) return;
    planLock.owner = null;
    planLock.waiters.shift()?.();
  };

  const runQuery = async (client, text, values = []) => {
    statements.push({ text, values });
    assertBound(text, values);
    assertJsonDocument(text, values);
    if (text.includes('cc.lock_device_import_plan'))
      await acquirePlanLock(client);
    return answer(text, values);
  };
  const poolClient = { transaction: false };

  /** One transaction that rolls its own writes back, as `DatabaseService.transaction` does. */
  const database = {
    connection: {
      query: async (text, values = []) => {
        const release = connect();
        try {
          return await runQuery(poolClient, text, values);
        } finally {
          release();
        }
      },
    },
    transaction: async (run) => {
      const release = connect();
      const client = { transaction: true };
      client.query = (text, values = []) => runQuery(client, text, values);
      const snapshot = {
        changes: changes.map((row) => ({ ...row })),
        previews: new Map(
          [...previews].map(([id, preview]) => [
            id,
            { ...preview, targets: [...preview.targets] },
          ]),
        ),
        jobs: [...createdJobs],
        planState,
        plan: { ...plan },
      };
      try {
        const value = await run(client);
        transactions.push('commit');
        return value;
      } catch (error) {
        changes = snapshot.changes;
        previews = snapshot.previews;
        createdJobs = snapshot.jobs;
        planState = snapshot.planState;
        plan = snapshot.plan;
        transactions.push('rollback');
        throw error;
      } finally {
        releasePlanLock(client);
        release();
      }
    },
  };

  const storage = {
    storeJsonStreamWithin: async (client, source) => {
      assert.equal(
        client.transaction,
        true,
        'The manifest stages on the Execute transaction, not on a second pool connection.',
      );
      const chunks = [];
      for await (const chunk of source) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      artifacts.push(bytes);
      const staged = {
        artifactId: `artifact-manifest-${artifacts.length}`,
        attemptId: `attempt-manifest-${artifacts.length}`,
        sizeBytes: bytes.length,
        sha256: 'a'.repeat(64),
      };
      return staged;
    },
    discardStaged: async (descriptor) => {
      discards.push(descriptor);
      return true;
    },
  };
  const jobs = {
    dispatchBatches: async (customerId) => {
      dispatches.push(customerId);
      return 1;
    },
  };
  executeService = new DeviceImportExecute(database, storage, jobs, {
    clock: testClock,
    confirm: {
      confirmImportWithin: async (client, request, options) =>
        confirmImportWithinAnswer(client, request, options),
    },
  });
  const devicesService = {
    sync: async () => {
      if (!allowed.has('devices:read'))
        throw new ForbiddenException({ reason: 'forbidden' });
      return connected;
    },
  };
  const auth = {
    authenticate: async () => session,
    recordDeniedRequest: async (correlationId, actorId) => {
      denied.push({ correlationId, actorId });
    },
    authorize: async (_session, action) => {
      checks.push(action);
      if (!allowed.has(action))
        throw new ForbiddenException(
          'This action requires additional permission.',
        );
    },
  };
  const configuration = {
    auth: {
      get publicOrigin() {
        return origin;
      },
    },
  };
  const guard = new AuthGuard(auth, new Reflector(), configuration);

  Reflect.defineMetadata(
    'design:paramtypes',
    [
      DevicesService,
      DeviceImportsService,
      DeviceImportExecuteService,
      AuthService,
    ],
    DeviceImportsController,
  );

  class ImportRoutesModule {}
  Module({
    controllers: [DeviceImportsController],
    providers: [
      { provide: DevicesService, useValue: devicesService },
      {
        provide: DeviceImportsService,
        useValue: new DeviceImportsService(
          database,
          {
            openRead: async () => {
              throw new Error('The execute suite reads no job file.');
            },
            readJson: async () => {
              throw new Error('The execute suite reads no job file.');
            },
            exists: async () => false,
            write: async () => {
              throw new Error('The execute suite writes no job file.');
            },
          },
          {
            create: async () => {
              throw new Error('The execute suite creates no import job.');
            },
            launch: async () => {
              throw new Error('The execute suite launches no import job.');
            },
          },
          {
            importSource: async () => {
              throw new Error('The execute suite uses no Drive import.');
            },
          },
          {
            importReport: async () => {
              throw new Error('The execute suite reads no import report.');
            },
          },
        ),
      },
      {
        provide: DeviceImportExecuteService,
        useValue: executeService,
      },
      { provide: AuthService, useValue: auth },
    ],
  })(ImportRoutesModule);

  const moduleRef = await Test.createTestingModule({
    imports: [ImportRoutesModule],
  })
    .overrideGuard(AuthGuard)
    .useValue(guard)
    .compile();
  app = moduleRef.createNestApplication({ logger: false });
  app.use(securityHeaders);
  app.useGlobalFilters(new ApplicationExceptionFilter());
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address();
  origin = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await app?.close();
});

async function post(path, payload) {
  const response = await fetch(`${origin}${path}`, {
    method: 'POST',
    headers: {
      origin,
      'x-csrf-token': session.csrfToken,
      'content-type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  const text = await response.text();
  let body = text;
  try {
    body = JSON.parse(text);
  } catch {
    // A refusal that carries no JSON stays text.
  }
  return { status: response.status, body };
}

const executePath = '/api/devices/imports/IMP-001/execute';
const execute = (overrides = {}) =>
  post(executePath, {
    planId,
    planRevision: 1,
    typedPhrase: null,
    ...overrides,
  });

const statementsOf = (fragment) =>
  statements.filter((statement) => statement.text.includes(fragment));

test('an execute fills one edit preview, links each change, and answers its receipts', async () => {
  reset();
  const answer = await execute();
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.plan.state, 'executed');
  assert.equal(answer.body.plan.revision, 2);
  assert.equal(answer.body.conflicts, 0);
  assert.equal(answer.body.excluded, 0);
  assert.deepEqual(
    answer.body.receipts.map((one) => one.action),
    ['apply-device-import'],
  );
  assert.equal(answer.body.receipts[0].displayId, 'CHG-001');
  assert.equal(answer.body.receipts[0].deviceCount, 1);
  assert.equal(answer.body.receipts[0].status, 'accepted');
  assert.equal(createdJobs.length, 1, 'One Execute creates one job here.');
  assert.equal(planState, 'executed');
  assert.equal(changes[0].linked_job_id, createdJobs[0].jobId);
  assert.deepEqual(
    transactions,
    ['commit'],
    'Every step runs in one transaction.',
  );
  assert.deepEqual(
    dispatches,
    [customer],
    'The handler dispatches after the commit.',
  );
  // The steps of design section 7 run in order, and the link comes after every confirmation.
  assert.deepEqual(
    statements.map((statement) => {
      if (statement.text.includes('cc.lock_device_import_plan')) return 'lock';
      if (statement.text.includes('cc.mark_device_import_changes'))
        return 'mark';
      if (statement.text.includes('cc.open_device_update_preview'))
        return 'open';
      if (statement.text.includes('cc.add_device_update_preview_targets'))
        return 'add';
      if (statement.text.includes('cc.seal_device_update_preview'))
        return 'seal';
      if (statement.text.includes('cc.link_device_import_jobs')) return 'link';
      if (statement.text.includes('cc.drop_confirmed_preview_targets'))
        return 'drop';
      if (
        statement.text.includes('i.status_permissions') ||
        statement.text.includes('WHERE j.customer_id=$1 AND j.display_id=$2')
      )
        return 'job';
      if (statement.text.includes("status_action='deprovision'"))
        return 'phrase';
      if (statement.text.includes('FROM page p')) return 'page';
      if (statement.text.includes('AS conflicts')) return 'counts';
      if (statement.text.includes('FROM cc.application_principals p WHERE'))
        return 'person';
      if (statement.text.includes('JOIN cc.device_update_jobs u'))
        return 'receipt-actions';
      return 'unmapped';
    }),
    [
      // The route reads the plan of the job, then Execute reads its own plan row.
      'job',
      'job',
      'phrase',
      'lock',
      'page',
      'open',
      'add',
      'seal',
      'link',
      'drop',
      'counts',
      'person',
    ],
  );
  assert.deepEqual(
    checks,
    ['devices:read', 'devices:write', 'devices:bulk-actions'],
    'A plan of field changes rechecks no status permission.',
  );
  // The confirmation stages one job manifest for the one import job (IMP-2 addendum E9).
  assert.equal(artifacts.length, 1);
  const document = JSON.parse(artifacts[0].toString('utf8'));
  assert.deepEqual(document.previews, [...previews.keys()]);
  assert.equal(document.action, 'import-changes');
  assert.equal(document.jobId, createdJobs[0].jobId);
  assert.equal(document.displayId, 'CHG-001');
  assert.equal(document.deviceCount, 1);
  assert.equal(
    statementsOf('cc.read_device_update_preview_manifest_page').length,
    0,
    'A confirmation stages no preview manifest.',
  );
  assert.equal(
    statementsOf('cc.drop_confirmed_preview_targets').length,
    1,
    'One drop removes every preview target of the plan.',
  );
});

test('one conflict device never reaches a job, and the split lands first', async () => {
  reset();
  changes = [
    fieldChange(0, 'dev-a'),
    fieldChange(1, 'dev-b'),
    fieldChange(2, 'dev-c', { current_value: 'Note dev-c' }),
  ];
  devices = new Map([
    ['dev-a', deviceRow('dev-a')],
    // The value changed after validation: not the baseline and not the request.
    ['dev-b', deviceRow('dev-b', { notes: 'Someone else' })],
    // The value already matches the request, so the change needs nothing.
    ['dev-c', deviceRow('dev-c', { notes: 'Note dev-c' })],
  ]);
  const answer = await execute();
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(
    answer.body.conflicts,
    1,
    'One change reads changed-after-validation.',
  );
  assert.equal(answer.body.excluded, 0);
  const conflict = changes.find((row) => row.device_id === 'dev-b');
  assert.equal(conflict.not_run_reason, 'changed-after-validation');
  assert.equal(conflict.linked_job_id, null);
  const unchanged = changes.find((row) => row.device_id === 'dev-c');
  assert.equal(unchanged.not_run_reason, 'no-change-needed');
  assert.equal(unchanged.linked_job_id, null);
  // The preview holds the one eligible device, and no conflict device reaches a job.
  const targets = [...previews.values()].flatMap((preview) => preview.targets);
  assert.deepEqual(ids(targets.map((target) => target.device_id)), ['dev-a']);
  assert.deepEqual(ids(createdJobs.map((job) => job.displayId)), ['CHG-001']);
  assert.equal(createdJobs[0].deviceCount, 1);
  const marked = statementsOf('cc.mark_device_import_changes');
  assert.equal(marked.length, 1, 'One page marks once.');
  assert.deepEqual(
    jsonb(marked[0].values[5]),
    ['dev-b'],
    'The mark names the conflict device.',
  );
  assert.deepEqual(
    jsonb(marked[0].values[6]),
    [{ ordinal: 2, reason: 'no-change-needed' }],
    'The mark names the reason of each change that does not run.',
  );
});

test('a conflict device takes its status change with it', async () => {
  reset();
  changes = [
    fieldChange(0, 'dev-a'),
    fieldChange(1, 'dev-b'),
    statusChange(2, 'dev-b', 'disable'),
  ];
  devices = new Map([
    ['dev-a', deviceRow('dev-a')],
    ['dev-b', deviceRow('dev-b', { notes: 'Someone else' })],
  ]);
  const answer = await execute();
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(
    answer.body.conflicts,
    2,
    'Both changes of the device read as conflicts.',
  );
  assert.equal(
    answer.body.receipts.length,
    1,
    'Only the edit job of dev-a exists.',
  );
  assert.deepEqual(
    changes
      .filter((row) => row.device_id === 'dev-b')
      .map((row) => row.not_run_reason),
    ['changed-after-validation', 'changed-after-validation'],
  );
  assert.deepEqual(
    ids(
      [...previews.values()].flatMap((preview) =>
        preview.targets.map((target) => target.device_id),
      ),
    ),
    ['dev-a'],
    'No preview holds the conflict device.',
  );
});

test('a removed device and an ineligible status change never reach a job', async () => {
  reset();
  changes = [
    fieldChange(0, 'dev-a'),
    fieldChange(1, 'dev-b'),
    statusChange(2, 'dev-b', 'disable'),
    statusChange(3, 'dev-c', 'disable'),
  ];
  devices = new Map([
    ['dev-a', deviceRow('dev-a')],
    ['dev-b', deviceRow('dev-b', { removed_at: at(-HOUR).toISOString() })],
    ['dev-c', deviceRow('dev-c', { status: 'DISABLED' })],
  ]);
  const answer = await execute();
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(
    answer.body.excluded,
    1,
    'The answer counts the status exclusion, and a removal is not one.',
  );
  const removed = changes.filter((row) => row.device_id === 'dev-b');
  for (const row of removed)
    assert.equal(
      row.not_run_reason,
      'removed',
      'A removed device does not run.',
    );
  const ineligible = changes.find((row) => row.device_id === 'dev-c');
  assert.equal(ineligible.not_run_reason, 'device-disabled');
  assert.equal(ineligible.linked_job_id, null);
  assert.equal(answer.body.receipts.length, 1, 'Only the edit job exists.');
  assert.deepEqual(
    ids(
      [...previews.values()].flatMap((preview) =>
        preview.targets.map((target) => target.device_id),
      ),
    ),
    ['dev-a'],
  );
});

test('a plan of 260 devices fills its preview in pages of 250 and keeps the built digest', async () => {
  reset();
  const names = Array.from(
    { length: 260 },
    (_, index) => `dev-${String(index).padStart(3, '0')}`,
  );
  changes = names.map((deviceId, index) => fieldChange(index, deviceId));
  devices = new Map(names.map((deviceId) => [deviceId, deviceRow(deviceId)]));
  const answer = await execute();
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  const pages = addedPages.map((page) => page.page.length);
  assert.deepEqual(pages, [250, 10], 'Each add call carries one page.');
  const editPages = statementsOf('FROM page p');
  assert.equal(editPages.length, 2, 'The plan read takes one page at a time.');
  for (const read of editPages) assert.equal(read.values[2], 250);
  // The digest of the pages equals the digest of the built edit list, built in one call.
  const built = editPreviewTargets(
    names.map((deviceId) => deviceRow(deviceId)),
    names.map((deviceId) => ({
      deviceId,
      field: 'notes',
      mode: 'replace',
      value: `Note ${deviceId}`,
      baselineValue: null,
    })),
  );
  assert.equal(
    sealedDigests.get([...previews.keys()][0]),
    manifestDigest(built),
    'The paged digest equals the built one.',
  );
  assert.equal(
    statementsOf('cc.read_device_update_preview_manifest_page').length,
    0,
    'A confirmation stages no preview manifest.',
  );
  assert.equal(artifacts.length, 1, 'One plan stages one job manifest.');
  assert.equal(JSON.parse(artifacts[0].toString('utf8')).deviceCount, 260);
});

test('a Deprovision plan needs the typed phrase, trimmed and compared exactly', async () => {
  reset();
  changes = [fieldChange(0, 'dev-a'), statusChange(1, 'dev-a', 'deprovision')];
  const wrong = await execute();
  assert.equal(wrong.status, 422, JSON.stringify(wrong.body));
  assert.deepEqual(wrong.body, { reason: 'phrase-mismatch' });
  assert.equal(
    statementsOf('cc.lock_device_import_plan').length,
    0,
    'The phrase comes first.',
  );
  assert.equal(createdJobs.length, 0);

  const partial = await execute({ typedPhrase: 'DEPROVISIO' });
  assert.equal(partial.status, 422, JSON.stringify(partial.body));

  const trimmed = await execute({ typedPhrase: '  DEPROVISION  ' });
  assert.equal(trimmed.status, 200, JSON.stringify(trimmed.body));
  assert.deepEqual(
    trimmed.body.receipts.map((receipt) => receipt.action),
    ['apply-device-import'],
    'One import job holds the field changes and the Deprovision.',
  );
  assert.equal(trimmed.body.receipts[0].deviceCount, 1);
  assert.equal(confirmations.length, 2);
  assert.equal(confirmations[1].phrase, 'DEPROVISION');
  assert.equal(
    [...previews.values()].find((preview) => preview.action === 'deprovision')
      .deprovision_reason,
    'DEPROVISION_REASON_RETIRING_DEVICE',
  );
});

test('a plan without a Deprovision ignores a typed phrase', async () => {
  reset();
  const answer = await execute({ typedPhrase: 'DEPROVISION' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(
    confirmations[0].phrase,
    null,
    'Another action sends no phrase.',
  );
});

test('a status plan fills one preview per action and reason, and links every job once', async () => {
  reset();
  changes = [
    fieldChange(0, 'dev-a'),
    statusChange(1, 'dev-a', 'disable'),
    statusChange(2, 'dev-b', 'deprovision'),
    statusChange(3, 'dev-c', 'deprovision', {
      deprovision_reason: 'DEPROVISION_REASON_UPGRADE_TRANSFER',
    }),
  ];
  devices = new Map([
    ['dev-a', deviceRow('dev-a')],
    ['dev-b', deviceRow('dev-b')],
    ['dev-c', deviceRow('dev-c')],
  ]);
  const answer = await execute({ typedPhrase: 'DEPROVISION' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(
    answer.body.receipts.map((receipt) => receipt.action),
    ['apply-device-import'],
    'One import job holds every preview of the plan.',
  );
  assert.equal(answer.body.receipts[0].deviceCount, 3);
  assert.deepEqual(
    [...previews.values()].map((preview) => [
      preview.action,
      preview.deprovision_reason,
    ]),
    [
      ['annotated-location', null],
      ['disable', null],
      ['deprovision', 'DEPROVISION_REASON_RETIRING_DEVICE'],
      ['deprovision', 'DEPROVISION_REASON_UPGRADE_TRANSFER'],
    ],
  );
  const link = statementsOf('cc.link_device_import_jobs')[0];
  // The link takes every preview once, in the preview key order (IMP-2 addendum E7).
  assert.deepEqual(
    jsonb(link.values[5]),
    [...previews.values()]
      .sort((left, right) => {
        const leftKey = `${left.action}\u0000${left.deprovision_reason ?? ''}`;
        const rightKey = `${right.action}\u0000${right.deprovision_reason ?? ''}`;
        return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
      })
      .map((preview) => preview.preview_id),
    'The link takes every preview once, in preview key order.',
  );
  assert.equal(
    jsonb(link.values[5]).length,
    4,
    'The plan links four previews of the seven that it may hold.',
  );
  // The status digest of each preview covers its action, its reason, and its eligible devices.
  const disable = [...previews.values()].find(
    (preview) => preview.action === 'disable',
  );
  assert.equal(
    sealedDigests.get(disable.preview_id),
    actionManifestDigest(
      'disable',
      actionTargets([deviceRow('dev-a')], 'disable'),
    ),
    'The status digest equals the built one.',
  );
});

test('one confirmation covers every preview and answers one job', async () => {
  reset();
  changes = [
    fieldChange(0, 'dev-a'),
    statusChange(1, 'dev-b', 'disable'),
    statusChange(2, 'dev-c', 'disable'),
  ];
  devices = new Map(
    ['dev-a', 'dev-b', 'dev-c'].map((deviceId) => [
      deviceId,
      deviceRow(deviceId),
    ]),
  );
  const answer = await execute();
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(createdJobs.length, 1, 'One Execute creates one import job.');
  assert.equal(answer.body.receipts.length, 1);
  assert.equal(answer.body.receipts[0].deviceCount, 3);
  assert.equal(
    confirmations.length,
    2,
    'Every preview of the plan confirms the one job.',
  );
  const link = statementsOf('cc.link_device_import_jobs')[0];
  assert.equal(jsonb(link.values[5]).length, 2, 'Both previews link.');
  for (const preview of previews.values())
    assert.equal(
      preview.job,
      createdJobs[0],
      'Every preview holds the one job.',
    );
  assert.equal(
    planState,
    'executed',
    'The link still marks the plan executed.',
  );
});

test('an executed plan answers 200 with its stored receipts and creates no job', async () => {
  reset();
  const job = {
    jobId: '77777777-7777-4777-8777-777777777777',
    displayId: 'UPD-004',
    action: 'annotated-location',
    deviceCount: 2,
    customerId: customer,
  };
  createdJobs = [job];
  changes = [
    fieldChange(0, 'dev-a', {
      linked_job_id: job.jobId,
      operation_number: 1,
    }),
    fieldChange(1, 'dev-b', {
      not_run_reason: 'changed-after-validation',
    }),
  ];
  lockResult = {
    outcome: 'executed',
    plan: sqlPlan({ revision: 2, state: 'executed', changedBy: actor }),
    receipts: [storedReceipt(job)],
  };
  const answer = await execute();
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(answer.body.receipts, [
    {
      jobId: job.jobId,
      displayId: 'UPD-004',
      action: 'apply-device-import',
      status: 'accepted',
      deviceCount: 2,
    },
  ]);
  assert.equal(answer.body.plan.state, 'executed');
  assert.equal(answer.body.conflicts, 1);
  assert.equal(createdJobs.length, 1, 'A repeat creates no second job.');
  assert.equal(statementsOf('cc.add_device_update_preview_targets').length, 0);
  assert.equal(
    confirmations.length,
    0,
    'An executed repeat confirms nothing new.',
  );
  assert.equal(statementsOf('cc.link_device_import_jobs').length, 0);
  assert.deepEqual(dispatches, [], 'A repeat dispatches nothing new.');
});

test('another plan revision answers 409 and an expired plan answers 410', async () => {
  reset();
  lockResult = { outcome: 'conflict', plan: sqlPlan({ revision: 3 }) };
  const conflict = await execute();
  assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
  assert.equal(conflict.body.reason, 'plan-conflict');
  assert.equal(conflict.body.plan.revision, 3);
  assert.equal(conflict.body.plan.changedBy, null);
  assert.equal(createdJobs.length, 0);

  reset();
  const expiresAt = at(-1).toISOString();
  lockResult = { outcome: 'expired', plan: sqlPlan({ expiresAt }), expiresAt };
  const expired = await execute();
  assert.equal(expired.status, 410, JSON.stringify(expired.body));
  assert.equal(expired.body.reason, 'plan-expired');
  assert.equal(expired.body.plan.state, 'expired');
  assert.equal(expired.body.plan.expiresAt, expiresAt);
  assert.equal(createdJobs.length, 0);
});

test('a cancelled plan answers 409 and no plan answers the same conflict', async () => {
  reset();
  lockResult = {
    outcome: 'conflict',
    plan: sqlPlan({ revision: 4, state: 'cancelled' }),
  };
  const answer = await execute();
  assert.equal(answer.status, 409, JSON.stringify(answer.body));
  assert.equal(answer.body.reason, 'plan-conflict');
  assert.equal(answer.body.plan.state, 'cancelled');
});

test('a plan with no change left answers 409 nothing-to-run and stays open', async () => {
  reset();
  changes = [fieldChange(0, 'dev-a')];
  devices = new Map([
    ['dev-a', deviceRow('dev-a', { removed_at: at(-HOUR).toISOString() })],
  ]);
  const answer = await execute();
  assert.equal(answer.status, 409, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, { reason: 'nothing-to-run' });
  assert.equal(planState, 'open', 'The plan stays open.');
  assert.deepEqual(transactions, ['rollback']);
  assert.equal(createdJobs.length, 0);
  assert.equal(statementsOf('cc.link_device_import_jobs').length, 0);
  assert.equal(dispatches.length, 0);
  assert.equal(
    changes[0].not_run_reason,
    null,
    'A refused Execute stores no reason.',
  );
});

test('a refused link rolls back every job of the plan', async () => {
  reset();
  changes = [fieldChange(0, 'dev-a'), statusChange(1, 'dev-a', 'disable')];
  linkRefuses = true;
  const answer = await execute();
  assert.equal(answer.status, 503, 'A refused link answers no success.');
  assert.deepEqual(transactions, ['rollback'], 'One transaction rolls back.');
  assert.equal(createdJobs.length, 0, 'No job survives the refusal.');
  assert.equal(planState, 'open');
  assert.equal(changes[0].linked_job_id, null);
  assert.equal(dispatches.length, 0);
  assert.deepEqual(
    discards.map((one) => one.artifactId),
    ['artifact-job-1'],
    'The store removes the one job manifest file that rolled back.',
  );
});

test('the route rechecks each status permission that the plan recorded', async () => {
  reset({ recordedStatuses: ['disable', 'deprovision'] });
  allowed = new Set([
    'devices:read',
    'devices:write',
    'devices:bulk-actions',
    'devices:status',
  ]);
  const answer = await execute({ typedPhrase: 'DEPROVISION' });
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.deepEqual(checks, [
    'devices:read',
    'devices:write',
    'devices:bulk-actions',
    'devices:status',
    'devices:deprovision',
  ]);
  assert.equal(
    statementsOf('cc.lock_device_import_plan').length,
    0,
    'A refusal never locks.',
  );
  assert.equal(createdJobs.length, 0);
});

test('the route asks for the three import actions before it reads the plan', async () => {
  reset({ actions: ['devices:read', 'devices:bulk-actions'] });
  const answer = await execute();
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.deepEqual(checks, ['devices:read', 'devices:write']);
  assert.equal(statements.length, 0);
});

test('another customer reads 404 and Execute accepts the requester only', async () => {
  reset();
  devices = new Map();
  const foreign = await post('/api/devices/imports/EXP-001/execute', {
    planId,
    planRevision: 1,
    typedPhrase: null,
  });
  assert.equal(foreign.status, 404, JSON.stringify(foreign.body));

  jobVisible = false;
  const invisible = await execute();
  assert.equal(invisible.status, 404, JSON.stringify(invisible.body));
  assert.deepEqual(invisible.body, { reason: 'job-not-found' });
  assert.equal(createdJobs.length, 0);

  // The lock answers not-found for a job that another person requested.
  reset();
  lockResult = { outcome: 'not-found' };
  const other = await execute();
  assert.equal(other.status, 404, JSON.stringify(other.body));
});

test('an invalid execute body answers 400 before any person check', async () => {
  reset();
  for (const body of [
    { planId: 'not-a-uuid', planRevision: 1, typedPhrase: null },
    { planId, planRevision: 0, typedPhrase: null },
    { planId, planRevision: 1 },
    { planId, planRevision: 1, typedPhrase: null, extra: true },
  ]) {
    const answer = await post(executePath, body);
    assert.equal(
      answer.status,
      400,
      `${JSON.stringify(body)}: ${JSON.stringify(answer.body)}`,
    );
  }
  assert.deepEqual(checks, []);
  assert.equal(statements.length, 0);
});

test('no call of Execute passes more than one page', async () => {
  reset();
  const names = Array.from(
    { length: 600 },
    (_, index) => `dev-${String(index).padStart(3, '0')}`,
  );
  changes = names.map((deviceId, index) => fieldChange(index, deviceId));
  devices = new Map(names.map((deviceId) => [deviceId, deviceRow(deviceId)]));
  const answer = await execute();
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  for (const page of addedPages)
    assert.ok(
      page.page.length <= 250,
      `An add call carries ${page.page.length} targets.`,
    );
  for (const statement of statementsOf('cc.mark_device_import_changes')) {
    assert.ok(
      jsonb(statement.values[5]).length <= 250,
      'A mark call names 250 devices.',
    );
    assert.ok(
      jsonb(statement.values[6]).length <= 250,
      'A mark call names 250 reasons.',
    );
  }
  const reads = statementsOf('FROM page p');
  assert.ok(reads.length >= 3, 'The plan read takes one page at a time.');
  assert.equal(
    statementsOf('cc.read_device_update_preview_manifest_page').length,
    0,
    'A confirmation stages no preview manifest.',
  );
  const link = statementsOf('cc.link_device_import_jobs')[0];
  assert.ok(
    jsonb(link.values[5]).length <= 7,
    'A link call names seven previews at most.',
  );
  const document = JSON.parse(artifacts[0].toString('utf8'));
  assert.equal(document.deviceCount, 600);
});

test('the link binds its previews and its reasons as JSON documents', async () => {
  reset();
  changes = [fieldChange(0, 'dev-a'), statusChange(1, 'dev-a', 'disable')];
  const answer = await execute();
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  const link = statementsOf('cc.link_device_import_jobs')[0];
  // `pg` sends a JavaScript array as a PostgreSQL array, and `$6::jsonb` rejects that with 22P02.
  // The double rejects a native array the same way, so this run fails when either argument is one.
  assert.equal(
    typeof link.values[5],
    'string',
    'The preview IDs are one JSON document.',
  );
  assert.equal(
    typeof link.values[6],
    'string',
    'The not-run reasons are one JSON document.',
  );
  assert.deepEqual(
    jsonb(link.values[5]),
    [...previews.values()]
      .sort((left, right) => {
        const leftKey = `${left.action}\u0000${left.deprovision_reason ?? ''}`;
        const rightKey = `${right.action}\u0000${right.deprovision_reason ?? ''}`;
        return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
      })
      .map((preview) => preview.preview_id),
  );
  assert.deepEqual(jsonb(link.values[6]), []);
  assert.equal(createdJobs.length, 1, 'Both previews link to one job.');
});

test('a plan that expires during a mark answers 410 and rolls back every preview', async () => {
  reset();
  // A row that needs no change makes the mark run before any preview opens.
  changes = [fieldChange(0, 'dev-a', { current_value: 'Note dev-a' })];
  devices = new Map([['dev-a', deviceRow('dev-a', { notes: 'Note dev-a' })]]);
  plan = sqlPlan({ expiresAt: at(60_000).toISOString() });
  // The lock reads the plan before its expiry. The mark reads the clock again, past it.
  markExpires = true;
  const answer = await execute();
  assert.equal(answer.status, 410, JSON.stringify(answer.body));
  assert.equal(answer.body.reason, 'plan-expired');
  assert.equal(answer.body.plan.state, 'expired');
  assert.equal(answer.body.plan.expiresAt, plan.expiresAt);
  assert.deepEqual(transactions, ['rollback'], 'The refusal rolls back.');
  assert.equal(createdJobs.length, 0);
  assert.equal(planState, 'open');
  assert.equal(confirmations.length, 0, 'An expired plan confirms no preview.');
  assert.deepEqual(dispatches, []);
});

test('four replays of an executed plan answer the receipts on four pool connections', async () => {
  reset();
  const job = {
    jobId: '77777777-7777-4777-8777-777777777777',
    displayId: 'UPD-004',
    action: 'annotated-location',
    deviceCount: 2,
    customerId: customer,
  };
  createdJobs = [job];
  planReceipts = [storedReceipt(job)];
  planState = 'executed';
  plan = sqlPlan({ revision: 2, state: 'executed', changedBy: actor });
  changes = [
    fieldChange(0, 'dev-a', {
      linked_job_id: job.jobId,
      operation_number: 1,
    }),
  ];
  const answers = await Promise.all(
    Array.from({ length: 4 }, () =>
      executeService.execute(
        session,
        connected,
        'IMP-001',
        { planId, planRevision: 1, typedPhrase: null },
        'correlation-1',
      ),
    ),
  );
  for (const answer of answers) {
    assert.equal(answer.plan.state, 'executed');
    assert.deepEqual(
      answer.receipts.map((one) => one.jobId),
      [job.jobId],
      'Every replay answers the stored receipts.',
    );
  }
  assert.equal(
    pool.peak,
    4,
    'Four Execute transactions hold the four configured connections at once.',
  );
  assert.equal(
    pool.failures,
    0,
    'No Execute waits for a connection that its own lock holder needs.',
  );
  assert.equal(createdJobs.length, 1, 'A replay creates no job.');
  assert.equal(statementsOf('cc.link_device_import_jobs').length, 0);
});

test('four Executes of one open plan create one import job on four pool connections', async () => {
  reset();
  const answers = await Promise.all(
    Array.from({ length: 4 }, () =>
      executeService.execute(
        session,
        connected,
        'IMP-001',
        { planId, planRevision: 1, typedPhrase: null },
        'correlation-1',
      ),
    ),
  );
  for (const answer of answers) {
    assert.equal(answer.plan.state, 'executed');
    assert.deepEqual(
      answer.receipts.map((one) => one.action),
      ['apply-device-import'],
      'Every replay answers the one receipt of the one execution.',
    );
  }
  assert.equal(
    createdJobs.length,
    1,
    'One Execute creates the jobs of the plan.',
  );
  assert.equal(
    statementsOf('cc.link_device_import_jobs').length,
    1,
    'One Execute links the plan.',
  );
  assert.equal(
    pool.peak,
    4,
    'Four Execute transactions hold the four configured connections at once.',
  );
  assert.equal(
    pool.failures,
    0,
    'No Execute waits for a connection that its own lock holder needs.',
  );
  assert.deepEqual(dispatches, [customer], 'Only the executor dispatches.');
});
