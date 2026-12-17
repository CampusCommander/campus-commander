import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import https from 'node:https';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

/** The Kestra states that end an execution. */
const terminalStates = new Set([
  'SUCCESS',
  'FAILED',
  'WARNING',
  'KILLED',
  'CANCELLED',
]);

/** The one channel that carries the write path's entity events. */
const entityChannel = (customer) => `cc:entity-events:${customer}`;

/** The reason every Deprovision job of this file sends. One job holds one reason (D11). */
const deprovisionReason = 'DEPROVISION_REASON_RETIRING_DEVICE';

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

/** Read one Google path through the mock's published Google port. */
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

/** Write one Google path through the mock's published Google port. */
function mockGoogleWrite({ mock, host, path, token, method, body }) {
  const payload = JSON.stringify(body);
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
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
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
    request.end(payload);
  });
}

/** The command IDs of the mock's first directory rows. */
const COMMAND_ID_BASE = 4_100_000_001;

/**
 * The commands that the mock holds for one device, read through the published Google port.
 * The mock lists no commands, so a bounded scan of the first IDs proves which ones exist.
 */
async function storedCommands({ mock, token, customer, deviceId, limit = 24 }) {
  const host = 'admin.googleapis.com';
  const commandPath = (id) =>
    `/admin/directory/v1/customer/${encodeURIComponent(customer)}/devices/chromeos/${encodeURIComponent(deviceId)}/commands/${id}`;
  const commands = [];
  for (let id = COMMAND_ID_BASE; id < COMMAND_ID_BASE + limit; id += 1) {
    const answer = await mockGoogleGet({
      mock,
      host,
      path: commandPath(id),
      token,
    });
    if (answer.status === 200) commands.push(JSON.parse(answer.text));
    else assert.equal(answer.status, 404, answer.text);
  }
  return commands;
}

/**
 * Design section 8.3, items 5, 9, 14, 15, and 24 on the mock stack.
 *
 * Each check creates its write job through the production preview and confirm routes, as a person
 * does. An update or status confirmation starts the generic `job_execution` workflow itself, the
 * real worker writes to admin-sdk-mock through the step endpoints, and each check reads the
 * execution row and the results file. A command confirmation still runs `job_batch`, so the command
 * checks keep the job route, the operations route, and the batch rows.
 */
