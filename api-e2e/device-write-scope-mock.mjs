import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import https from 'node:https';
import { mkdir, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createApi,
  createJobSettings,
  createMock,
  createSessions,
} from './device-write-attacks.mjs';

/** The partial method that the mock fault rules count and hold. */
const PATCH_METHOD = 'directory.chromeosdevices.patch';
const COUNTER_COUNT = 1_000_000;
const HOLD_MS = 7000;
const TERMINAL = new Set([
  'completed',
  'completed-with-errors',
  'failed',
  'needs-review',
  'cancelled',
]);

function parseJson(text, label) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label} did not answer JSON: ${text.slice(0, 500)}`);
  }
}

function cookieValue(headers, name) {
  const entries = headers['set-cookie'] ?? [];
  const match = entries.find((entry) => entry.startsWith(`${name}=`));
  return match === undefined ? null : match.split(';')[0];
}

async function waitUntil(
  label,
  read,
  { timeout = 60_000, interval = 250 } = {},
) {
  const deadline = Date.now() + timeout;
  let last;
  let error;
  for (;;) {
    try {
      last = await read();
      error = undefined;
      if (last) return last;
    } catch (caught) {
      error = caught;
    }
    if (Date.now() >= deadline) {
      const detail = error === undefined ? '' : ` Last error: ${error.message}`;
      throw new Error(`${label} did not happen within ${timeout} ms.${detail}`);
    }
    await delay(interval);
  }
}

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

function mockGoogleGet({ mock, host, path, token }) {
  return new Promise((resolve, reject) => {
    const request = https.request(
      {
        host,
        port: mock.googlePort,
        path,
        method: 'GET',
        ca: mock.ca,
        servername: host,
        lookup: (_name, _options, done) =>
          done(null, [{ address: '127.0.0.1', family: 4 }]),
        headers: {
          host,
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        timeout: 20_000,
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
    request.end();
  });
}

async function mockDevice({ mock, token, customer, deviceId }) {
  const answer = await mockGoogleGet({
    mock,
    host: 'admin.googleapis.com',
    path: `/admin/directory/v1/customer/${encodeURIComponent(customer)}/devices/chromeos/${encodeURIComponent(deviceId)}`,
    token,
  });
  assert.equal(answer.status, 200, answer.text);
  return JSON.parse(answer.text);
}

const trimPath = (path) => (path.length > 1 ? path.replace(/\/+$/, '') : path);

function isAncestor(candidate, path) {
  const a = trimPath(candidate);
  const b = trimPath(path);
  if (a === b) return true;
  if (a === '/') return true;
  return b.startsWith(`${a}/`);
}

/**
 * OU access S2-B5 scenario case 6 on the mock.
 *
 * Two real write jobs run as the Building Technician identity through the production preview,
 * confirm, worker, and job route. In each run a seven second hang holds the first PATCH while the
 * administrator saves an access change: the collection loses the second OrgUnit in run A, and the
 * role loses Device Write in run B. The access save must commit before the last batch is claimed.
 * The worker skips the out-of-scope items without a PATCH and reports exact counts and reasons.
 */
export async function qualifyDeviceWriteScopeOnMock({
  migrator,
  mock,
  request,
  ca,
  publicOrigin,
  customer,
  writeScope,
}) {
  const runId = randomUUID();
  const record = {
    runId,
    startedAt: new Date().toISOString(),
    orgUnits: [],
    devices: [],
    runs: [],
    accessSaveCommits: [],
    final: {},
  };
  const results = [];
  const faults = createMock({ mock });
  const sessions = createSessions({ request, ca, publicOrigin });
  const api = createApi({ request, ca, publicOrigin, sessions });
  const admin = await sessions.signIn('administrator');
  const settings = createJobSettings({ api, session: admin, customer });

  let collection = null;
  let role = null;
  let assignmentId = null;
  let savedSettings = null;
  let initialSettings = null;
  let techLee = null;
  let completed = false;
  let mockAccessToken = null;

  const row = async (text, values = []) => {
    const result = await migrator.query(text, values);
    return result.rows[0];
  };

  const batchesOf = async (jobId) =>
    (
      await migrator.query(
        `WITH latest AS (
           SELECT execution_id FROM cc.job_executions
           WHERE job_id=$1 ORDER BY number DESC LIMIT 1
         )
         SELECT b.batch,b.status,b.item_count,b.success_count,b.failure_count,
           b.skipped_count,b.send_count,b.started_at,b.finished_at
         FROM latest l
         JOIN cc.job_execution_batches b
           ON b.execution_id=l.execution_id AND b.step_name='updateApiData'
         ORDER BY b.batch`,
        [jobId],
      )
    ).rows;

  const executionOf = async (jobId) =>
    row(
      `SELECT e.execution_id,e.status,e.success_count,e.failure_count,
         e.skipped_count,e.failure,e.started_at,e.finished_at
       FROM cc.job_executions e
       WHERE e.job_id=$1 ORDER BY e.number DESC LIMIT 1`,
      [jobId],
    );

  const findPrincipal = async (identity) => {
    const page = await api.json(
      admin,
      '/api/platform-users?offset=0&limit=100',
    );
    return page.items.find((one) => one.subject === identity) ?? null;
  };

  const inviteTechLee = async () => {
    let principal = await findPrincipal('tech-lee');
    if (principal) return principal;
    const created = await api.json(
      admin,
      '/api/auth/invitations',
      {
        method: 'POST',
        body: {
          label: 'S2-B5 scenario technician',
          expectedSubject: 'tech-lee',
          expiresInHours: 1,
          grants: [],
        },
      },
      [201],
    );
    const token = new URL(created.url).hash.slice(1);
    const redeemed = await request(
      `${publicOrigin}/api/auth/invitations/redeem`,
      {
        ca,
        method: 'POST',
        body: { token },
        headers: { origin: publicOrigin },
      },
    );
    assert.ok([200, 201].includes(redeemed.status), redeemed.text);
    const login = cookieValue(redeemed.headers, '__Host-cc-login');
    const authorize = new URL(
      parseJson(redeemed.text, 'The redeem answer').url,
    );
    authorize.searchParams.set('review_identity', 'tech-lee');
    const granted = await request(authorize, { ca, cookie: login });
    assert.equal(granted.status, 303, granted.text);
    const finish = await request(
      new URL(granted.headers.location, publicOrigin),
      { ca, cookie: login },
    );
    assert.equal(finish.status, 303, finish.text);
    const invitations = await api.json(admin, '/api/auth/invitations');
    const invitation = invitations.find((one) => one.id === created.id);
    assert.ok(invitation, 'The invitation is missing from the list.');
    await api.json(
      admin,
      `/api/auth/invitations/${created.id}/confirm`,
      {
        method: 'POST',
        body: { version: invitation.version, subject: 'tech-lee' },
      },
      [200, 201],
    );
    principal = await findPrincipal('tech-lee');
    assert.ok(principal, 'The platform user tech-lee is missing.');
    return principal;
  };

  const entriesOf = (units) =>
    units.map((unit) => ({
      orgUnitId: unit.orgUnitId,
      includeDescendants: true,
    }));

  const selectDevices = (session, devices) => {
    const tabId = randomUUID();
    return api
      .json(session, '/api/devices/selection/ops', {
        method: 'POST',
        body: {
          gridId: 'devices',
          tabId,
          ops: [{ op: 'select', ids: devices }],
        },
      })
      .then(() => tabId);
  };

  const previewUpdate = async (session, devices, value) => {
    const tabId = await selectDevices(session, devices);
    const prepared = await api.json(
      session,
      '/api/devices/updates/previews',
      {
        method: 'POST',
        body: {
          gridId: 'devices',
          tabId,
          changes: [{ field: 'annotatedLocation', mode: 'replace', value }],
        },
      },
      [201],
    );
    assert.equal(
      prepared.eligible,
      devices.length,
      `The preview holds ${prepared.eligible} eligible devices, not ${devices.length}.`,
    );
    const receipt = await api.json(
      session,
      `/api/devices/updates/previews/${prepared.previewId}/confirm`,
      {
        method: 'POST',
        body: { manifestDigest: prepared.manifestDigest, acknowledged: true },
      },
      [200, 201],
    );
    return { prepared, receipt };
  };

  const runScenario = async ({ label, devices, value, saveDuringHold }) => {
    await faults.clearFaults();
    const before = [];
    for (const deviceId of devices)
      before.push(
        await mockDevice({ mock, token: mockAccessToken, customer, deviceId }),
      );
    await faults.addCounter();
    const hold = await faults.addFault({
      kind: 'hang',
      method: PATCH_METHOD,
      ms: HOLD_MS,
      count: 1,
    });
    const patchesBefore = await faults.patchCount();
    const { prepared, receipt } = await previewUpdate(techLee, devices, value);
    const run = {
      label,
      value,
      previewId: prepared.previewId,
      jobId: receipt.jobId,
      displayId: receipt.displayId,
      patchesBefore,
    };
    const first = await waitUntil(
      `${label}: the first batch was not claimed`,
      async () =>
        (await batchesOf(receipt.jobId)).find(
          (one) => one.started_at !== null && one.started_at !== undefined,
        ) ?? null,
      { timeout: 180_000, interval: 250 },
    );
    assert.equal(
      Number(first.batch),
      0,
      `${label}: the first batch was not batch 0.`,
    );
    await faults.waitRemaining(hold.id, 0, 60_000);
    const saveStartedAt = new Date();
    const save = await saveDuringHold();
    const saveEndedAt = new Date();
    run.save = {
      status: save.status,
      requestedAt: saveStartedAt.toISOString(),
      answeredAt: saveEndedAt.toISOString(),
      durationMs: saveEndedAt.getTime() - saveStartedAt.getTime(),
    };
    assert.equal(
      save.status,
      200,
      `${label}: the access save answered ${save.status}: ${save.text}`,
    );
    const atSave = await batchesOf(receipt.jobId);
    const lastAtSave = atSave.find((one) => Number(one.batch) === 2);
    assert.ok(lastAtSave, `${label}: batch 2 is missing.`);
    run.save.lastBatchClaimedAtAtSave =
      lastAtSave.started_at === null ? null : lastAtSave.started_at;
    assert.equal(
      lastAtSave.started_at,
      null,
      `${label}: the last batch was claimed before the save committed.`,
    );
    const execution = await waitUntil(
      `${label}: the job execution did not end`,
      async () => {
        const latest = await executionOf(receipt.jobId);
        return latest && TERMINAL.has(latest.status) ? latest : null;
      },
      { timeout: 600_000, interval: 500 },
    );
    const patchesAfter = await faults.patchCount();
    const job = await api.json(
      techLee,
      `/api/jobs/${encodeURIComponent(receipt.displayId)}`,
    );
    const operations = await api.json(
      techLee,
      `/api/jobs/${encodeURIComponent(receipt.displayId)}/operations?limit=1000`,
    );
    const after = [];
    for (const deviceId of devices)
      after.push(
        await mockDevice({ mock, token: mockAccessToken, customer, deviceId }),
      );
    run.batchesAtSave = atSave;
    run.batches = await batchesOf(receipt.jobId);
    run.execution = execution;
    run.job = { status: job.status, progress: job.progress };
    run.operations = operations.operations.map((one) => ({
      deviceId: one.deviceId,
      outcome: one.outcome,
      outcomeReason: one.outcomeReason,
    }));
    run.patchesAfter = patchesAfter;
    run.patchDelta = patchesAfter - patchesBefore;
    run.mock = devices.map((deviceId, index) => ({
      deviceId,
      before: before[index].annotatedLocation ?? null,
      after: after[index].annotatedLocation ?? null,
    }));
    record.runs.push(run);
    return { run, job, operations, execution, before, after };
  };

  const checkRun = ({ run, job, operations, execution, expected }) => {
    assert.equal(
      job.status,
      'completed-with-errors',
      `${run.label}: the job ended ${job.status}.`,
    );
    assert.equal(
      job.progress.succeeded,
      expected.succeeded,
      `${run.label}: succeeded count.`,
    );
    assert.equal(
      job.progress.skipped,
      expected.skipped,
      `${run.label}: skipped count.`,
    );
    assert.equal(job.progress.failed, 0, `${run.label}: failed count.`);
    assert.equal(
      Number(execution.skipped_count),
      expected.skipped,
      `${run.label}: execution skipped_count.`,
    );
    assert.equal(
      operations.operations.length,
      3,
      `${run.label}: operations count.`,
    );
    const skipped = operations.operations.filter(
      (one) => one.outcome === 'skipped',
    );
    assert.equal(
      skipped.length,
      expected.skipped,
      `${run.label}: skipped rows.`,
    );
    for (const operation of skipped)
      assert.equal(
        operation.outcomeReason,
        'permission-changed',
        `${run.label}: skipped item reason.`,
      );
    assert.deepEqual(
      skipped.map((one) => one.deviceId).sort(),
      expected.skippedDevices.slice().sort(),
      `${run.label}: skipped device list.`,
    );
    assert.equal(
      run.patchDelta,
      expected.sentDevices.length,
      `${run.label}: mock PATCH count.`,
    );
    for (const batch of run.batches) {
      if (Number(batch.skipped_count) > 0)
        assert.equal(
          Number(batch.send_count),
          0,
          `${run.label}: skipped batch ${batch.batch} sent a request.`,
        );
    }
    for (const device of run.mock) {
      if (expected.sentDevices.includes(device.deviceId))
        assert.equal(
          device.after,
          run.value,
          `${run.label}: sent device ${device.deviceId} was not patched.`,
        );
      else
        assert.equal(
          device.after,
          device.before,
          `${run.label}: skipped device ${device.deviceId} changed in the mock.`,
        );
    }
  };

  try {
    const units = (await api.json(admin, '/api/access/org-units')).units;
    const byPath = new Map(
      units.map((unit) => [trimPath(unit.orgUnitPath), unit]),
    );
    const unitOfPath = (rawPath) => {
      const path = trimPath(rawPath);
      const exact = byPath.get(path);
      if (exact) return exact;
      return (
        units
          .filter((unit) => isAncestor(unit.orgUnitPath, path))
          .sort(
            (a, b) =>
              trimPath(b.orgUnitPath).length - trimPath(a.orgUnitPath).length,
          )[0] ?? null
      );
    };
    const inventory = (
      await migrator.query(
        `SELECT device_id,org_unit_path
         FROM cc.devices
         WHERE customer_id=$1 AND removed_at IS NULL AND status='ACTIVE'
         ORDER BY device_id DESC`,
        [customer],
      )
    ).rows;
    let chosen = null;
    for (
      let index = 0;
      index < inventory.length && chosen === null;
      index += 1
    ) {
      const candidate = inventory[index];
      const second = unitOfPath(candidate.org_unit_path);
      if (!second) continue;
      const groups = new Map();
      for (const lower of inventory.slice(index + 1)) {
        const first = unitOfPath(lower.org_unit_path);
        if (!first) continue;
        if (
          isAncestor(first.orgUnitPath, second.orgUnitPath) ||
          isAncestor(second.orgUnitPath, first.orgUnitPath)
        )
          continue;
        const group = groups.get(first.orgUnitId) ?? {
          unit: first,
          rows: [],
        };
        group.rows.push(lower);
        groups.set(first.orgUnitId, group);
      }
      for (const group of groups.values()) {
        if (group.rows.length < 2) continue;
        const devices = [
          group.rows[1].device_id,
          group.rows[0].device_id,
          candidate.device_id,
        ];
        chosen = { first: group.unit, second, devices };
        break;
      }
    }
    assert.ok(
      chosen,
      'The mock inventory holds no three ACTIVE devices in two separate OrgUnits.',
    );
    record.orgUnits = [
      {
        role: 'first',
        orgUnitId: chosen.first.orgUnitId,
        orgUnitPath: chosen.first.orgUnitPath,
      },
      {
        role: 'second',
        orgUnitId: chosen.second.orgUnitId,
        orgUnitPath: chosen.second.orgUnitPath,
      },
    ];
    record.devices = chosen.devices;

    const principal = await inviteTechLee();
    const roleName = `S2B5 role ${runId.slice(0, 8)}`;
    const collectionName = `S2B5 collection ${runId.slice(0, 8)}`;
    role = (
      await api.json(
        admin,
        '/api/access/roles',
        {
          method: 'POST',
          body: {
            name: roleName,
            permissions: [
              'devices:read',
              'devices:bulk-actions',
              'devices:write',
            ],
          },
        },
        [201],
      )
    ).role;
    collection = (
      await api.json(
        admin,
        '/api/access/collections',
        {
          method: 'POST',
          body: {
            name: collectionName,
            entries: entriesOf([chosen.first, chosen.second]),
          },
        },
        [201],
      )
    ).collection;
    assignmentId = (
      await api.json(
        admin,
        '/api/access/assignments',
        {
          method: 'POST',
          body: {
            principalId: principal.id,
            roleId: role.roleId,
            collectionId: collection.collectionId,
          },
        },
        [201],
      )
    ).assignment.assignmentId;
    record.principal = {
      subject: 'tech-lee',
      id: principal.id,
      assignmentId,
      roleId: role.roleId,
      collectionId: collection.collectionId,
    };

    initialSettings = await settings.read();
    savedSettings = settings.snapshot(initialSettings);
    await settings.save(initialSettings, {
      ...initialSettings.effective,
      batchConcurrency: 1,
      jobBatchSize: 1,
    });
    const settingsAfterSave = await settings.read();
    assert.equal(settingsAfterSave.effective.batchConcurrency, 1);
    assert.equal(settingsAfterSave.effective.jobBatchSize, 1);
    record.settings = {
      batchConcurrency: settingsAfterSave.effective.batchConcurrency,
      jobBatchSize: settingsAfterSave.effective.jobBatchSize,
    };

    mockAccessToken = await mockToken(mock, writeScope);
    techLee = await sessions.signIn('tech-lee');
    assert.equal(
      techLee.identityId,
      principal.id,
      'tech-lee signed in as another principal.',
    );
    const devices = chosen.devices;

    // Run A: the administrator removes the second OrgUnit while the first PATCH is held.
    const valueA = `S2B5 run A ${runId.slice(0, 8)}`;
    const runA = await runScenario({
      label: 'run A',
      devices,
      value: valueA,
      saveDuringHold: async () => {
        const response = await api.call(
          admin,
          `/api/access/collections/${collection.collectionId}`,
          {
            method: 'POST',
            body: {
              expectedRevision: collection.revision,
              name: collectionName,
              entries: entriesOf([chosen.first]),
            },
          },
        );
        if (response.status === 200)
          collection = parseJson(
            response.text,
            'The collection save',
          ).collection;
        return response;
      },
    });
    record.accessSaveCommits.push({
      run: 'run A',
      kind: 'collection',
      status: 200,
      revision: collection.revision,
      requestedAt: runA.run.save.requestedAt,
      answeredAt: runA.run.save.answeredAt,
      durationMs: runA.run.save.durationMs,
      lastBatchClaimedAtAtSave: runA.run.save.lastBatchClaimedAtAtSave,
      committedBeforeLastBatch: runA.run.save.lastBatchClaimedAtAtSave === null,
    });
    checkRun({
      ...runA,
      expected: {
        succeeded: 2,
        skipped: 1,
        skippedDevices: [devices[2]],
        sentDevices: [devices[0], devices[1]],
      },
    });
    results.push(
      'S2-B5 scenario case 6 run A: the collection save commits before the last batch is claimed, and the job ends with 2 succeeded, 1 skipped, and 0 failed: pass',
    );

    // Run B: restore the collection, then remove Device Write while the first PATCH is held.
    const restored = await api.call(
      admin,
      `/api/access/collections/${collection.collectionId}`,
      {
        method: 'POST',
        body: {
          expectedRevision: collection.revision,
          name: collectionName,
          entries: entriesOf([chosen.first, chosen.second]),
        },
      },
    );
    assert.equal(restored.status, 200, restored.text);
    collection = parseJson(restored.text, 'The collection restore').collection;
    techLee = await sessions.signIn('tech-lee');
    const valueB = `S2B5 run B ${runId.slice(0, 8)}`;
    const runB = await runScenario({
      label: 'run B',
      devices,
      value: valueB,
      saveDuringHold: async () => {
        const response = await api.call(
          admin,
          `/api/access/roles/${role.roleId}`,
          {
            method: 'POST',
            body: {
              expectedRevision: role.revision,
              name: roleName,
              permissions: ['devices:read', 'devices:bulk-actions'],
            },
          },
        );
        if (response.status === 200)
          role = parseJson(response.text, 'The role save').role;
        return response;
      },
    });
    record.accessSaveCommits.push({
      run: 'run B',
      kind: 'role',
      status: 200,
      revision: role.revision,
      requestedAt: runB.run.save.requestedAt,
      answeredAt: runB.run.save.answeredAt,
      durationMs: runB.run.save.durationMs,
      lastBatchClaimedAtAtSave: runB.run.save.lastBatchClaimedAtAtSave,
      committedBeforeLastBatch: runB.run.save.lastBatchClaimedAtAtSave === null,
    });
    checkRun({
      ...runB,
      expected: {
        succeeded: 1,
        skipped: 2,
        skippedDevices: [devices[1], devices[2]],
        sentDevices: [devices[0]],
      },
    });
    results.push(
      'S2-B5 scenario case 6 run B: the role save commits before the last batch is claimed, and the job ends with 1 succeeded, 2 skipped, and 0 failed: pass',
    );

    for (const run of record.runs) {
      const skipped = run.operations.filter((one) => one.outcome === 'skipped');
      assert.ok(
        skipped.every((one) => one.outcomeReason === 'permission-changed'),
        `${run.label}: skipped reasons.`,
      );
      assert.equal(
        run.patchDelta,
        run.mock.filter((one) => one.after !== one.before).length,
      );
    }
    results.push(
      'S2-B5 scenario case 6: each skipped item has reason permission-changed and keeps its old value in the mock, and the mock counts one patch for each sent device: pass',
    );

    // S2-B6: the import paths open to tech-lee with the three import actions. The collection
    // keeps the first OrgUnit only, so one file row is inside the scope and one is outside.
    const roleRestored = await api.call(
      admin,
      `/api/access/roles/${role.roleId}`,
      {
        method: 'POST',
        body: {
          expectedRevision: role.revision,
          name: roleName,
          permissions: [
            'devices:read',
            'devices:bulk-actions',
            'devices:write',
          ],
        },
      },
    );
    assert.equal(roleRestored.status, 200, roleRestored.text);
    role = parseJson(roleRestored.text, 'The role restore').role;
    const collectionNarrowed = await api.call(
      admin,
      `/api/access/collections/${collection.collectionId}`,
      {
        method: 'POST',
        body: {
          expectedRevision: collection.revision,
          name: collectionName,
          entries: entriesOf([chosen.first]),
        },
      },
    );
    assert.equal(collectionNarrowed.status, 200, collectionNarrowed.text);
    collection = parseJson(
      collectionNarrowed.text,
      'The collection narrow save',
    ).collection;
    techLee = await sessions.signIn('tech-lee');
    const insideId = chosen.devices[0];
    const outsideId = chosen.devices[2];
    const insideValue = `S2B6 inside ${runId.slice(0, 8)}`;
    const outsideValue = `S2B6 outside ${runId.slice(0, 8)}`;
    const { DEVICE_EDIT_TEMPLATE_HEADERS, deviceEditRowChecksum } =
      await import(
        '../libs/application-contracts/src/lib/device-edit-template.ts'
      );
    const csvCell = (value) => `"${String(value).replaceAll('"', '""')}"`;
    const csvRow = async (deviceId, location) => {
      const checksum = await deviceEditRowChecksum({
        deviceId,
        status: null,
        annotatedAssetId: null,
        annotatedLocation: null,
        annotatedUser: null,
        notes: null,
        orgUnitPath: null,
      });
      return [deviceId, '', '', '', '', location, '', '', '', checksum]
        .map(csvCell)
        .join(',');
    };
    const csv = [
      DEVICE_EDIT_TEMPLATE_HEADERS.map(csvCell).join(','),
      await csvRow(insideId, insideValue),
      await csvRow(outsideId, outsideValue),
      '',
    ].join('\r\n');
    const rawUpload = (session, path, body) =>
      new Promise((resolve, reject) => {
        const payload = Buffer.from(body, 'utf8');
        const target = new URL(`${publicOrigin}${path}`);
        const req = https.request(
          {
            host: target.hostname,
            port: target.port,
            path: `${target.pathname}${target.search}`,
            method: 'POST',
            ca,
            ...(target.hostname === 'host.docker.internal'
              ? {
                  lookup: (_host, _options, done) =>
                    done(null, [{ address: '127.0.0.1', family: 4 }]),
                }
              : {}),
            headers: {
              cookie: session.cookie,
              origin: publicOrigin,
              'x-csrf-token': session.csrfToken,
              'content-type': 'text/csv; charset=utf-8',
              'content-length': payload.length,
            },
            timeout: 20_000,
          },
          (response) => {
            let text = '';
            response.on('data', (chunk) => (text += chunk));
            response.on('end', () =>
              resolve({ status: response.statusCode, text }),
            );
          },
        );
        req.on('error', reject);
        req.on('timeout', () =>
          req.destroy(new Error('The import upload timed out.')),
        );
        req.end(payload);
      });
    const upload = await rawUpload(
      techLee,
      `/api/devices/imports?mode=sync-changes&name=s2b6-${runId.slice(0, 8)}.csv`,
      csv,
    );
    assert.ok(
      [200, 201].includes(upload.status),
      `The import upload answered ${upload.status}: ${upload.text}`,
    );
    const receipt = parseJson(upload.text, 'The import receipt');
    const validationJob = await waitUntil(
      'S2-B6: the import validation job did not end',
      async () => {
        const response = await api.call(
          techLee,
          `/api/jobs/${encodeURIComponent(receipt.displayId)}`,
        );
        if (response.status !== 200) return null;
        const job = parseJson(response.text, 'The import validation job');
        return TERMINAL.has(job.status) ? job : null;
      },
      { timeout: 600_000, interval: 500 },
    );
    const proposedResponse = await api.call(
      techLee,
      `/api/devices/imports/${encodeURIComponent(receipt.displayId)}/report?view=proposed`,
    );
    assert.equal(proposedResponse.status, 200, proposedResponse.text);
    const proposed = parseJson(proposedResponse.text, 'The proposed report');
    assert.equal(proposed.counts.proposed, 1, JSON.stringify(proposed.counts));
    assert.equal(proposed.counts.rejected, 1, JSON.stringify(proposed.counts));
    assert.equal(proposed.lines.length, 1);
    assert.equal(proposed.lines[0].deviceId, insideId);
    assert.ok(proposed.plan, 'The proposed report holds no plan.');
    const rejectedResponse = await api.call(
      techLee,
      `/api/devices/imports/${encodeURIComponent(receipt.displayId)}/report?view=rejected`,
    );
    assert.equal(rejectedResponse.status, 200, rejectedResponse.text);
    const rejectedReport = parseJson(
      rejectedResponse.text,
      'The rejected report',
    );
    const outsideLine = rejectedReport.lines.find(
      (line) => line.deviceId === outsideId,
    );
    assert.ok(outsideLine, JSON.stringify(rejectedReport.lines));
    assert.equal(outsideLine.reason, 'Outside your access');
    const beforeExecute = await mockDevice({
      mock,
      token: mockAccessToken,
      customer,
      deviceId: insideId,
    });
    const outsideBefore = await mockDevice({
      mock,
      token: mockAccessToken,
      customer,
      deviceId: outsideId,
    });
    const patchesBeforeExecute = await faults.patchCount();
    const executed = await api.call(
      techLee,
      `/api/devices/imports/${encodeURIComponent(receipt.displayId)}/execute`,
      {
        method: 'POST',
        body: {
          planId: proposed.plan.planId,
          planRevision: proposed.plan.revision,
          typedPhrase: null,
        },
      },
    );
    assert.equal(executed.status, 200, executed.text);
    const executeAnswer = parseJson(executed.text, 'The execute answer');
    const applyDisplayId = executeAnswer.receipts[0].displayId;
    await waitUntil(
      'S2-B6: the import apply job did not end',
      async () => {
        const response = await api.call(
          techLee,
          `/api/jobs/${encodeURIComponent(applyDisplayId)}`,
        );
        if (response.status !== 200) return null;
        const job = parseJson(response.text, 'The import apply job');
        return TERMINAL.has(job.status) ? job : null;
      },
      { timeout: 600_000, interval: 500 },
    );
    const patchesAfterExecute = await faults.patchCount();
    const insideAfter = await mockDevice({
      mock,
      token: mockAccessToken,
      customer,
      deviceId: insideId,
    });
    const outsideAfter = await mockDevice({
      mock,
      token: mockAccessToken,
      customer,
      deviceId: outsideId,
    });
    assert.equal(
      patchesAfterExecute - patchesBeforeExecute,
      1,
      'The apply job sent one patch for the inside device only.',
    );
    assert.equal(
      insideAfter.annotatedLocation,
      insideValue,
      'The inside device took the import value.',
    );
    assert.equal(
      outsideAfter.annotatedLocation ?? null,
      outsideBefore.annotatedLocation ?? null,
      'The outside device changed in the mock.',
    );
    assert.notEqual(
      insideAfter.annotatedLocation,
      beforeExecute.annotatedLocation ?? null,
    );
    const driveSession = await api.call(techLee, '/api/google/drive/session', {
      method: 'POST',
      body: {},
    });
    assert.equal(driveSession.status, 409, driveSession.text);
    const driveAnswer = parseJson(driveSession.text, 'The Drive session');
    assert.equal(driveAnswer.reason, 'drive-unavailable');
    assert.equal(driveAnswer.cause, 'setup');
    const roleRemovedWrite = await api.call(
      admin,
      `/api/access/roles/${role.roleId}`,
      {
        method: 'POST',
        body: {
          expectedRevision: role.revision,
          name: roleName,
          permissions: ['devices:read', 'devices:bulk-actions'],
        },
      },
    );
    assert.equal(roleRemovedWrite.status, 200, roleRemovedWrite.text);
    role = parseJson(roleRemovedWrite.text, 'The role save').role;
    techLee = await sessions.signIn('tech-lee');
    const uploadDenied = await rawUpload(
      techLee,
      `/api/devices/imports?mode=sync-changes&name=denied.csv`,
      csv,
    );
    assert.equal(uploadDenied.status, 403, uploadDenied.text);
    const executeDenied = await api.call(
      techLee,
      `/api/devices/imports/${encodeURIComponent(receipt.displayId)}/execute`,
      {
        method: 'POST',
        body: {
          planId: proposed.plan.planId,
          planRevision: proposed.plan.revision,
          typedPhrase: null,
        },
      },
    );
    assert.equal(executeDenied.status, 403, executeDenied.text);
    const driveDenied = await api.call(techLee, '/api/google/drive/session', {
      method: 'POST',
      body: {},
    });
    assert.equal(driveDenied.status, 403, driveDenied.text);
    record.importScope = {
      displayId: receipt.displayId,
      validationStatus: validationJob.status,
      proposed: proposed.counts.proposed,
      rejected: proposed.counts.rejected,
      outsideReason: outsideLine.reason,
      applyDisplayId,
      patches: patchesAfterExecute - patchesBeforeExecute,
      driveStatus: driveSession.status,
      driveCause: driveAnswer.cause,
    };
    record.final = {
      importUploadStatus: upload.status,
      driveSessionStatus: driveSession.status,
      uploadAfterWriteRemoved: uploadDenied.status,
      executeAfterWriteRemoved: executeDenied.status,
      driveAfterWriteRemoved: driveDenied.status,
    };
    results.push(
      'S2-B6 scenario: tech-lee imports one inside row and one outside row, the report shows Outside your access, Execute sends one patch, the Drive session answers setup, and the upload, Execute, and Drive session answer 403 without Device Write: pass',
    );
    completed = true;
    return results;
  } finally {
    record.finishedAt = new Date().toISOString();
    record.completed = completed;
    await mkdir('dist/client-review', { recursive: true }).catch(
      () => undefined,
    );
    await writeFile(
      'dist/client-review/device-write-scope-mock.json',
      `${JSON.stringify(record, null, 2)}\n`,
      { mode: 0o600 },
    ).catch(() => undefined);
    await faults.clearFaults().catch(() => undefined);
    if (savedSettings !== null)
      await settings.restore(savedSettings).catch(() => undefined);
    try {
      if (assignmentId !== null)
        await api.call(
          admin,
          `/api/access/assignments/${assignmentId}/delete`,
          { method: 'POST', body: {} },
        );
    } catch {
      /* The assignment was already removed. */
    }
    try {
      if (role !== null)
        await api.call(admin, `/api/access/roles/${role.roleId}/delete`, {
          method: 'POST',
          body: { expectedRevision: role.revision },
        });
    } catch {
      /* The role was already removed. */
    }
    try {
      if (collection !== null)
        await api.call(
          admin,
          `/api/access/collections/${collection.collectionId}/delete`,
          { method: 'POST', body: { expectedRevision: collection.revision } },
        );
    } catch {
      /* The collection was already removed. */
    }
  }
}