export async function qualifyDeviceWritesOnMock({
  migrator,
  mock,
  kestra,
  customer,
  call,
  headers,
  redis,
  writeScope,
  session,
}) {
  const results = [];
  const totalMs =
    Number(process.env.CC_MOCK_WRITE_TIMEOUT_SECONDS ?? 600) * 1000;
  /**
   * The artifacts location of the run. The harness starts the mock in the run directory and writes
   * the API config beside it (`api-e2e/auth.test.mjs`, `api-e2e/admin-sdk-mock-fixture.mjs`), so the
   * mock's root names the directory that holds the config and the job files.
   */
  const artifactsRoot = JSON.parse(
    await readFile(join(dirname(mock.root), 'profile.json'), 'utf8'),
  ).artifacts.location;
  const control = async (path, options = {}) => {
    const response = await fetch(`${mock.controlUrl}${path}`, {
      method: options.method ?? 'GET',
      headers: { 'content-type': 'application/json' },
      body:
        options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    assert.ok(
      [200, 201, 204].includes(response.status),
      `The mock control API answered ${response.status} for ${path}.`,
    );
    return response.status === 204 ? null : response.json();
  };
  const addFault = (rule) =>
    control(`/domains/${mock.customerId}/faults`, {
      method: 'POST',
      body: rule,
    });
  const clearFaults = () =>
    control(`/domains/${mock.customerId}/faults`, { method: 'DELETE' });
  const faults = () => control(`/domains/${mock.customerId}/faults`);

  const deviceIds = (
    await migrator.query(
      'SELECT device_id FROM cc.devices WHERE customer_id=$1 AND removed_at IS NULL ORDER BY device_id LIMIT 2',
      [customer],
    )
  ).rows.map((row) => row.device_id);
  assert.equal(
    deviceIds.length,
    2,
    'The mock stack holds two devices to write.',
  );
  /** The first ACTIVE device. A command preview excludes every other status. */
  const activeDevice = async () => {
    const row = (
      await migrator.query(
        `SELECT device_id FROM cc.devices
          WHERE customer_id=$1 AND removed_at IS NULL AND status='ACTIVE'
          ORDER BY device_id LIMIT 1`,
        [customer],
      )
    ).rows[0];
    assert.ok(row, 'The mock stack holds an ACTIVE device to write.');
    return row.device_id;
  };

  /**
   * Call one API route as the review administrator. The session renews before the call, as
   * `byIds` does, so a long battery never races the session expiry.
   */
  const api = async (path, options = {}, expected = [200]) => {
    await session();
    const response = await call(path, {
      ...options,
      headers: { ...headers(), ...(options.headers ?? {}) },
    });
    assert.ok(
      expected.includes(response.status),
      `${options.method ?? 'GET'} ${path} answered ${response.status}: ${response.text}`,
    );
    return response.text === '' ? null : JSON.parse(response.text);
  };

  /** Select devices in a fresh grid tab, as the sheet does before a preview. */
  const select = async (devices) => {
    const tabId = randomUUID();
    await api('/api/devices/selection/ops', {
      method: 'POST',
      body: { gridId: 'devices', tabId, ops: [{ op: 'select', ids: devices }] },
    });
    return tabId;
  };
  /** Every selected device must be eligible, or the confirmation creates no job. */
  const expectEligible = (preview, devices) =>
    assert.equal(
      preview.eligible,
      devices,
      `The preview froze ${preview.eligible} eligible targets of ${devices}: ${JSON.stringify(preview)}`,
    );

  /**
   * Freeze and confirm one update preview through the production routes. `prepare` runs after the
   * preview and before the confirmation, so a fault exists before the job becomes visible.
   */
  const updateJob = async ({ devices, changes, prepare }) => {
    const tabId = await select(devices);
    const preview = await api(
      '/api/devices/updates/previews',
      { method: 'POST', body: { gridId: 'devices', tabId, changes } },
      [201],
    );
    expectEligible(preview, devices.length);
    if (prepare) await prepare(preview);
    const receipt = await api(
      `/api/devices/updates/previews/${preview.previewId}/confirm`,
      {
        method: 'POST',
        body: { manifestDigest: preview.manifestDigest, acknowledged: true },
      },
      [200, 201],
    );
    return { receipt, preview };
  };

  /** Freeze and confirm one command preview. An action with a phrase sends its typed phrase. */
  const commandJob = async ({ devices, commandType, prepare }) => {
    const phrase = {
      REBOOT: null,
      WIPE_USERS: 'WIPE',
      REMOTE_POWERWASH: 'POWERWASH',
    }[commandType];
    assert.notEqual(phrase, undefined, `A known command type: ${commandType}`);
    const tabId = await select(devices);
    const preview = await api(
      '/api/devices/commands/previews',
      { method: 'POST', body: { gridId: 'devices', tabId, commandType } },
      [201],
    );
    expectEligible(preview, devices.length);
    if (prepare) await prepare(preview);
    const receipt = await api(
      `/api/devices/commands/previews/${preview.previewId}/confirm`,
      {
        method: 'POST',
        body: {
          manifestDigest: preview.manifestDigest,
          acknowledged: true,
          ...(phrase === null ? {} : { typedPhrase: phrase }),
        },
      },
      [200, 201],
    );
    return { receipt, preview };
  };

  /** Freeze and confirm one status preview. A Deprovision job sends its reason and its phrase. */
  const statusJob = async ({
    devices,
    statusAction,
    reason = null,
    prepare,
  }) => {
    const phrase = statusAction === 'deprovision' ? 'DEPROVISION' : null;
    const tabId = await select(devices);
    const preview = await api(
      '/api/devices/status-changes/previews',
      {
        method: 'POST',
        body: {
          gridId: 'devices',
          tabId,
          statusAction,
          ...(reason === null ? {} : { deprovisionReason: reason }),
        },
      },
      [201],
    );
    expectEligible(preview, devices.length);
    if (prepare) await prepare(preview);
    const receipt = await api(
      `/api/devices/status-changes/previews/${preview.previewId}/confirm`,
      {
        method: 'POST',
        body: {
          manifestDigest: preview.manifestDigest,
          acknowledged: true,
          ...(phrase === null ? {} : { typedPhrase: phrase }),
        },
      },
      [200, 201],
    );
    return { receipt, preview };
  };

  /** Wait for one Kestra execution to end, as the deleted flow check did. */
  const waitExecution = async (executionId) => {
    const deadline = Date.now() + totalMs;
    for (;;) {
      const response = await fetch(
        `${kestra.origin}/api/v1/main/executions/${executionId}`,
        {
          headers: { authorization: kestra.authorization },
          signal: AbortSignal.timeout(5000),
        },
      );
      const text = await response.text();
      assert.equal(response.status, 200, text);
      const execution = JSON.parse(text);
      if (terminalStates.has(execution.state.current)) return execution;
      if (Date.now() > deadline)
        assert.fail(
          `Execution ${executionId} ended ${execution.state.current}. ${JSON.stringify(execution)}`,
        );
      await delay(500);
    }
  };
  /**
   * The execution rows of one new-model job, newest first. A UPD or STS job keeps the job row
   * `accepted` until slice 10 (card open point 1), so the execution row is the truth of the job.
   */
  const executions = async (jobId) =>
    (
      await migrator.query(
        `SELECT job_id,execution_id,kestra_execution_id,status,failure,current_step,success_count,
           failure_count,folder_path,started_at,finished_at
         FROM cc.job_executions WHERE job_id=$1 ORDER BY number DESC`,
        [jobId],
      )
    ).rows;

  /**
   * Wait for the one execution of a new-model job to end in one of the wanted statuses. A failure
   * that the check does not expect ends the wait at once.
   */
  const waitJobExecution = async (receipt, wanted, label) => {
    const deadline = Date.now() + totalMs;
    for (;;) {
      const [row] = await executions(receipt.jobId);
      if (row && wanted.includes(row.status) && row.finished_at !== null)
        return row;
      if (
        row !== undefined &&
        row.status === 'failed' &&
        !wanted.includes('failed')
      ) {
        const steps = (
          await migrator.query(
            `SELECT step_name,position,status,batch_count,batches_done
               FROM cc.job_execution_steps WHERE execution_id=$1 ORDER BY position`,
            [row.execution_id],
          )
        ).rows;
        let file;
        try {
          file = await resultsOf(row);
        } catch (error) {
          file = { missing: error.message };
        }
        assert.fail(
          `${label}: the execution failed with ${row.failure}. Steps ${JSON.stringify(steps)} Results ${JSON.stringify(file)}`,
        );
      }
      assert.ok(
        Date.now() < deadline,
        `${label}: the execution stayed ${row?.status ?? 'absent'} with ${JSON.stringify(row ?? null)}.`,
      );
      await delay(250);
    }
  };

  /** The Kestra execution ID that `begin` recorded on the execution row (design 6.4). */
  const kestraExecutionIdFor = async (receipt) => {
    const deadline = Date.now() + totalMs;
    for (;;) {
      const [row] = await executions(receipt.jobId);
      if (row?.kestra_execution_id) return row.kestra_execution_id;
      assert.ok(
        Date.now() < deadline,
        `The job ${receipt.jobId} records no Kestra execution.`,
      );
      await delay(100);
    }
  };

  /** The results file that `finalize` wrote for one execution (design 5.5). */
  const resultsOf = async (row) => {
    assert.ok(
      typeof artifactsRoot === 'string',
      'The device write battery needs the artifacts location.',
    );
    const path = join(artifactsRoot, 'jobs', row.folder_path, 'results.json');
    const deadline = Date.now() + 15_000;
    let text;
    for (;;) {
      try {
        text = await readFile(path, 'utf8');
        break;
      } catch (error) {
        assert.ok(
          Date.now() < deadline,
          `The results file ${path} is missing: ${error.message}`,
        );
        await delay(100);
      }
    }
    const file = JSON.parse(text);
    assert.equal(file.jobId, row.job_id);
    assert.equal(file.executionId, row.execution_id);
    return file;
  };

  /** The entity ID of one result entry. */
  const entryId = (entry) => {
    const keys = Object.keys(entry);
    assert.equal(keys.length, 1, 'A result entry holds exactly one entity ID.');
    return keys[0];
  };
  /** The value object of one success entry, or undefined. */
  const successFor = (file, deviceId) =>
    file.success.find((entry) => entryId(entry) === deviceId)?.[deviceId];
  /** The value object of one failure entry, or undefined. */
  const failureFor = (file, deviceId) =>
    file.failure.find((entry) => entryId(entry) === deviceId)?.[deviceId];
  /** The entity IDs of one result array, in file order. */
  const entryIds = (entries) => entries.map(entryId);

  /**
   * Wait until the issue step of the execution writes its `issued` entries (card 6b). The entries
   * sit in the one issue batch file, before the poll loop reads them.
   */
  const waitCommandIssued = async (receipt) => {
    const deadline = Date.now() + totalMs;
    for (;;) {
      const [row] = await executions(receipt.jobId);
      if (row) {
        const path = join(
          artifactsRoot,
          'jobs',
          row.folder_path,
          'issueCommands',
          'batchResults0.json',
        );
        try {
          const file = JSON.parse(await readFile(path, 'utf8'));
          if (Array.isArray(file.issued) && file.issued.length > 0)
            return file.issued;
        } catch {
          /* The issue step has not written its file yet. */
        }
      }
      assert.ok(Date.now() < deadline, 'The command issue settled.');
      await delay(250);
    }
  };
  const byIds = async (deviceIds) => {
    // A long battery can cross the session's hard lifetime. Renew it before this read, so the
    // read never races the expiry (review flake).
    await session();
    const response = await call('/api/devices/by-ids', {
      method: 'POST',
      headers: headers(),
      body: { deviceIds },
    });
    assert.equal(response.status, 200, response.text);
    return JSON.parse(response.text).rows;
  };

  await clearFaults();

  // B5 acceptance 2 and 3 (design section 8, lost issue answer): a 12 s hang loses the answer of a
  // command that Google stored. The rule sends no second POST, the operation settles unknown with
  // ambiguous, the job ends needs-review, and Reconcile answers 409.
  {
    const target = await activeDevice();
    let hang;
    const { receipt } = await commandJob({
      devices: [target],
      commandType: 'REBOOT',
      prepare: async () => {
        const { scale } = await control('/clock');
        assert.ok(
          scale <= 50,
          `The hang test needs a scale of at most 50: ${scale}`,
        );
        hang = await addFault({
          kind: 'hang',
          method: 'directory.chromeos.issueCommand',
          ms: Math.ceil(12_000 * scale),
          count: 2,
        });
      },
    });
    try {
      // The issue duration starts after the batch records its execution, as the deleted flow
      // check did. Confirmation and scheduling stay outside the lower bound.
      const executionId = await kestraExecutionIdFor(receipt);
      const started = Date.now();
      const execution = await waitExecution(executionId);
      const elapsed = Date.now() - started;
      assert.equal(
        execution.state.current,
        'SUCCESS',
        JSON.stringify(execution),
      );
      const state = await waitJobExecution(
        receipt,
        ['failed'],
        'The hung Reboot job',
      );
      assert.ok(
        elapsed >= 10_000,
        `The issue request met the 10 s timeout: ${elapsed} ms`,
      );
      const rule = (await faults()).find((one) => one.id === hang.id);
      assert.equal(
        rule.remaining,
        1,
        'The rule accepted exactly one issue POST.',
      );
      assert.equal(state.status, 'failed', JSON.stringify(state));
      // The issue answer is lost, so the frame settles the item as an ambiguous failure.
      const file = await resultsOf(state);
      assert.equal(failureFor(file, target).error, 'ambiguous');
      // The mock stored the command that the worker could not read back.
      const token = await mockToken(mock, writeScope);
      const host = 'admin.googleapis.com';
      const commandPath = (id) =>
        `/admin/directory/v1/customer/${customer}/devices/chromeos/${encodeURIComponent(target)}/commands/${id}`;
      let stored;
      const deadline = Date.now() + 15_000;
      for (;;) {
        const answer = await mockGoogleGet({
          mock,
          host,
          path: commandPath('4100000001'),
          token,
        });
        if (answer.status === 200) {
          stored = JSON.parse(answer.text);
          break;
        }
        assert.ok(Date.now() < deadline, answer.text);
        await delay(250);
      }
      assert.equal(stored.commandId, '4100000001');
      assert.equal(stored.type, 'REBOOT');
      // No second command exists, so the rule accepted one POST.
      const second = await mockGoogleGet({
        mock,
        host,
        path: commandPath('4100000002'),
        token,
      });
      assert.equal(second.status, 404, second.text);
      results.push(
        'a 12 s hang on a Reboot issue sends one POST, stores one command the get reads, settles ambiguous, and ends failed: pass',
      );
    } finally {
      await clearFaults();
    }
  }

  // B5 acceptance 4 (design section 8, transient refusal): a 503 with count 2 ends at remaining 1
  // and the operation settles unknown with ambiguous.
  {
    const target = await activeDevice();
    let refusal;
    const { receipt } = await commandJob({
      devices: [target],
      commandType: 'REBOOT',
      prepare: async () => {
        refusal = await addFault({
          kind: 'status',
          method: 'directory.chromeos.issueCommand',
          status: 503,
          reason: 'backendError',
          count: 2,
        });
      },
    });
    try {
      const execution = await waitExecution(
        await kestraExecutionIdFor(receipt),
      );
      assert.equal(
        execution.state.current,
        'SUCCESS',
        JSON.stringify(execution),
      );
      const state = await waitJobExecution(
        receipt,
        ['failed'],
        'The refused Reboot job',
      );
      const rule = (await faults()).find((one) => one.id === refusal.id);
      assert.equal(rule.remaining, 1, 'A refused issue POST is not repeated.');
      assert.equal(state.status, 'failed', JSON.stringify(state));
      const file = await resultsOf(state);
      assert.equal(failureFor(file, target).error, 'ambiguous');
      results.push(
        'a 503 refusal on a Reboot issue sends one POST, settles ambiguous, and ends failed: pass',
      );
    } finally {
      await clearFaults();
    }
  }

  // B6 acceptance 1 (design section 4 steps 5 to 10): with the clock scaled, the online device
  // executes the Reboot, the poll settles it succeeded, and the job completes.
  {
    const online = (
      await migrator.query(
        `SELECT device_id FROM cc.devices
          WHERE customer_id=$1 AND removed_at IS NULL AND status='ACTIVE' AND last_contact IS NOT NULL
            AND last_contact > now() - interval '6 hours'
          ORDER BY device_id LIMIT 1`,
        [customer],
      )
    ).rows[0];
    assert.ok(online, 'The mock stack holds an online ACTIVE device.');
    const clock = await control('/clock');
    try {
      await control('/clock', { method: 'PUT', body: { scale: 60 } });
      const { receipt } = await commandJob({
        devices: [online.device_id],
        commandType: 'REBOOT',
      });
      const issued = await waitCommandIssued(receipt);
      assert.equal(
        issued[0][online.device_id].commandState,
        'pending-delivery',
      );
      const state = await waitJobExecution(
        receipt,
        ['completed'],
        'The online command job',
      );
      assert.equal(state.status, 'completed', JSON.stringify(state));
      const file = await resultsOf(state);
      const settled = successFor(file, online.device_id);
      assert.ok(
        settled,
        `The results file holds the success: ${JSON.stringify(file)}`,
      );
      assert.equal(settled.commandState, 'pending-delivery');
      assert.equal(settled.commandId, issued[0][online.device_id].commandId);
      assert.ok(
        settled.commandExecutedAt,
        'The success stores the execution time Google returned.',
      );
      results.push(
        'with scale 60 an online Reboot reaches succeeded and its command job completes: pass',
      );
    } finally {
      await control('/clock', {
        method: 'PUT',
        body: { scale: clock.scale, delays: clock.delays },
      });
    }
  }

  // B6 acceptance 2: with a short commandExpirySeconds, the offline device reaches expired and the
  // job ends failed (no success, no unknown).
  {
    // A device that never synced holds no last contact, so this pick keeps a
    // device with a stale contact: the offline case, not the never-synced one.
    const offline = (
      await migrator.query(
        `SELECT device_id FROM cc.devices
          WHERE customer_id=$1 AND removed_at IS NULL AND status='ACTIVE'
            AND last_contact IS NOT NULL AND last_contact <= now() - interval '30 hours'
          ORDER BY device_id LIMIT 1`,
        [customer],
      )
    ).rows[0];
    assert.ok(offline, 'The mock stack holds an offline ACTIVE device.');
    const clock = await control('/clock');
    const record = await control(`/domains/${mock.customerId}`);
    const expiry = record.settings.writes.commandExpirySeconds;
    try {
      await control('/clock', { method: 'PUT', body: { scale: 60 } });
      await control(`/domains/${mock.customerId}/settings`, {
        method: 'PUT',
        body: { writes: { commandExpirySeconds: 120 } },
      });
      const { receipt } = await commandJob({
        devices: [offline.device_id],
        commandType: 'REBOOT',
      });
      await waitCommandIssued(receipt);
      const state = await waitJobExecution(
        receipt,
        ['failed'],
        'The offline command job',
      );
      const file = await resultsOf(state);
      assert.equal(failureFor(file, offline.device_id).error, 'expired');
      assert.equal(
        state.status,
        'failed',
        `A job with one expired command ends failed: ${JSON.stringify(state)}`,
      );
      results.push(
        'with commandExpirySeconds 120 an offline Reboot reaches expired and its command job ends failed: pass',
      );
    } finally {
      await control(`/domains/${mock.customerId}/settings`, {
        method: 'PUT',
        body: { writes: { commandExpirySeconds: expiry } },
      });
      await control('/clock', {
        method: 'PUT',
        body: { scale: clock.scale, delays: clock.delays },
      });
    }
  }

  // B5 acceptance 4 (design section 7, lost issue answer): a 12 s hang loses the answer of a
  // Powerwash that Google stored. The rule accepts one POST, the mock holds one REMOTE_POWERWASH
  // command, the operation settles unknown ambiguous, and the job ends needs-review.
  {
    const target = await activeDevice();
    const clock = await control('/clock');
    assert.ok(
      clock.scale <= 50,
      `The hang test needs a scale of at most 50: ${clock.scale}`,
    );
    let hang;
    try {
      const { receipt } = await commandJob({
        devices: [target],
        commandType: 'REMOTE_POWERWASH',
        prepare: async () => {
          hang = await addFault({
            kind: 'hang',
            method: 'directory.chromeos.issueCommand',
            ms: Math.ceil(12_000 * clock.scale),
            count: 2,
          });
        },
      });
      const execution = await waitExecution(
        await kestraExecutionIdFor(receipt),
      );
      assert.equal(
        execution.state.current,
        'SUCCESS',
        JSON.stringify(execution),
      );
      const hungState = await waitJobExecution(
        receipt,
        ['failed'],
        'The hung Powerwash job',
      );
      const rule = (await faults()).find((one) => one.id === hang.id);
      assert.equal(
        rule.remaining,
        1,
        'The rule accepted exactly one Powerwash issue POST.',
      );
      assert.equal(hungState.status, 'failed', JSON.stringify(hungState));
      const hungFile = await resultsOf(hungState);
      assert.equal(failureFor(hungFile, target).error, 'ambiguous');
      // The mock stores the command after its delayed handler runs, which follows the lost answer.
      // Poll the command surface until the stored command appears, as the Reboot check does.
      const token = await mockToken(mock, writeScope);
      const deadline = Date.now() + 20_000;
      let stored = [];
      for (;;) {
        stored = await storedCommands({
          mock,
          token,
          customer,
          deviceId: target,
        });
        if (
          stored.some((command) => command.type === 'REMOTE_POWERWASH') ||
          Date.now() >= deadline
        )
          break;
        await delay(250);
      }
      const powerwashes = stored.filter(
        (command) => command.type === 'REMOTE_POWERWASH',
      );
      assert.equal(
        powerwashes.length,
        1,
        `The mock holds one REMOTE_POWERWASH command: ${JSON.stringify(stored)}`,
      );
      results.push(
        'a 12 s hang on a Powerwash issue sends one POST, stores one REMOTE_POWERWASH command, settles ambiguous, and ends failed: pass',
      );
    } finally {
      await clearFaults();
    }
  }

  // B5 acceptance 6 (design section 7): at scale 60 an online Wipe user data issues, executes, polls
  // to succeeded, and completes its command job.
  {
    const online = (
      await migrator.query(
        `SELECT device_id FROM cc.devices
          WHERE customer_id=$1 AND removed_at IS NULL AND status='ACTIVE' AND last_contact IS NOT NULL
            AND last_contact > now() - interval '6 hours'
          ORDER BY device_id LIMIT 1`,
        [customer],
      )
    ).rows[0];
    assert.ok(online, 'The mock stack holds an online ACTIVE device.');
    const clock = await control('/clock');
    try {
      await control('/clock', { method: 'PUT', body: { scale: 60 } });
      const { receipt } = await commandJob({
        devices: [online.device_id],
        commandType: 'WIPE_USERS',
      });
      const issued = await waitCommandIssued(receipt);
      assert.equal(
        issued[0][online.device_id].commandState,
        'pending-delivery',
      );
      // The mock holds the command type of the job action, and the command carries no payload (D6).
      const token = await mockToken(mock, writeScope);
      const command = await mockGoogleGet({
        mock,
        host: 'admin.googleapis.com',
        path: `/admin/directory/v1/customer/${encodeURIComponent(customer)}/devices/chromeos/${encodeURIComponent(online.device_id)}/commands/${issued[0][online.device_id].commandId}`,
        token,
      });
      assert.equal(command.status, 200, command.text);
      const storedCommand = JSON.parse(command.text);
      assert.equal(storedCommand.type, 'WIPE_USERS', command.text);
      assert.equal('payload' in storedCommand, false, command.text);
      const state = await waitJobExecution(
        receipt,
        ['completed'],
        'The online Wipe user data job',
      );
      assert.equal(state.status, 'completed', JSON.stringify(state));
      const file = await resultsOf(state);
      assert.ok(successFor(file, online.device_id), JSON.stringify(file));
      results.push(
        'at scale 60 an online Wipe user data reaches succeeded and its command job completes: pass',
      );
    } finally {
      await control('/clock', {
        method: 'PUT',
        body: { scale: clock.scale, delays: clock.delays },
      });
    }
  }

  // B5 acceptance 6 (design section 7): with a commandExpirySeconds of 120, an offline Powerwash
  // reaches expired and the job ends failed.
  {
    // A device that never synced holds no last contact, so this pick keeps a
    // device with a stale contact: the offline case, not the never-synced one.
    const offline = (
      await migrator.query(
        `SELECT device_id FROM cc.devices
          WHERE customer_id=$1 AND removed_at IS NULL AND status='ACTIVE'
            AND last_contact IS NOT NULL AND last_contact <= now() - interval '30 hours'
          ORDER BY device_id LIMIT 1`,
        [customer],
      )
    ).rows[0];
    assert.ok(offline, 'The mock stack holds an offline ACTIVE device.');
    const clock = await control('/clock');
    const record = await control(`/domains/${mock.customerId}`);
    const expiry = record.settings.writes.commandExpirySeconds;
    try {
      await control('/clock', { method: 'PUT', body: { scale: 60 } });
      await control(`/domains/${mock.customerId}/settings`, {
        method: 'PUT',
        body: { writes: { commandExpirySeconds: 120 } },
      });
      const { receipt } = await commandJob({
        devices: [offline.device_id],
        commandType: 'REMOTE_POWERWASH',
      });
      await waitCommandIssued(receipt);
      const state = await waitJobExecution(
        receipt,
        ['failed'],
        'The offline Powerwash job',
      );
      const file = await resultsOf(state);
      assert.equal(failureFor(file, offline.device_id).error, 'expired');
      assert.equal(
        state.status,
        'failed',
        `A job with one expired command ends failed: ${JSON.stringify(state)}`,
      );
      results.push(
        'with commandExpirySeconds 120 an offline Powerwash reaches expired and its command job ends failed: pass',
      );
    } finally {
      await control(`/domains/${mock.customerId}/settings`, {
        method: 'PUT',
        body: { writes: { commandExpirySeconds: expiry } },
      });
      await control('/clock', {
        method: 'PUT',
        body: { scale: clock.scale, delays: clock.delays },
      });
    }
  }

  // Item 24: Kestra runs job_execution against the real worker; the execution row reaches its
  // terminal status and the results file carries the outcome.
  {
    const { receipt } = await updateJob({
      devices: [deviceIds[0]],
      changes: [
        { field: 'annotatedLocation', mode: 'replace', value: 'Room 24' },
      ],
    });
    const executionRow = await waitJobExecution(
      receipt,
      ['completed'],
      'The annotated-location job',
    );
    const execution = await waitExecution(await kestraExecutionIdFor(receipt));
    assert.equal(execution.state.current, 'SUCCESS', JSON.stringify(execution));
    const file = await resultsOf(executionRow);
    assert.equal(file.status, 'completed', JSON.stringify(file));
    assert.deepEqual(entryIds(file.success), [deviceIds[0]]);
    assert.deepEqual(file.failure, []);
    const written = successFor(file, deviceIds[0]);
    assert.equal(
      written?.annotatedLocation,
      'Room 24',
      JSON.stringify(file.success),
    );
    assert.ok(
      written?.observedAt,
      'The success entry carries its observation time.',
    );
    const device = (await byIds([deviceIds[0]]))[0];
    assert.equal(device.annotatedLocation, 'Room 24');
    results.push(
      'Kestra runs job_execution against the real worker on the mock and the execution reaches completed: pass',
    );
  }

  // Items 5 and 15: a 12 s hang loses the answer of a write that takes effect.
  // The retry receives 403, and the read-back settles the operation succeeded,
  // publishing entity-batch with its device.
  {
    const subscriber = redis.duplicate();
    const events = [];
    subscriber.on('error', () => undefined);
    await subscriber.connect();
    await subscriber.subscribe(entityChannel(customer), (message) => {
      try {
        events.push(JSON.parse(message));
      } catch {
        /* The schema check below reports a malformed message. */
      }
    });
    try {
      let hang;
      const { receipt } = await updateJob({
        devices: [deviceIds[0]],
        changes: [
          { field: 'annotatedLocation', mode: 'replace', value: 'Room 5' },
        ],
        prepare: async () => {
          hang = await addFault({
            kind: 'hang',
            method: 'directory.chromeosdevices.patch',
            ms: 12000,
            count: 1,
          });
        },
      });
      const deadline = Date.now() + 60_000;
      let remaining;
      for (;;) {
        const rule = (await faults()).find((one) => one.id === hang.id);
        remaining = rule?.remaining;
        if (remaining === 0) break;
        assert.ok(
          Date.now() < deadline,
          `The hang rule still reads ${remaining} remaining.`,
        );
        await delay(200);
      }
      await addFault({
        kind: 'status',
        method: 'directory.chromeosdevices.patch',
        status: 403,
        reason: 'forbidden',
        count: 1,
      });
      const executionRow = await waitJobExecution(
        receipt,
        ['completed'],
        'The hung annotated-location job',
      );
      const execution = await waitExecution(
        await kestraExecutionIdFor(receipt),
      );
      assert.equal(
        execution.state.current,
        'SUCCESS',
        JSON.stringify(execution),
      );
      const file = await resultsOf(executionRow);
      assert.equal(file.status, 'completed', JSON.stringify(file));
      assert.deepEqual(entryIds(file.success), [deviceIds[0]]);
      assert.deepEqual(file.failure, []);
      const written = successFor(file, deviceIds[0]);
      // The write answer was lost and the retry met 403, so Room 5 comes from the read-back.
      assert.equal(
        written?.annotatedLocation,
        'Room 5',
        JSON.stringify(file.success),
      );
      const published = events.find(
        (event) =>
          event.type === 'entity-batch' && event.ids?.includes(deviceIds[0]),
      );
      assert.ok(
        published,
        `The read-back published entity-batch: ${JSON.stringify(events)}`,
      );
      assert.equal(published.type, 'entity-batch');
      assert.equal(published.jobId, receipt.jobId);
      assert.deepEqual(published.ids, [deviceIds[0]]);
      assert.equal(published.batch, 0);
      assert.equal(published.batchCount, 1);
      const device = (await byIds([deviceIds[0]]))[0];
      assert.equal(device.annotatedLocation, 'Room 5');
      results.push(
        'a hang then a 403 reads back the applied write, publishes entity-batch, and by-ids returns the read-back value: pass',
      );
    } finally {
      await clearFaults();
      await subscriber.unsubscribe(entityChannel(customer));
      await subscriber.quit();
    }
  }

  // The lost answer of a job that writes Annotated user and Notes. The PATCH applies, the
  // answer is lost, the retry meets 403, and the read-back settles both fields (section 8).
  {
    const subscriber = redis.duplicate();
    const events = [];
    subscriber.on('error', () => undefined);
    await subscriber.connect();
    await subscriber.subscribe(entityChannel(customer), (message) => {
      try {
        events.push(JSON.parse(message));
      } catch {
        /* The schema check below reports a malformed message. */
      }
    });
    try {
      let hang;
      const { receipt } = await updateJob({
        devices: [deviceIds[0]],
        changes: [
          { field: 'annotatedUser', mode: 'replace', value: 'Ada Lovelace' },
          { field: 'notes', mode: 'replace', value: 'Front desk' },
        ],
        prepare: async () => {
          hang = await addFault({
            kind: 'hang',
            method: 'directory.chromeosdevices.patch',
            ms: 12000,
            count: 1,
          });
        },
      });
      const deadline = Date.now() + 60_000;
      let remaining;
      for (;;) {
        const rule = (await faults()).find((one) => one.id === hang.id);
        remaining = rule?.remaining;
        if (remaining === 0) break;
        assert.ok(
          Date.now() < deadline,
          `The hang rule still reads ${remaining} remaining.`,
        );
        await delay(200);
      }
      await addFault({
        kind: 'status',
        method: 'directory.chromeosdevices.patch',
        status: 403,
        reason: 'forbidden',
        count: 1,
      });
      const executionRow = await waitJobExecution(
        receipt,
        ['completed'],
        'The two-field lost-answer job',
      );
      const execution = await waitExecution(
        await kestraExecutionIdFor(receipt),
      );
      assert.equal(
        execution.state.current,
        'SUCCESS',
        JSON.stringify(execution),
      );
      const file = await resultsOf(executionRow);
      assert.equal(file.status, 'completed', JSON.stringify(file));
      assert.deepEqual(entryIds(file.success), [deviceIds[0]]);
      assert.deepEqual(file.failure, []);
      const written = successFor(file, deviceIds[0]);
      assert.equal(
        written?.annotatedUser,
        'Ada Lovelace',
        'The read-back settles Annotated user with the value Google holds.',
      );
      assert.equal(
        written?.notes,
        'Front desk',
        'The read-back settles Notes with the value Google holds.',
      );
      const published = events.find(
        (event) =>
          event.type === 'entity-batch' && event.ids?.includes(deviceIds[0]),
      );
      assert.ok(
        published,
        `The read-back published entity-batch: ${JSON.stringify(events)}`,
      );
      assert.deepEqual(published.ids, [deviceIds[0]]);
      const device = (await byIds([deviceIds[0]]))[0];
      assert.equal(device.annotatedUser, 'Ada Lovelace');
      assert.equal(device.notes, 'Front desk');
      results.push(
        'a lost answer of annotated user and notes reads back both fields and publishes entity-batch: pass',
      );
    } finally {
      await clearFaults();
      await subscriber.unsubscribe(entityChannel(customer));
      await subscriber.quit();
    }
  }

  // Item 9: the write scope is missing during the batch.
  {
    // The value the EntityCache holds before the job. A failed round writes no cache value.
    const before = (await byIds([deviceIds[0]]))[0].annotatedLocation;
    const { receipt } = await updateJob({
      devices: [deviceIds[0]],
      changes: [
        { field: 'annotatedLocation', mode: 'replace', value: 'Room 9' },
      ],
      prepare: () =>
        addFault({
          kind: 'remove-scope',
          clientId: mock.key.client_id,
          scope: writeScope,
        }),
    });
    try {
      // The removed scope refuses the credential mint of the round. The frame answers 503, Kestra
      // retries the batch, and the errors branch finalizes the execution as failed (Kestra spike).
      const executionRow = await waitJobExecution(
        receipt,
        ['failed'],
        'The removed-scope job',
      );
      assert.equal(
        executionRow.failure,
        'interrupted',
        JSON.stringify(executionRow),
      );
      const execution = await waitExecution(
        await kestraExecutionIdFor(receipt),
      );
      assert.equal(
        execution.state.current,
        'FAILED',
        JSON.stringify(execution),
      );
      const file = await resultsOf(executionRow);
      assert.equal(file.status, 'failed', JSON.stringify(file));
      assert.deepEqual(entryIds(file.success), []);
      const failed = failureFor(file, deviceIds[0]);
      assert.equal(failed?.error, 'interrupted', JSON.stringify(file.failure));
      const after = (await byIds([deviceIds[0]]))[0];
      assert.equal(
        after.annotatedLocation,
        before,
        'The failed job writes no cache value.',
      );
      results.push(
        'a removed write scope fails the execution after its batch retries, writes no cache value, and records its interrupted items: pass',
      );
    } finally {
      await clearFaults();
    }
  }

  // Item 14: a Replace writes the value, and a later Clear leaves null. The new model writes no
  // overlay row (design 4.6, Q17), so the search-lag convergence of the old overlay path leaves
  // this check.
  {
    const written = await updateJob({
      devices: [deviceIds[1]],
      changes: [
        { field: 'annotatedLocation', mode: 'replace', value: 'Room 14' },
      ],
    });
    const replaceRow = await waitJobExecution(
      written.receipt,
      ['completed'],
      'The Room 14 job',
    );
    const replaceExecution = await waitExecution(
      await kestraExecutionIdFor(written.receipt),
    );
    assert.equal(
      replaceExecution.state.current,
      'SUCCESS',
      JSON.stringify(replaceExecution),
    );
    const replaced = await resultsOf(replaceRow);
    assert.equal(replaced.status, 'completed', JSON.stringify(replaced));
    assert.equal(
      successFor(replaced, deviceIds[1])?.annotatedLocation,
      'Room 14',
      JSON.stringify(replaced.success),
    );
    let device = (await byIds([deviceIds[1]]))[0];
    assert.equal(device.annotatedLocation, 'Room 14');
    // Item 14: a Clear after the Replace leaves null in the row.
    const clear = await updateJob({
      devices: [deviceIds[1]],
      changes: [{ field: 'annotatedLocation', mode: 'clear' }],
    });
    const clearRow = await waitJobExecution(
      clear.receipt,
      ['completed'],
      'The Clear job',
    );
    const clearExecution = await waitExecution(
      await kestraExecutionIdFor(clear.receipt),
    );
    assert.equal(
      clearExecution.state.current,
      'SUCCESS',
      JSON.stringify(clearExecution),
    );
    const cleared = await resultsOf(clearRow);
    assert.equal(cleared.status, 'completed', JSON.stringify(cleared));
    assert.equal(
      successFor(cleared, deviceIds[1])?.annotatedLocation,
      null,
      JSON.stringify(cleared.success),
    );
    device = (await byIds([deviceIds[1]]))[0];
    assert.equal(
      device.annotatedLocation,
      null,
      'Clear leaves null in the row that by-ids returns.',
    );
    results.push(
      'a Replace writes Room 14, a later Clear leaves null, and both executions carry their success entry: pass',
    );
  }

  // IB3 of the in-grid editing design: an Asset tag job writes two tags on two mock devices.
  // The job ends completed, the mock holds both tags, and a Refresh all inside the mock's 300 s
  // search lag keeps both. An Asset tag enters through the edit route, not the selection sheet.
  {
    const tag = 'PV-CART-07';
    const token = await mockToken(mock, writeScope);
    const current = new Map();
    for (const deviceId of deviceIds)
      current.set(
        deviceId,
        JSON.parse(
          (
            await mockGoogleGet({
              mock,
              host: 'admin.googleapis.com',
              path: `/admin/directory/v1/customer/${encodeURIComponent(customer)}/devices/chromeos/${encodeURIComponent(deviceId)}`,
              token,
            })
          ).text,
        ),
      );
    const preview = await api(
      '/api/devices/updates/edit-previews',
      {
        method: 'POST',
        body: {
          edits: deviceIds.map((deviceId) => ({
            deviceId,
            field: 'annotatedAssetId',
            mode: 'replace',
            value: tag,
            baselineValue: current.get(deviceId).annotatedAssetId ?? null,
          })),
        },
      },
      [201],
    );
    assert.deepEqual(
      [
        preview.selected,
        preview.eligible,
        preview.conflicts,
        preview.fieldChanges,
      ],
      [2, 2, 0, 2],
      JSON.stringify(preview),
    );
    const receipt = await api(
      `/api/devices/updates/previews/${preview.previewId}/confirm`,
      {
        method: 'POST',
        body: { manifestDigest: preview.manifestDigest, acknowledged: true },
      },
      [200, 201],
    );
    const executionRow = await waitJobExecution(
      receipt,
      ['completed'],
      'The Asset tag job',
    );
    const execution = await waitExecution(await kestraExecutionIdFor(receipt));
    assert.equal(execution.state.current, 'SUCCESS', JSON.stringify(execution));
    const file = await resultsOf(executionRow);
    assert.equal(file.status, 'completed', JSON.stringify(file));
    assert.deepEqual(
      entryIds(file.success),
      deviceIds,
      'Each item carries the tag it wrote.',
    );
    for (const deviceId of deviceIds) {
      assert.equal(
        successFor(file, deviceId)?.annotatedAssetId,
        tag,
        JSON.stringify(file.success),
      );
      const answer = await mockGoogleGet({
        mock,
        host: 'admin.googleapis.com',
        path: `/admin/directory/v1/customer/${encodeURIComponent(customer)}/devices/chromeos/${encodeURIComponent(deviceId)}`,
        token,
      });
      assert.equal(answer.status, 200, answer.text);
      assert.equal(
        JSON.parse(answer.text).annotatedAssetId,
        tag,
        'The mock holds the tag of the PATCH body.',
      );
    }
    const listed = await byIds(deviceIds);
    assert.deepEqual(
      listed.map((row) => row.assetTag),
      [tag, tag],
    );
    results.push(
      'a seeded Asset tag job sets two tags on two mock devices, ends completed, and carries both tags in its results: pass',
    );
  }

  // IB5 of the in-grid editing design (addendum sections 4 and 10, owner question 13): the edit
  // route compares against the stored EntityCache copy and reads no Google value. A direct mock
  // PATCH after the stored read leaves the row eligible against the stored value, and the
  // confirmed job writes the drafted value.
  {
    // Apply every waiting list before-image first: an earlier job of this battery wrote this device,
    // and the mock list holds the earliest write of the search window, so the grid value of the
    // direct PATCH below is the current value (search delay 300 s).
    await control(`/domains/${mock.customerId}/index/flush`, {
      method: 'POST',
    });
    const target = deviceIds[0];
    const baseline = (await byIds([target]))[0].notes ?? null;
    const serialNumber = (await byIds([target]))[0].serialNumber;
    const token = await mockToken(mock, writeScope);
    const devicePath = `/admin/directory/v1/customer/${encodeURIComponent(customer)}/devices/chromeos/${encodeURIComponent(target)}`;
    const listPath = `/admin/directory/v1/customer/${encodeURIComponent(customer)}/devices/chromeos?query=${encodeURIComponent(`id:${serialNumber}`)}`;
    const stored = JSON.parse(
      (
        await mockGoogleGet({
          mock,
          host: 'admin.googleapis.com',
          path: devicePath,
          token,
        })
      ).text,
    );
    assert.equal(
      stored.notes ?? null,
      baseline,
      'The mock Google value starts at the stored EntityCache value.',
    );
    const outside = `Set outside the app ${randomUUID().slice(0, 8)}`;
    const patched = await mockGoogleWrite({
      mock,
      host: 'admin.googleapis.com',
      path: devicePath,
      token,
      method: 'PATCH',
      body: { notes: outside },
    });
    assert.equal(patched.status, 200, patched.text);
    const listed = JSON.parse(
      (
        await mockGoogleGet({
          mock,
          host: 'admin.googleapis.com',
          path: listPath,
          token,
        })
      ).text,
    );
    assert.equal(
      listed.chromeosdevices?.[0]?.notes ?? null,
      baseline,
      'The lagged list still shows the stored value.',
    );
    const read = JSON.parse(
      (
        await mockGoogleGet({
          mock,
          host: 'admin.googleapis.com',
          path: devicePath,
          token,
        })
      ).text,
    );
    assert.equal(read.notes, outside, 'The GET returns the direct write.');
    assert.equal(
      (await byIds([target]))[0].notes ?? null,
      baseline,
      'The EntityCache keeps the stored value after the direct write.',
    );
    const drafted = `Set in the grid ${randomUUID().slice(0, 8)}`;
    const preview = await api(
      '/api/devices/updates/edit-previews',
      {
        method: 'POST',
        body: {
          edits: [
            {
              deviceId: target,
              field: 'notes',
              mode: 'replace',
              value: drafted,
              baselineValue: baseline,
            },
          ],
        },
      },
      [201],
    );
    assert.deepEqual(
      [
        preview.selected,
        preview.eligible,
        preview.conflicts,
        preview.fieldChanges,
      ],
      [1, 1, 0, 1],
      JSON.stringify(preview),
    );
    await session();
    const page = await call(
      `/api/devices/updates/previews/${preview.previewId}/targets`,
      { headers: headers() },
    );
    assert.equal(page.status, 200, page.text);
    const [row] = JSON.parse(page.text).targets;
    assert.deepEqual(
      [
        row.deviceId,
        row.field,
        row.approvedValue,
        row.disposition,
        row.observedValue,
        row.baselineValue,
      ],
      [target, 'notes', drafted, 'eligible', baseline, baseline],
      'The edit row is eligible against the stored value.',
    );
    const receipt = await api(
      `/api/devices/updates/previews/${preview.previewId}/confirm`,
      {
        method: 'POST',
        body: { manifestDigest: preview.manifestDigest, acknowledged: true },
      },
      [200, 201],
    );
    const executionRow = await waitJobExecution(
      receipt,
      ['completed'],
      'The stored-value edit job',
    );
    const execution = await waitExecution(await kestraExecutionIdFor(receipt));
    assert.equal(execution.state.current, 'SUCCESS', JSON.stringify(execution));
    const file = await resultsOf(executionRow);
    assert.equal(file.status, 'completed', JSON.stringify(file));
    assert.equal(
      successFor(file, target)?.notes,
      drafted,
      JSON.stringify(file.success),
    );
    const finalRead = JSON.parse(
      (
        await mockGoogleGet({
          mock,
          host: 'admin.googleapis.com',
          path: devicePath,
          token,
        })
      ).text,
    );
    assert.equal(
      finalRead.notes,
      drafted,
      'The confirmed job writes the drafted value.',
    );
    assert.equal(
      (await byIds([target]))[0].notes,
      drafted,
      'The read-back updates the stored copy.',
    );
    results.push(
      'a direct Google PATCH after the stored read leaves the edit row eligible against the stored value, and the confirmed job writes the drafted value: pass',
    );
  }

  // IB5 (addendum section 10, Partial failure): one edit list writes two Asset tags and one Notes
  // value on two devices. One device keeps its old values and the job ends completed-with-errors.
  {
    const token = await mockToken(mock, writeScope);
    const current = new Map();
    for (const deviceId of deviceIds)
      current.set(
        deviceId,
        JSON.parse(
          (
            await mockGoogleGet({
              mock,
              host: 'admin.googleapis.com',
              path: `/admin/directory/v1/customer/${encodeURIComponent(customer)}/devices/chromeos/${encodeURIComponent(deviceId)}`,
              token,
            })
          ).text,
        ),
      );
    const stamp = randomUUID().slice(0, 8);
    const edits = [
      {
        deviceId: deviceIds[0],
        field: 'annotatedAssetId',
        mode: 'replace',
        value: `IB5-A-${stamp}`,
        baselineValue: current.get(deviceIds[0]).annotatedAssetId ?? null,
      },
      {
        deviceId: deviceIds[1],
        field: 'annotatedAssetId',
        mode: 'replace',
        value: `IB5-B-${stamp}`,
        baselineValue: current.get(deviceIds[1]).annotatedAssetId ?? null,
      },
      {
        deviceId: deviceIds[0],
        field: 'notes',
        mode: 'replace',
        value: `IB5 note ${stamp}`,
        baselineValue: current.get(deviceIds[0]).notes ?? null,
      },
    ];
    const preview = await api(
      '/api/devices/updates/edit-previews',
      { method: 'POST', body: { edits } },
      [201],
    );
    assert.deepEqual(
      [
        preview.selected,
        preview.eligible,
        preview.conflicts,
        preview.fieldChanges,
      ],
      [2, 2, 0, 3],
      JSON.stringify(preview),
    );
    // The first PATCH of the job is refused. That device keeps its old values.
    await addFault({
      kind: 'status',
      method: 'directory.chromeosdevices.patch',
      status: 400,
      reason: 'invalid',
      count: 1,
    });
    const receipt = await api(
      `/api/devices/updates/previews/${preview.previewId}/confirm`,
      {
        method: 'POST',
        body: { manifestDigest: preview.manifestDigest, acknowledged: true },
      },
      [200, 201],
    );
    const executionRow = await waitJobExecution(
      receipt,
      ['completed', 'completed-with-errors'],
      'The edit list job',
    );
    assert.equal(
      executionRow.status,
      'completed-with-errors',
      `One device is refused. ${JSON.stringify(executionRow)}`,
    );
    const file = await resultsOf(executionRow);
    assert.equal(file.status, 'completed-with-errors', JSON.stringify(file));
    assert.equal(
      file.failure.length,
      1,
      `The refused device is one item. ${JSON.stringify(file.failure)}`,
    );
    assert.equal(
      file.success.length,
      1,
      `The written device is one item. ${JSON.stringify(file.success)}`,
    );
    const refusedDevices = new Set(entryIds(file.failure));
    const refused = failureFor(file, [...refusedDevices][0]);
    assert.equal(
      typeof refused?.error,
      'string',
      `The refused PATCH settles a definite failure. ${JSON.stringify(file.failure)}`,
    );
    assert.notEqual(
      refused?.error,
      'unknown',
      `The refused PATCH is not left for a read-back. ${JSON.stringify(file.failure)}`,
    );
    const written = file.success;
    const readDevice = async (deviceId) =>
      JSON.parse(
        (
          await mockGoogleGet({
            mock,
            host: 'admin.googleapis.com',
            path: `/admin/directory/v1/customer/${encodeURIComponent(customer)}/devices/chromeos/${encodeURIComponent(deviceId)}`,
            token,
          })
        ).text,
      );
    const [refusedDevice] = refusedDevices;
    const kept = await readDevice(refusedDevice);
    assert.equal(
      kept.annotatedAssetId ?? null,
      current.get(refusedDevice).annotatedAssetId ?? null,
      'The refused device keeps its old Asset tag.',
    );
    assert.equal(
      kept.notes ?? null,
      current.get(refusedDevice).notes ?? null,
      'The refused device keeps its old Notes.',
    );
    const done = await readDevice(entryId(written[0]));
    const requested = edits.find(
      (edit) =>
        edit.deviceId === entryId(written[0]) &&
        edit.field === 'annotatedAssetId',
    );
    assert.equal(
      done.annotatedAssetId,
      requested.value,
      'The other device holds its new Asset tag.',
    );
    results.push(
      'one edit list writes two Asset tags and one Notes value on two devices, a refused device keeps its old values, and the execution ends completed-with-errors with one item per device: pass',
    );
  }

  // B5 acceptance 5 (design section 4, Deprovision): a 12 s hang loses the answer of a status change
  // that Google applied. The worker reads the status back, settles the operation succeeded, and the
  // mock device holds the reason of the job. This block runs last, because it deprovisions its device.
  {
    const clock = await control('/clock');
    assert.ok(
      clock.scale <= 50,
      `The hang test needs a scale of at most 50: ${clock.scale}`,
    );
    const target = (
      await migrator.query(
        `SELECT device_id FROM cc.devices
          WHERE customer_id=$1 AND removed_at IS NULL AND status='ACTIVE'
          ORDER BY device_id LIMIT 1`,
        [customer],
      )
    ).rows[0];
    assert.ok(target, 'The mock stack holds an ACTIVE device to deprovision.');
    let hang;
    try {
      const { receipt } = await statusJob({
        devices: [target.device_id],
        statusAction: 'deprovision',
        reason: deprovisionReason,
        prepare: async () => {
          hang = await addFault({
            kind: 'hang',
            method: 'directory.chromeos.batchChangeStatus',
            ms: Math.ceil(12_000 * clock.scale),
            count: 2,
          });
        },
      });
      const executionRow = await waitJobExecution(
        receipt,
        ['completed'],
        'The Deprovision job',
      );
      const execution = await waitExecution(
        await kestraExecutionIdFor(receipt),
      );
      assert.equal(
        execution.state.current,
        'SUCCESS',
        JSON.stringify(execution),
      );
      const rule = (await faults()).find((one) => one.id === hang.id);
      assert.equal(
        rule.remaining,
        1,
        'The rule accepted exactly one Deprovision part.',
      );
      const file = await resultsOf(executionRow);
      assert.equal(file.status, 'completed', JSON.stringify(file));
      assert.deepEqual(entryIds(file.success), [target.device_id]);
      assert.deepEqual(file.failure, []);
      const written = successFor(file, target.device_id);
      // The write answer was lost, so the DEPROVISIONED status comes from the read-back. The mock
      // device read below proves the observation.
      assert.equal(
        written?.status,
        'DEPROVISIONED',
        JSON.stringify(file.success),
      );
      // The mock device holds the status and the reason that the job sent.
      const token = await mockToken(mock, writeScope);
      const answer = await mockGoogleGet({
        mock,
        host: 'admin.googleapis.com',
        path: `/admin/directory/v1/customer/${encodeURIComponent(customer)}/devices/chromeos/${encodeURIComponent(target.device_id)}`,
        token,
      });
      assert.equal(answer.status, 200, answer.text);
      const device = JSON.parse(answer.text);
      assert.equal(device.status, 'DEPROVISIONED');
      assert.equal(
        device.deprovisionReason,
        deprovisionReason,
        'The mock device holds the reason of the job.',
      );
      results.push(
        'a 12 s hang on a Deprovision part reads the applied status back as succeeded, and the mock device holds the reason of the job: pass',
      );
    } finally {
      await clearFaults();
    }
  }

  await clearFaults();
  return results;
}
