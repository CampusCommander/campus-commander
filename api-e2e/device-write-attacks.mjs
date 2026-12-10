import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import https from 'node:https';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * Card B10h: the adversarial attacks of the device-write slice on admin-sdk-mock, moved to the job
 * batch pipeline. One fresh installation runs the P2 checks first and then this module when
 * `CC_Q1_ATTACKS=1`. Every attack reads durable state: the job header and batch rows in Postgres,
 * the job operations route, the batch result files, the mock rule list, Kestra executions, and API
 * answers. A failed attack records a minimal reproduction and never changes product code.
 *
 * `CC_Q1_ATTACKS_ONLY` names a comma-separated subset for development. The card contract runs
 * every attack with the variable unset.
 */

const terminalJobStates = new Set([
  'completed',
  'completed-with-errors',
  'failed',
  'needs-review',
]);
const terminalExecutionStates = new Set([
  'SUCCESS',
  'WARNING',
  'FAILED',
  'KILLED',
  'CANCELLED',
]);
/** Addendum section 4.3: a batch in these states holds its final result version. */
const finalBatchStates = new Set([
  'settled',
  'awaiting-devices',
  'cancelled',
  'skipped',
]);
const PATCH_METHOD = 'directory.chromeosdevices.patch';
const GET_METHOD = 'directory.chromeosdevices.get';
const COUNTER_COUNT = 1_000_000;
const VALUE_MAX = 200;

/** A recorder keeps every check and its durable evidence for the hand-off. */
function recorder(id, title) {
  const checks = [];
  const observations = {};
  return {
    id,
    title,
    checks,
    observations,
    check(label, condition, detail) {
      checks.push({ label, pass: Boolean(condition), detail });
    },
    observe(name, value) {
      observations[name] = value;
    },
    result() {
      const failed = checks.filter((check) => !check.pass);
      // An observations-only attack has no acceptance item. `observed` says so.
      // An attack with a ruled Not verified window keeps its checks, and its
      // result never fails the run.
      const status =
        failed.length > 0
          ? 'fail'
          : observations.notVerified !== undefined
            ? 'unverified'
            : checks.length > 0
              ? 'pass'
              : observations.observationOnly === true
                ? 'observed'
                : 'unverified';
      return { id, title, status, checks, observations };
    },
  };
}

function cookieValue(headers, name) {
  const entries = headers['set-cookie'] ?? [];
  const match = entries.find((entry) => entry.startsWith(`${name}=`));
  return match === undefined ? null : match.split(';')[0];
}

function cookieHeader(headers) {
  return (headers['set-cookie'] ?? [])
    .map((entry) => entry.split(';')[0])
    .join('; ');
}

/** Wait for one condition. The caller names the state that never arrived. */
async function waitUntil(
  label,
  read,
  { timeout = 60_000, interval = 250 } = {},
) {
  const deadline = Date.now() + timeout;
  let value;
  let error;
  for (;;) {
    try {
      value = await read();
      error = undefined;
      if (value) return value;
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

function parseJson(text, label) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label} did not answer JSON: ${text.slice(0, 500)}`);
  }
}

/**
 * The terminal read of one job. A job that does not reach a terminal status in time throws, so an
 * attack that awaits this read never passes with the job still open (card B10h review R3).
 */
export function createJobTerminal({ readJob, wait = waitUntil }) {
  return (jobId, timeout = 600_000) =>
    wait(
      `The job ${jobId} did not end`,
      async () => {
        const job = await readJob(jobId);
        return job && terminalJobStates.has(job.status) ? job : null;
      },
      { timeout, interval: 500 },
    );
}

/**
 * The completion boundary of S15.2: batch 0 of H settles, J completes, and H reaches a terminal
 * state. H that stays open rejects this read, so the attack never passes with H still open
 * (card B10h review R3).
 */
export async function awaitS15Completion({
  rec,
  db,
  jobTerminal,
  wait = waitUntil,
  jobHId,
  jobJId,
}) {
  const settledFirst = await wait(
    'Batch 0 of H did not settle',
    async () => (await db.batches(jobHId))[0]?.settled_at ?? null,
    { timeout: 300_000, interval: 100 },
  );
  rec.observe('batch0SettledAt', settledFirst);
  const jobJ = await jobTerminal(jobJId, 600_000);
  rec.observe('jobJ', { status: jobJ.status, succeeded: jobJ.succeeded });
  rec.check(
    'J then runs to completion beside the throttled job',
    jobJ.status === 'completed',
    jobJ.status,
  );
  // H survives the removed hold. The attack awaits its end, or it fails with H still open.
  const jobH = await jobTerminal(jobHId, 900_000);
  const batchesH = await db.batches(jobHId);
  rec.observe('jobH', {
    status: jobH.status,
    batches: batchesH.map((one) => [one.batch, one.status, one.close_reason]),
  });
  return { jobJ, jobH, batchesH };
}

/**
 * A no-op batch start answers `done` and claims nothing (addendum section 6.1). One dispatch answer
 * is required: an execution without one proves nothing, and an answer such as `settled` or
 * `attempt-fenced` proves that the start processed the batch (card B10h review R1).
 */
export function noOpDispatchPassed(answers) {
  return (
    Array.isArray(answers) &&
    answers.length > 0 &&
    answers.every((entry) => entry?.body?.outcome === 'done')
  );
}

/**
 * The retry sums of one job from the final result version of each batch (addendum sections 2.5 and
 * 6.3). The evidence is final only when the terminal wait succeeded, the job is terminal, every
 * batch ended, and every published version holds its result file at the version that the batch
 * names. A batch that sent nothing keeps version 0 and no file, and adds no retries.
 * (card B10h review R2).
 */
export function retryEvidence({ job, files, waitError = null }) {
  if (waitError !== null)
    return {
      status: 'unavailable',
      reason: `The job did not reach a terminal state: ${waitError}`,
    };
  if (job == null || !terminalJobStates.has(job.status))
    return {
      status: 'unavailable',
      reason: `The job is ${job?.status ?? 'missing'}, not terminal.`,
    };
  let quota = 0;
  let transient = 0;
  let operations = 0;
  const versions = [];
  for (const entry of files) {
    if (!finalBatchStates.has(entry.status))
      return {
        status: 'incomplete',
        reason: `Batch ${entry.batch} is ${entry.status}, not final.`,
      };
    if (Number(entry.version) === 0) {
      if (entry.status === 'settled' || entry.status === 'awaiting-devices')
        return {
          status: 'incomplete',
          reason: `Batch ${entry.batch} ended ${entry.status} without a result version.`,
        };
      continue;
    }
    if (entry.file === null)
      return {
        status: 'incomplete',
        reason: `Batch ${entry.batch} names version ${entry.version} without a result file.`,
      };
    if (Number(entry.file.version) !== Number(entry.version))
      return {
        status: 'incomplete',
        reason: `The file of batch ${entry.batch} is version ${entry.file.version}, not ${entry.version}.`,
      };
    if ((entry.file.sending ?? []).length > 0)
      return {
        status: 'incomplete',
        reason: `The file of batch ${entry.batch} still lists a sending request.`,
      };
    const items = entry.file.items ?? [];
    const pending = items.filter((item) => item.outcome === 'pending');
    if (pending.length > 0)
      return {
        status: 'incomplete',
        reason: `The file of batch ${entry.batch} holds ${pending.length} pending items.`,
      };
    for (const item of items) {
      quota += item.quotaRetries ?? 0;
      transient += item.transientRetries ?? 0;
      operations += 1;
    }
    versions.push(Number(entry.version));
  }
  return { status: 'final', quota, transient, operations, versions };
}

/**
 * The harness session of one review identity. A 401 re-signs the identity,
 * because a Redis restart removes every session (scope item 11).
 */
function createSessions({ request, ca, publicOrigin }) {
  const signIn = async (identity) => {
    const start = await request(`${publicOrigin}/api/auth/login`, { ca });
    assert.equal(start.status, 303, start.text);
    const login = cookieValue(start.headers, '__Host-cc-login');
    assert.ok(login, 'The sign-in start set no login cookie.');
    const authorize = new URL(start.headers.location);
    authorize.searchParams.set('review_identity', identity);
    const granted = await request(authorize, { ca });
    assert.equal(granted.status, 303, granted.text);
    const finish = await request(new URL(granted.headers.location), {
      ca,
      cookie: login,
    });
    assert.equal(finish.status, 303, finish.text);
    const session = cookieValue(finish.headers, '__Host-cc-session');
    assert.ok(session, `Sign-in for ${identity} set no session cookie.`);
    const state = await request(`${publicOrigin}/api/auth/session`, {
      ca,
      cookie: session,
    });
    assert.equal(state.status, 200, state.text);
    const body = parseJson(state.text, 'The session read');
    return {
      identity,
      cookie: session,
      csrfToken: body.csrfToken,
      identityId: body.identity.id,
    };
  };
  return { signIn };
}

/** The mock control API: the faults list is the counter and the send barrier. */
function createMock({ mock }) {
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
    const text = response.status === 204 ? '' : await response.text();
    assert.ok(
      [200, 201, 204].includes(response.status),
      `The mock control API answered ${response.status} for ${path}: ${text}`,
    );
    return text === '' ? null : JSON.parse(text);
  };
  const clearFaults = () =>
    control(`/domains/${mock.customerId}/faults`, { method: 'DELETE' });
  const addFault = (rule) =>
    control(`/domains/${mock.customerId}/faults`, {
      method: 'POST',
      body: rule,
    });
  const faults = () => control(`/domains/${mock.customerId}/faults`);
  /** The counter goes first: a status rule before it would answer unseen calls. */
  const addCounter = () =>
    addFault({
      kind: 'hang',
      method: PATCH_METHOD,
      ms: 1,
      count: COUNTER_COUNT,
    });
  const patchCounter = async () => {
    const list = await faults();
    const counter = list.find(
      (fault) =>
        fault.rule.kind === 'hang' &&
        fault.rule.method === PATCH_METHOD &&
        fault.rule.count === COUNTER_COUNT,
    );
    assert.ok(counter, 'The PATCH counter is missing from the rule list.');
    return counter;
  };
  const patchCount = async () =>
    COUNTER_COUNT - (await patchCounter()).remaining;
  const remainingOf = async (id) => {
    const list = await faults();
    return list.find((fault) => fault.id === id)?.remaining ?? null;
  };
  const waitRemaining = async (id, expected, timeout = 60000) =>
    waitUntil(
      `The fault rule ${id} did not read ${expected}`,
      async () => (await remainingOf(id)) === expected,
      { timeout },
    );
  return {
    control,
    clearFaults,
    addFault,
    faults,
    addCounter,
    patchCounter,
    patchCount,
    remainingOf,
    waitRemaining,
  };
}

/** The operation number of one operation answer ID, with or without its field suffix. */
function operationNumberOf(operationId) {
  const parts = String(operationId).split('-');
  return Number(/^\d+$/.test(parts.at(-1)) ? parts.at(-1) : parts.at(-2));
}

/** The batch number that holds one operation number (addendum section 2.2). */
function batchOf(batchRows, operationNumber) {
  const batch = batchRows.find(
    (row) =>
      operationNumber >= Number(row.first_item) &&
      operationNumber < Number(row.first_item) + Number(row.item_count),
  );
  return batch === undefined ? null : Number(batch.batch);
}

/**
 * The fixture database around the job batch pipeline (addendum sections 2.2, 2.5, and 10). The job
 * header and the batch rows come from Postgres, the operations come from the production route, and
 * the retry counts come from the final result file of each batch.
 */
export function createDb({
  migrator,
  customer,
  operations: operationsRoute,
  readArtifact,
  artifactsRoot,
}) {
  const query = (text, values = []) => migrator.query(text, values);
  const row = async (text, values = []) => (await query(text, values)).rows[0];
  const jobColumns = `job_id,display_id,kind,status,failure,revision,created_at,admitted_at,
    started_at,finished_at,succeeded,failed,unknown,skipped,cancelled,expired,target_count,
    correlation_id,batch_size,batch_count,last_dispatched_at,cancel_requested_at`;
  const job = (jobId) =>
    row(`SELECT ${jobColumns} FROM cc.jobs WHERE job_id=$1`, [jobId]);
  const jobByDisplay = (displayId) =>
    row(
      `SELECT ${jobColumns} FROM cc.jobs WHERE customer_id=$1 AND display_id=$2`,
      [customer, displayId],
    );
  const batches = async (jobId) =>
    (
      await query(
        `SELECT batch,first_item,item_count,status,attempt_id,attempt_count,execution_id,
          start_deadline_at,lease_expires_at,claimed_at,heartbeat_at,input_artifact_id,
          result_artifact_id,result_version,succeeded,failed,unknown,skipped,cancelled,expired,
          issued,close_reason,stop_reason,settled_at,changed_at
         FROM cc.job_batches WHERE job_id=$1 ORDER BY batch`,
        [jobId],
      )
    ).rows;
  /**
   * One page of the operations route, mapped to the flat shape that the attacks read. The route
   * answers one row per changed field, and every attack changes one field, so one row names one
   * operation. The batch number comes from the batch rows, because the route does not carry it.
   */
  const operations = async (jobId) => {
    assert.ok(
      typeof operationsRoute === 'function',
      'The fixture database needs the operations route.',
    );
    const header = await row('SELECT display_id FROM cc.jobs WHERE job_id=$1', [
      jobId,
    ]);
    assert.ok(header, `The job ${jobId} is missing from the job table.`);
    const [page, batchRows] = await Promise.all([
      operationsRoute(header.display_id),
      batches(jobId),
    ]);
    return page.operations.map((one) => {
      const operationNumber = operationNumberOf(one.operationId);
      return {
        operation_number: operationNumber,
        batch: batchOf(batchRows, operationNumber),
        field: one.field,
        device_id: one.deviceId,
        serial_number: one.serialNumber,
        status: one.outcome,
        outcome_reason: one.outcomeReason,
        google_status: one.googleStatus,
        google_reason: one.googleReason,
        verified_by: one.verifiedBy,
        observed_value: one.observedValue,
        requested_value: one.requestedValue,
        baseline_value: one.baselineValue,
        updated_at: one.updatedAt,
      };
    });
  };
  const readFileOf = async (descriptor) => {
    if (typeof readArtifact === 'function')
      return readArtifact(descriptor.locator, descriptor);
    assert.ok(
      typeof artifactsRoot === 'string',
      'The fixture database needs the artifacts location.',
    );
    return JSON.parse(
      await readFile(join(artifactsRoot, descriptor.locator), 'utf8'),
    );
  };
  /**
   * Every batch with its result pointer, in batch order (addendum sections 2.5 and 6.3). A batch
   * that sent nothing keeps version 0 and no pointer. The file is read only when the pointer
   * exists, so a missing pointer stays visible to the caller.
   */
  const resultFiles = async (jobId) => {
    const rows = (
      await query(
        `SELECT b.batch,b.status,b.result_version,b.result_artifact_id,
           a.id AS artifact_id,a.locator
         FROM cc.job_batches b LEFT JOIN cc.artifacts a ON a.id=b.result_artifact_id
         WHERE b.job_id=$1 ORDER BY b.batch`,
        [jobId],
      )
    ).rows;
    const files = [];
    for (const descriptor of rows)
      files.push({
        batch: Number(descriptor.batch),
        status: descriptor.status,
        version: Number(descriptor.result_version),
        pointer:
          descriptor.artifact_id ?? descriptor.result_artifact_id ?? null,
        file:
          descriptor.artifact_id == null ? null : await readFileOf(descriptor),
      });
    return files;
  };
  const overlay = async (deviceId) =>
    row(
      `SELECT value,observed_at,source,job_id,operation_number,expires_at
       FROM cc.device_write_overlays WHERE customer_id=$1 AND device_id=$2
         AND field='annotatedLocation'`,
      [customer, deviceId],
    );
  const device = async (deviceId) =>
    row(
      `SELECT device_id,serial_number,annotated_location,annotated_location_observed_at,
        last_entity_sync,removed_at,record_version
       FROM cc.devices WHERE customer_id=$1 AND device_id=$2`,
      [customer, deviceId],
    );
  const publications = async (jobId) =>
    (
      await query(
        `SELECT publication_id,revision,status_changed,device_ids,removed_ids,batch,created_at
         FROM cc.job_publications WHERE job_id=$1 ORDER BY publication_id`,
        [jobId],
      )
    ).rows;
  const syncState = () =>
    row(
      `SELECT failure,failure_requested_by,telemetry_failure,
        telemetry_failure_requested_by,generation,device_count,observed_at,checked_at
       FROM cc.device_sync_state WHERE customer_id=$1`,
      [customer],
    );
  const writeJobCount = async (previewId) =>
    Number(
      (
        await row(
          `SELECT count(*)::integer AS count FROM cc.jobs j
            JOIN cc.device_update_jobs u ON u.job_id=j.job_id WHERE u.preview_id=$1`,
          [previewId],
        )
      ).count,
    );
  return {
    query,
    row,
    job,
    jobByDisplay,
    operations,
    batches,
    resultFiles,
    overlay,
    device,
    publications,
    syncState,
    writeJobCount,
  };
}

function createKestra({ kestra }) {
  const headers = { authorization: kestra.authorization };
  const execution = async (executionId) => {
    const response = await fetch(
      `${kestra.origin}/api/v1/main/executions/${executionId}`,
      { headers, signal: AbortSignal.timeout(10_000) },
    );
    assert.equal(
      response.status,
      200,
      `The Kestra execution read answered ${response.status}.`,
    );
    return response.json();
  };
  const waitExecution = async (executionId, timeout = 600_000) =>
    waitUntil(
      `Execution ${executionId} did not end`,
      async () => {
        const current = await execution(executionId);
        return terminalExecutionStates.has(current.state.current)
          ? current
          : null;
      },
      { timeout, interval: 500 },
    );
  const start = async (flowId, inputs) => {
    const form = new FormData();
    for (const [key, value] of Object.entries(inputs))
      if (value !== undefined) form.set(key, String(value));
    const response = await fetch(
      `${kestra.origin}/api/v1/main/executions/campus.application/${flowId}`,
      { method: 'POST', headers, body: form },
    );
    const text = await response.text();
    assert.equal(
      response.status,
      200,
      `The Kestra start answered ${response.status}: ${text}`,
    );
    return JSON.parse(text).id;
  };
  const search = async (flowId, size = 100) => {
    const response = await fetch(
      `${kestra.origin}/api/v1/main/executions/search?namespace=campus.application&flowId=${flowId}&size=${size}&sort=state.startDate:desc`,
      { headers, signal: AbortSignal.timeout(10_000) },
    );
    assert.equal(
      response.status,
      200,
      `The Kestra execution search answered ${response.status}.`,
    );
    return (await response.json()).results ?? [];
  };
  /** Every task output of an execution, including a ForEach iteration's tasks. */
  const taskOutputs = (detail) => {
    const out = [];
    const walk = (runs = []) => {
      for (const run of runs) {
        out.push({
          taskId: run.taskId,
          value: run.value,
          state: run.state?.current ?? null,
          outputs: run.outputs ?? null,
        });
        if (Array.isArray(run.taskRunList)) walk(run.taskRunList);
      }
    };
    walk(detail.taskRunList ?? []);
    return out;
  };
  const responseBody = (entry) => {
    const outputs = entry.outputs;
    if (outputs == null) return null;
    const body = outputs.body ?? outputs;
    if (typeof body === 'string') {
      try {
        return JSON.parse(body);
      } catch {
        return body;
      }
    }
    return body;
  };
  return {
    start,
    execution,
    waitExecution,
    search,
    taskOutputs,
    responseBody,
    async waitReady(timeout = 180_000) {
      return waitUntil(
        'Kestra did not answer after the restart',
        async () => {
          try {
            const response = await fetch(
              `${kestra.origin}/api/v1/main/flows/search?size=1`,
              { headers, signal: AbortSignal.timeout(2000) },
            );
            return response.ok;
          } catch {
            return false;
          }
        },
        { timeout, interval: 500 },
      );
    },
  };
}

/** The job settings of one customer, read and saved through the production routes (card B8). */
export function createJobSettings({ api, session, customer }) {
  const read = () => api.json(session, '/api/job-settings');
  const save = (state, settings) =>
    api.json(
      session,
      '/api/job-settings',
      {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          customerId: customer,
          expectedRevision: state.revision,
          settings,
        },
      },
      [200, 201],
    );
  // A restored save repeats the saved revision, or the effective values when the customer saved
  // none. The installer concurrency stays with the installer, so it restores as a null value.
  const snapshot = (state) =>
    state.settings ?? { ...state.effective, batchConcurrency: null };
  const restore = async (settings) => {
    const state = await read();
    await save(state, settings);
  };
  return { read, save, snapshot, restore };
}

/**
 * The seed of one write job through the production preview and confirm routes. The job stores the
 * batch size at confirmation (addendum section 2.4), so a seed that needs another batch count saves
 * the job batch size first and restores the earlier revision after the confirmation.
 */
export function createSeeder({ db, api, session, customer }) {
  const settings = createJobSettings({ api, session, customer });
  return async function seedJob({
    devices,
    value,
    mode = 'replace',
    batchSize = devices.length,
    waitForStart = true,
  }) {
    assert.ok(devices.length >= 1, 'A seeded job needs at least one device.');
    assert.ok(
      Number.isInteger(batchSize) && batchSize >= 1 && batchSize <= 1000,
      'A seeded job needs a batch size from 1 to 1000.',
    );
    const change =
      mode === 'clear'
        ? { field: 'annotatedLocation', mode }
        : { field: 'annotatedLocation', mode, value };
    const batchCount = Math.ceil(devices.length / batchSize);
    const state = await settings.read();
    const defaultCount = Math.ceil(
      devices.length / state.effective.jobBatchSize,
    );
    const restore =
      batchCount === defaultCount ? null : settings.snapshot(state);
    if (restore !== null)
      await settings.save(state, {
        ...state.effective,
        batchConcurrency: state.settings?.batchConcurrency ?? null,
        jobBatchSize: batchSize,
      });
    let prepared;
    let receipt;
    try {
      const gridId = randomUUID();
      await api.json(session, '/api/devices/selection/ops', {
        method: 'POST',
        body: {
          gridId: 'devices',
          tabId: gridId,
          ops: [{ op: 'select', ids: devices }],
        },
      });
      prepared = await api.json(
        session,
        '/api/devices/updates/previews',
        {
          method: 'POST',
          body: { gridId: 'devices', tabId: gridId, changes: [change] },
        },
        [201],
      );
      assert.equal(
        prepared.eligible,
        devices.length,
        `The preview holds ${prepared.eligible} eligible devices, not ${devices.length}.`,
      );
      receipt = await api.json(
        session,
        `/api/devices/updates/previews/${prepared.previewId}/confirm`,
        {
          method: 'POST',
          body: { manifestDigest: prepared.manifestDigest, acknowledged: true },
        },
        [200, 201],
      );
    } finally {
      if (restore !== null) await settings.restore(restore);
    }
    const record = {
      jobId: receipt.jobId,
      displayId: receipt.displayId,
      previewId: prepared.previewId,
      batchCount,
    };
    if (!waitForStart) return { ...record, executionId: null };
    const started = await waitUntil(
      'The job service did not start the seeded job',
      async () => {
        const rows = await db.batches(receipt.jobId);
        const running = rows.find((one) => one.execution_id !== null);
        if (running) return running;
        const header = await db.job(receipt.jobId);
        assert.notEqual(
          header?.status,
          'failed',
          `The job service failed the seeded job: ${header?.failure}`,
        );
        return null;
      },
      { timeout: 180_000, interval: 250 },
    );
    return { ...record, executionId: started.execution_id };
  };
}

/** One API helper around a session. A 401 re-signs and replays once. */
function createApi({ request, ca, publicOrigin, sessions }) {
  const call = async (
    session,
    path,
    { method = 'GET', body, headers = {} } = {},
  ) => {
    const send = () =>
      request(`${publicOrigin}${path}`, {
        ca,
        cookie: session.cookie,
        method,
        body,
        headers: {
          ...(method === 'GET'
            ? {}
            : { origin: publicOrigin, 'x-csrf-token': session.csrfToken }),
          ...headers,
        },
      });
    let response = await send();
    if (response.status === 401) {
      const fresh = await sessions.signIn(session.identity);
      Object.assign(session, fresh);
      response = await send();
    }
    return response;
  };
  const json = async (session, path, options = {}, expected = [200]) => {
    const response = await call(session, path, options);
    assert.ok(
      expected.includes(response.status),
      `${options.method ?? 'GET'} ${path} answered ${response.status}: ${response.text.slice(0, 800)}`,
    );
    return bodyOf(response);
  };
  return { call, json };
}

export async function runDeviceWriteAttacks(options) {
  const {
    docker,
    mock,
    kestra,
    migrator,
    redis,
    request,
    ca,
    publicOrigin,
    customer,
    restartApi,
    restartWorker,
    redisName,
    kestraName,
    workerName,
    connectRedis,
    restartRedis,
    artifactsRoot,
  } = options;
  const faults = createMock({ mock });
  const kestraApi = createKestra({ kestra });
  const sessions = createSessions({ request, ca, publicOrigin });
  const api = createApi({ request, ca, publicOrigin, sessions });
  const admin = await sessions.signIn('administrator');
  const db = createDb({
    migrator,
    customer,
    artifactsRoot,
    operations: async (displayId) =>
      api.json(
        admin,
        `/api/jobs/${encodeURIComponent(displayId)}/operations?limit=1000`,
      ),
  });
  const seedJob = createSeeder({ db, api, session: admin, customer });
  const jobSettings = createJobSettings({ api, session: admin, customer });

  // Scope item 2: subscribe to the entity channel and the job channel for the whole run.
  const events = [];
  const subscribers = [];
  /** A subscriber for one Redis client. A restart replaces its port. */
  const subscribeOn = async (client) => {
    const next = client.duplicate();
    next.on('error', () => undefined);
    if (!next.isOpen) await next.connect();
    await next.subscribe(`cc:entity-events:${customer}`, (message) => {
      try {
        events.push({
          channel: 'entity',
          at: Date.now(),
          event: JSON.parse(message),
        });
      } catch {
        /* A malformed message is visible in the count and the hand-off. */
      }
    });
    await next.subscribe(`cc:job-events:${customer}`, (message) => {
      try {
        events.push({
          channel: 'job',
          at: Date.now(),
          event: JSON.parse(message),
        });
      } catch {
        /* A malformed message is visible in the count and the hand-off. */
      }
    });
    return next;
  };
  const resubscribe = async (client) => {
    // A replacement subscriber must stay in the tracking list, or the finalizer
    // cannot close it and the process never ends.
    const previous = subscribers.splice(0);
    let next;
    try {
      next = await subscribeOn(client);
    } catch (error) {
      // Keep the old subscribers tracked, so the finalizer still closes them.
      subscribers.push(...previous);
      throw error;
    }
    subscribers.push(next);
    // The old connections point at the stopped server. A command such as QUIT
    // would queue on a reconnect that never completes, so close them directly.
    for (const one of previous) one.destroy();
    return next;
  };
  const subscriber = await subscribeOn(await connectRedis());
  subscribers.push(subscriber);
  // Clients this run creates. The finally closes them, or the process never ends.
  const ownedClients = [];
  const trackClient = (client) => {
    ownedClients.push(client);
    return client;
  };
  // The Devices streams of S14. The finally closes them even if the attack fails.
  const streamClients = [];
  const trackStream = (stream) => {
    streamClients.push(stream);
    return stream;
  };

  const allDevices = (
    await db.query(
      'SELECT device_id FROM cc.devices WHERE customer_id=$1 AND removed_at IS NULL ORDER BY device_id',
      [customer],
    )
  ).rows.map((row) => row.device_id);
  // The first devices belong to the P2 checks. Each attack takes fresh ones.
  let cursor = Math.min(12, Math.max(0, allDevices.length - 1));
  const takeDevices = (count) => {
    assert.ok(
      cursor + count <= allDevices.length,
      `The inventory holds no ${count} fresh devices for an attack.`,
    );
    const taken = allDevices.slice(cursor, cursor + count);
    cursor += count;
    return taken;
  };

  const nothingToVerify = [];
  const results = [];
  const runAttack = async (id, title, body) => {
    if (only.length > 0 && !only.includes(id)) return null;
    const rec = recorder(id, title);
    const startedAt = Date.now();
    await faults.clearFaults().catch(() => undefined);
    try {
      await body(rec);
    } catch (error) {
      rec.check('The attack ran to its end', false, error.message);
      rec.observe('error', error.stack ?? error.message);
    } finally {
      // Every attack leaves the installation usable, whatever it observed.
      try {
        docker('unpause', redisName);
      } catch {
        /* The container was not paused. */
      }
      try {
        docker('start', kestraName);
      } catch {
        /* The container is running. */
      }
      try {
        docker('start', workerName);
      } catch {
        /* The container is running. */
      }
      await faults.clearFaults().catch(() => undefined);
      rec.observe(
        'durationSeconds',
        Math.round((Date.now() - startedAt) / 1000),
      );
      results.push(rec.result());
      // A long run prints each attack as it ends, so a stall is visible.
      for (const check of rec.checks)
        process.stdout.write(
          `Q1B ${id} ${check.pass ? 'PASS' : 'FAIL'} ${check.label}` +
            (check.pass
              ? ''
              : ` :: ${JSON.stringify(check.detail).slice(0, 1200)}`) +
            '\n',
        );
      if (rec.observations.error)
        process.stdout.write(`Q1B ${id} ERROR ${rec.observations.error}\n`);
      process.stdout.write(
        `Q1B ${id} end ${rec.observations.durationSeconds}s\n`,
      );
    }
    return rec.result();
  };

  const only = String(process.env.CC_Q1_ATTACKS_ONLY ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);

  const identities = ['administrator', 'review-recipient', 'review-observer'];

  try {
    return await runCatalog({
      ...options,
      admin,
      api,
      db,
      faults,
      kestraApi,
      seedJob,
      jobSettings,
      sessions,
      events,
      subscriber,
      takeDevices,
      runAttack,
      results,
      nothingToVerify,
      docker,
      redisName,
      kestraName,
      workerName,
      restartApi,
      restartWorker,
      connectRedis,
      subscribeOn,
      resubscribe,
      trackClient,
      trackStream,
      identities,
      only,
    });
  } finally {
    // The subscribers hold open sockets. Without this close the process never
    // ends. A graceful QUIT would queue on a reconnecting client, so destroy.
    for (const one of subscribers.splice(0)) {
      try {
        one.destroy();
      } catch {
        /* The client is already closed. */
      }
    }
    for (const one of ownedClients.splice(0)) {
      try {
        one.destroy();
      } catch {
        /* The client is already closed. */
      }
    }
    for (const stream of streamClients.splice(0)) {
      try {
        stream.close();
      } catch {
        /* The stream is already closed. */
      }
    }
  }
}
/** A JSON answer or a plain-text one, for a check that only records the body. */
function bodyOf(response) {
  try {
    return JSON.parse(response.text);
  } catch {
    return response.text;
  }
}

/** The card's attack catalog. Each item reads its durable outcome. */
async function runCatalog(context) {
  const {
    admin,
    api,
    db,
    faults,
    kestraApi,
    seedJob,
    jobSettings,
    sessions,
    events,
    takeDevices,
    runAttack,
    results,
    nothingToVerify,
    docker,
    redisName,
    kestraName,
    kestra,
    workerName,
    restartApi,
    restartWorker,
    connectRedis,
    restartRedis,
    subscribeOn,
    resubscribe,
    trackClient,
    trackStream,
    only,
    mock,
    customer,
    redis,
    publicOrigin,
    request,
    ca,
  } = context;

  const tabId = () => randomUUID();
  // The harness Redis client. Scope item 11 replaces it after a restart.
  let cache = redis;
  // A job that does not end in time throws. S15.2 awaits this read for H (card B10h review R3).
  const jobTerminal = createJobTerminal({ readJob: db.job });
  const apiJson = async (session, path, options = {}, expected = [200]) => {
    const response = await api.call(session, path, options);
    assert.ok(
      expected.includes(response.status),
      `${options.method ?? 'GET'} ${path} answered ${response.status}: ${response.text.slice(0, 800)}`,
    );
    return bodyOf(response);
  };
  const sessionNow = async (identity) => sessions.signIn(identity);
  const select = async (session, deviceIds) => {
    const grid = tabId();
    await apiJson(session, '/api/devices/selection/ops', {
      method: 'POST',
      body: {
        gridId: 'devices',
        tabId: grid,
        ops: [{ op: 'select', ids: deviceIds }],
      },
    });
    return grid;
  };
  // The preview request carries one change. The sheet sends the same shape (card U6).
  const preview = async (session, deviceIds, change) => {
    const grid = await select(session, deviceIds);
    return apiJson(
      session,
      '/api/devices/updates/previews',
      {
        method: 'POST',
        body: { gridId: 'devices', tabId: grid, changes: [change] },
      },
      [201],
    );
  };
  const confirm = async (session, previewId, digest) =>
    apiJson(
      session,
      `/api/devices/updates/previews/${previewId}/confirm`,
      { method: 'POST', body: { manifestDigest: digest, acknowledged: true } },
      [200, 201],
    );
  const refreshAll = async (session) =>
    apiJson(
      session,
      '/api/devices/sync',
      { method: 'POST', body: {} },
      [200, 201, 202],
    );
  const syncState = async (session) =>
    (await apiJson(session, '/api/devices/sync')).sync;
  const queryPage = async (session, options = {}) =>
    (
      await apiJson(session, '/api/devices/query', {
        method: 'POST',
        body: { limit: 50, offset: 0, ...options },
      })
    ).page;
  const byIds = async (session, deviceIds) =>
    (
      await apiJson(session, '/api/devices/by-ids', {
        method: 'POST',
        body: { deviceIds },
      })
    ).rows;
  const makeStale = async (deviceId, hours = 25) => {
    await db.query(
      `UPDATE cc.devices SET last_entity_sync=clock_timestamp()-($2||' hours')::interval
        WHERE customer_id=$1 AND device_id=$3`,
      [customer, String(hours), deviceId],
    );
  };
  /** Wait for the first batch row of one job that satisfies one predicate. */
  const waitBatch = (
    jobId,
    predicate,
    label,
    timeout = 600_000,
    interval = 250,
  ) =>
    waitUntil(
      label,
      async () => (await db.batches(jobId)).find(predicate) ?? null,
      { timeout, interval },
    );

  /**
   * One Kestra start of the `job_batch` flow, with the inputs that the production dispatcher sends
   * (addendum section 4.2). A duplicate or a stale start reuses the reserved attempt id.
   */
  const startBatch = (job, batch, overrides = {}) =>
    kestraApi.start('job_batch', {
      customerId: customer,
      jobId: job.job_id,
      kind: job.kind,
      batch: Number(batch.batch),
      attemptId: overrides.attemptId ?? batch.attempt_id,
      inputArtifactId: batch.input_artifact_id,
      correlationId: overrides.correlationId ?? job.correlation_id,
    });

  /** The dispatch task answers of one batch execution. */
  const dispatchAnswers = (detail) =>
    kestraApi
      .taskOutputs(detail)
      .filter((entry) => entry.taskId === 'dispatch')
      .map((entry) => ({
        taskId: entry.taskId,
        state: entry.state,
        body: kestraApi.responseBody(entry),
      }));
  const refreshJob = async (refreshJobId, timeout = 240_000) =>
    waitUntil(
      `The refresh job ${refreshJobId} did not end`,
      async () => {
        const row = await db.row(
          `SELECT j.job_id,j.display_id,j.status,j.failure FROM cc.jobs j
            WHERE j.customer_id=$1 AND j.job_id=$2`,
          [customer, refreshJobId],
        );
        return row && terminalJobStates.has(row.status) ? row : null;
      },
      { timeout, interval: 500 },
    );

  /**
   * The one event stream of one session. It carries the job feed and the device feed. Frames carry
   * the event type and payload.
   */
  const openStream = (session) => {
    const frames = [];
    let buffer = '';
    const target = new URL(`${publicOrigin}/api/events`);
    const stream = https.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname,
        method: 'GET',
        ca,
        headers: { cookie: session.cookie, accept: 'text/event-stream' },
      },
      (response) => {
        stream.status = response.statusCode;
        response.setEncoding('utf8');
        response.on('data', (chunk) => {
          buffer += chunk;
          for (;;) {
            const end = buffer.indexOf('\n\n');
            if (end < 0) break;
            const frame = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            const type = /^event: (.+)$/m.exec(frame)?.[1] ?? 'message';
            const data = /^data: (.+)$/m.exec(frame)?.[1];
            if (data === undefined) continue;
            try {
              frames.push({ type, data: JSON.parse(data), at: Date.now() });
            } catch {
              frames.push({ type, data, at: Date.now() });
            }
          }
        });
      },
    );
    stream.on('error', (error) => {
      stream.error = error?.message ?? String(error);
    });
    stream.on('timeout', () => {
      stream.error = 'timeout';
    });
    stream.end();
    // `status` and `error` land on the request object. The returned wrapper must
    // read them, or a gate on `status` can never pass.
    return {
      frames,
      close: () => stream.destroy(),
      get status() {
        return stream.status;
      },
      get error() {
        return stream.error;
      },
    };
  };

  /** The accepted value of one device from the grid read. */
  const rowOf = async (session, deviceId) => {
    const page = await byIds(session, [deviceId]);
    return Array.isArray(page) ? page[0] : page.rows?.[0];
  };

  // Scope item 2: the whole-run subscriptions. `events` collects entity and job messages.
  const jobEvents = events;
  /** Scope item 16: every throttled job, for the retry sums. */
  const throttledJobs = [];

  // ---------------------------------------------------------------------------
  // Scope item 3: duplicate submission (design:578).
  // ---------------------------------------------------------------------------
  await runAttack('S3', 'Duplicate submission of one preview', async (rec) => {
    const [deviceId] = takeDevices(1);
    await faults.addCounter();
    const prepared = await preview(admin, [deviceId], {
      field: 'annotatedLocation',
      mode: 'replace',
      value: 'Duplicate room',
    });
    const send = () =>
      api.call(
        admin,
        `/api/devices/updates/previews/${prepared.previewId}/confirm`,
        {
          method: 'POST',
          body: { manifestDigest: prepared.manifestDigest, acknowledged: true },
        },
      );
    const [first, second] = await Promise.all([send(), send()]);
    const third = await send();
    const answers = [first, second, third];
    rec.observe(
      'confirmAnswers',
      answers.map((answer) => ({
        status: answer.status,
        body: bodyOf(answer),
      })),
    );
    const statuses = answers.map((answer) => answer.status).sort();
    rec.check(
      'One confirm answers 201 and the other two answer 200',
      statuses.length === 3 &&
        statuses[0] === 200 &&
        statuses[1] === 200 &&
        statuses[2] === 201,
      statuses,
    );
    const jobIds = new Set(
      answers
        .filter((answer) => answer.status < 300)
        .map((answer) => bodyOf(answer).jobId),
    );
    rec.check('All three answers carry one jobId', jobIds.size === 1, [
      ...jobIds,
    ]);
    const jobId = [...jobIds][0];
    const job = await jobTerminal(jobId);
    rec.observe('job', {
      status: job.status,
      targetCount: job.target_count,
      succeeded: job.succeeded,
    });
    rec.check(
      'The write job table holds one row for the preview',
      (await db.writeJobCount(prepared.previewId)) === 1,
      await db.writeJobCount(prepared.previewId),
    );
    rec.check(
      'The PATCH count equals the device count',
      (await faults.patchCount()) === 1,
      await faults.patchCount(),
    );
  });

  // ---------------------------------------------------------------------------
  // Scope item 4: duplicate dispatch (design:966-974).
  // ---------------------------------------------------------------------------
  await runAttack('S4', 'Duplicate dispatch of one job', async (rec) => {
    const devices = takeDevices(2);
    await faults.addCounter();
    await faults.addFault({
      kind: 'hang',
      method: PATCH_METHOD,
      ms: 8000,
      count: 2,
    });
    const seeded = await seedJob({
      devices,
      value: 'Duplicate dispatch',
      batchSize: 1,
    });
    // The reservation is read before the batch runs, so the duplicate start can
    // post the reserved attempt after the batch settled.
    const reserved = await waitBatch(
      seeded.jobId,
      (one) => Number(one.batch) === 0 && one.attempt_id !== null,
      'The dispatcher did not reserve batch 0',
      120_000,
    );
    rec.observe('reservation', {
      batch: reserved.batch,
      attempt: reserved.attempt_id,
      executionId: reserved.execution_id,
      startDeadline: reserved.start_deadline_at,
    });
    await waitUntil(
      'No PATCH reached the mock',
      async () => (await faults.patchCount()) >= 1,
      { timeout: 120_000, interval: 100 },
    );
    await waitUntil(
      'The batch did not settle',
      async () => {
        const rows = await db.batches(seeded.jobId);
        return rows[0]?.status === 'settled';
      },
      { timeout: 120_000, interval: 250 },
    );
    const header = await db.job(seeded.jobId);
    // The second start posts the reserved attempt again, as a duplicate dispatcher would.
    const secondExecution = await startBatch(header, reserved, {
      correlationId: randomUUID(),
    });
    const [second, first] = await Promise.all([
      kestraApi.waitExecution(secondExecution),
      kestraApi.waitExecution(seeded.executionId),
    ]);
    const job = await jobTerminal(seeded.jobId);
    const outputs = dispatchAnswers(second);
    rec.observe('secondDispatchOutputs', outputs);
    rec.observe('executionStates', {
      first: first.state.current,
      second: second.state.current,
    });
    rec.check(
      'A dispatch task of the second start answers done',
      noOpDispatchPassed(outputs),
      outputs,
    );
    rec.check(
      'The second execution sends no PATCH',
      (await faults.patchCount()) === 2,
      await faults.patchCount(),
    );
    rec.check(
      'Both executions end SUCCESS',
      first.state.current === 'SUCCESS' && second.state.current === 'SUCCESS',
      {
        first: first.state.current,
        second: second.state.current,
      },
    );
    const after = await db.batches(seeded.jobId);
    const kept =
      Number(after[0].attempt_count) === 1 && after[0].status === 'settled';
    rec.check(
      'The batch keeps the attempt count of the first reservation',
      kept,
      {
        attemptCount: after[0].attempt_count,
        status: after[0].status,
      },
    );
    rec.observe('job', {
      status: job.status,
      succeeded: job.succeeded,
      failed: job.failed,
    });
  });

  /** Kill a container and wait until Docker reports it stopped. */
  const killContainer = async (name) => {
    docker('kill', name);
    await waitUntil(
      `The container ${name} did not stop`,
      async () =>
        docker('inspect', '--format', '{{.State.Running}}', name).trim() ===
        'false',
      { timeout: 20_000, interval: 100 },
    );
  };

  /** Record why a container did not become ready after a restart. */
  const containerDiagnosis = (rec, name) => {
    try {
      rec.observe(
        `${name}.state`,
        docker(
          'inspect',
          '--format',
          '{{.State.Status}} {{.State.ExitCode}}',
          name,
        ),
      );
    } catch (error) {
      rec.observe(`${name}.state`, error.message);
    }
    try {
      rec.observe(`${name}.logs`, docker('logs', '--tail', '40', name));
    } catch (error) {
      rec.observe(`${name}.logs`, error.message);
    }
  };

  /** The worker answers on a host port that a restart can change. */
  const workerHealthUrl = () =>
    `http://127.0.0.1:${docker('port', workerName, '3001/tcp').split(':').at(-1).trim()}/health/live`;

  /** Kestra answers on a host port that a restart can change. */
  const refreshKestraOrigin = () => {
    const port = docker('port', kestraName, '8080/tcp')
      .split(':')
      .at(-1)
      .trim();
    kestra.origin = `http://127.0.0.1:${port}`;
    return kestra.origin;
  };

  // ---------------------------------------------------------------------------
  // Scope items 5 and 6: an API restart between admission and start, and a stale token.
  // ---------------------------------------------------------------------------
  await runAttack(
    'S5',
    'API restart between admission and start, then a stale attempt',
    async (rec) => {
      const [deviceId] = takeDevices(1);
      await faults.addCounter();
      await faults.addFault({
        kind: 'hang',
        method: PATCH_METHOD,
        ms: 8000,
        count: 1,
      });
      docker('stop', '--time', '90', kestraName);
      try {
        const before = await preview(admin, [deviceId], {
          field: 'annotatedLocation',
          mode: 'replace',
          value: 'Restart room',
        });
        const receipt = await confirm(
          admin,
          before.previewId,
          before.manifestDigest,
        );
        const jobId = receipt.jobId;
        const first = await waitBatch(
          jobId,
          (one) => one.attempt_id !== null,
          'The dispatcher did not reserve the batch',
          90_000,
        );
        rec.observe('firstReservation', {
          status: first.status,
          attempt: first.attempt_id,
          executionId: first.execution_id,
          attemptCount: first.attempt_count,
          startDeadline: first.start_deadline_at,
        });
        rec.check(
          'The first reservation records no execution while Kestra is stopped',
          first.execution_id === null,
          first.execution_id,
        );
        const firstAttempt = first.attempt_id;
        const firstDeadline = first.start_deadline_at;
        await restartApi();
        // Kestra stays stopped, so the deadline returns the batch to pending and the dispatcher
        // reserves the next attempt with no execution and no lease. That reservation is what gives
        // the old attempt a deterministic superseded answer instead of a race with a live runner.
        const rotated = await waitBatch(
          jobId,
          (one) =>
            Number(one.attempt_count) >= 2 && one.attempt_id !== firstAttempt,
          'The start deadline did not return the batch to a new attempt',
          420_000,
          500,
        );
        rec.observe('rotated', {
          status: rotated.status,
          attempt: rotated.attempt_id,
          attemptCount: rotated.attempt_count,
          executionId: rotated.execution_id,
          startDeadline: rotated.start_deadline_at,
        });
        rec.check(
          'The next attempt is reserved at least 120 s after the first deadline',
          new Date(rotated.start_deadline_at).getTime() -
            new Date(firstDeadline).getTime() >=
            120_000,
          { firstDeadline, secondDeadline: rotated.start_deadline_at },
        );
        docker('start', kestraName);
        refreshKestraOrigin();
        try {
          await kestraApi.waitReady();
        } catch (error) {
          containerDiagnosis(rec, kestraName);
          throw error;
        }
        // Scope item 6: start the reserved batch again with the first attempt. The
        // batch names the second attempt and holds no lease, so the old attempt claims nothing.
        const header = await db.job(jobId);
        const stale = await startBatch(header, rotated, {
          attemptId: firstAttempt,
          correlationId: randomUUID(),
        });
        const staleExecution = await kestraApi.waitExecution(stale);
        const staleAnswers = dispatchAnswers(staleExecution);
        rec.observe('staleExecution', {
          state: staleExecution.state.current,
          answers: staleAnswers,
        });
        rec.check(
          'The old attempt answers superseded',
          staleAnswers.length > 0 &&
            staleAnswers.every((one) => one.body?.outcome === 'superseded'),
          staleAnswers,
        );
        const job = await jobTerminal(jobId);
        rec.observe('job', {
          status: job.status,
          succeeded: job.succeeded,
          failed: job.failed,
        });
        rec.check(
          'The job ends completed',
          job.status === 'completed',
          job.status,
        );
        rec.check(
          'The PATCH count equals the device count',
          (await faults.patchCount()) === 1,
          await faults.patchCount(),
        );
      } finally {
        try {
          docker('start', kestraName);
        } catch {
          /* Kestra was already running. */
        }
      }
    },
  );

  // ---------------------------------------------------------------------------
  // Scope item 7: a worker killed mid-batch (P2 item 12).
  // ---------------------------------------------------------------------------
  const workerHealthy = async (timeout = 30_000) =>
    waitUntil(
      'The worker did not answer',
      async () => {
        try {
          const response = await fetch(workerHealthUrl(), {
            signal: AbortSignal.timeout(2000),
          });
          return response.ok;
        } catch {
          return false;
        }
      },
      { timeout, interval: 250 },
    );

  await runAttack('S7', 'A worker killed mid-batch', async (rec) => {
    const devices = takeDevices(2);
    await faults.addCounter();
    const hang = await faults.addFault({
      kind: 'hang',
      method: PATCH_METHOD,
      ms: 8000,
      count: 1,
    });
    const seeded = await seedJob({
      devices,
      value: 'Killed batch',
      batchSize: 2,
    });
    const claimed = await waitBatch(
      seeded.jobId,
      (one) => one.claimed_at !== null,
      'The batch was not claimed',
      120_000,
      200,
    );
    const firstClaim = claimed.claimed_at;
    const firstAttempt = claimed.attempt_id;
    await faults.waitRemaining(hang.id, 0, 120_000);
    const killedAt = Date.now();
    await killContainer(workerName);
    rec.observe('killed', {
      at: new Date(killedAt).toISOString(),
      attempt: firstAttempt,
      claimAt: firstClaim,
    });
    // The worker stays down past the retry window of the flow, so the lease and
    // the grace return the batch to pending and the dispatcher reserves a new attempt.
    await waitUntil(
      'The batch lease did not end',
      async () => {
        const row = await db.row(
          `SELECT lease_expires_at<=clock_timestamp() AS expired
             FROM cc.job_batches WHERE job_id=$1 AND batch=0`,
          [seeded.jobId],
        );
        return row?.expired === true;
      },
      { timeout: 240_000, interval: 1000 },
    );
    const leaseEnded = new Date().toISOString();
    const rotated = await waitBatch(
      seeded.jobId,
      (one) =>
        Number(one.attempt_count) >= 2 && one.attempt_id !== firstAttempt,
      'The lease and the grace did not return the batch to a new attempt',
      240_000,
      500,
    );
    const rotatedAt = Date.now();
    rec.observe('takeover', {
      leaseEndedAt: leaseEnded,
      reservedAt: new Date(rotatedAt).toISOString(),
      attempt: rotated.attempt_id,
      attemptCount: rotated.attempt_count,
      status: rotated.status,
      resultVersion: rotated.result_version,
      executionId: rotated.execution_id,
    });
    rec.check(
      'The next attempt is reserved at least 210 s after the first claim',
      rotatedAt - new Date(firstClaim).getTime() >= 210_000,
      {
        firstClaim,
        reservedAt: new Date(rotatedAt).toISOString(),
        seconds: Math.round(
          (rotatedAt - new Date(firstClaim).getTime()) / 1000,
        ),
      },
    );
    rec.check(
      'The next attempt starts from a published result version',
      Number(rotated.result_version) >= 1,
      rotated.result_version,
    );
    // The new attempt needs the worker. The killed attempt claims nothing after
    // the takeover, and it answers superseded.
    docker('start', workerName);
    const startIssued = Date.now();
    try {
      await workerHealthy(60_000);
    } catch (error) {
      containerDiagnosis(rec, workerName);
      throw error;
    }
    rec.observe('workerRestart', {
      at: new Date(startIssued).toISOString(),
      afterKillSeconds: Math.round((startIssued - killedAt) / 1000),
    });
    const header = await db.job(seeded.jobId);
    const staleExecution = await kestraApi.waitExecution(
      await startBatch(header, rotated, {
        attemptId: firstAttempt,
        correlationId: randomUUID(),
      }),
    );
    const staleAnswers = dispatchAnswers(staleExecution);
    rec.observe('staleAttempt', {
      state: staleExecution.state.current,
      answers: staleAnswers,
    });
    rec.check(
      'The stale attempt answers superseded',
      staleAnswers.length > 0 &&
        staleAnswers.every((one) => one.body?.outcome === 'superseded'),
      staleAnswers,
    );
    const job = await jobTerminal(seeded.jobId, 900_000);
    const operations = await db.operations(seeded.jobId);
    rec.observe(
      'operations',
      operations.map((one) => ({
        number: one.operation_number,
        status: one.status,
        verifiedBy: one.verified_by,
      })),
    );
    rec.check(
      'Both operations end succeeded with verified_by read-back',
      operations.length === 2 &&
        operations.every(
          (one) =>
            one.status === 'succeeded' && one.verified_by === 'read-back',
        ),
      operations.map((one) => [
        one.operation_number,
        one.status,
        one.verified_by,
      ]),
    );
    rec.check(
      'The PATCH count equals the device count',
      (await faults.patchCount()) === 2,
      await faults.patchCount(),
    );
    rec.check('The job ends completed', job.status === 'completed', job.status);
  });

  // ---------------------------------------------------------------------------
  // Scope item 8: a stale attempt after takeover (P2 item 13).
  // ---------------------------------------------------------------------------
  await runAttack('S8', 'A stale attempt after takeover', async (rec) => {
    const devices = takeDevices(2);
    await faults.addCounter();
    const hang = await faults.addFault({
      kind: 'hang',
      method: PATCH_METHOD,
      ms: 8000,
      count: 1,
    });
    const seeded = await seedJob({
      devices,
      value: 'Stale attempt',
      batchSize: 2,
    });
    const claimed = await waitBatch(
      seeded.jobId,
      (one) => one.claimed_at !== null,
      'The batch was not claimed',
      120_000,
      200,
    );
    await faults.waitRemaining(hang.id, 0, 120_000);
    const pausedAttempt = claimed.attempt_id;
    docker('pause', workerName);
    rec.observe('pausedAttempt', pausedAttempt);
    await waitUntil(
      'The batch lease did not end',
      async () => {
        const row = await db.row(
          `SELECT lease_expires_at<=clock_timestamp() AS expired
             FROM cc.job_batches WHERE job_id=$1 AND batch=0`,
          [seeded.jobId],
        );
        return row?.expired === true;
      },
      { timeout: 240_000, interval: 1000 },
    );
    // The lease and the grace return the batch to pending, and the dispatcher
    // reserves a new attempt. The paused worker cannot claim it yet.
    const rotated = await waitBatch(
      seeded.jobId,
      (one) =>
        Number(one.attempt_count) >= 2 && one.attempt_id !== pausedAttempt,
      'The lease and the grace did not return the batch to a new attempt',
      300_000,
      500,
    );
    rec.observe('takeover', {
      status: rotated.status,
      attempt: rotated.attempt_id,
      attemptCount: rotated.attempt_count,
      claimAt: rotated.claimed_at,
      executionId: rotated.execution_id,
    });
    const takeoverAttempt = waitBatch(
      seeded.jobId,
      (one) => one.claimed_at !== null && one.attempt_id !== pausedAttempt,
      'The new attempt did not claim the batch',
      300_000,
      100,
    );
    docker('unpause', workerName);
    const takeover = await takeoverAttempt;
    rec.observe('takeoverAttempt', {
      attempt: takeover.attempt_id,
      claimAt: takeover.claimed_at,
    });
    // The paused attempt resumes and publishes its result against an attempt
    // that no longer owns the batch. It answers attempt-fenced.
    const pausedExecution = await kestraApi.waitExecution(seeded.executionId);
    const pausedAnswers = dispatchAnswers(pausedExecution);
    rec.observe('pausedExecution', {
      state: pausedExecution.state.current,
      answers: pausedAnswers,
    });
    const job = await jobTerminal(seeded.jobId, 900_000);
    const operations = await db.operations(seeded.jobId);
    rec.observe(
      'operations',
      operations.map((one) => ({
        number: one.operation_number,
        status: one.status,
        verifiedBy: one.verified_by,
      })),
    );
    rec.check(
      'Both operations end succeeded with verified_by read-back',
      operations.length === 2 &&
        operations.every(
          (one) =>
            one.status === 'succeeded' && one.verified_by === 'read-back',
        ),
      operations.map((one) => [
        one.operation_number,
        one.status,
        one.verified_by,
      ]),
    );
    rec.check(
      'The PATCH count equals the device count',
      (await faults.patchCount()) === 2,
      await faults.patchCount(),
    );
    rec.observe('job', { status: job.status });
    rec.check('The job ends completed', job.status === 'completed', job.status);
  });

  // ---------------------------------------------------------------------------
  // Scope item 9: the kill of A1 (P2 item A1).
  // ---------------------------------------------------------------------------
  await runAttack('S9', 'The kill of A1', async (rec) => {
    const devices = takeDevices(2);
    // The saved batch size replaces the removed worker variable. One batch at a
    // time keeps the later batch pending until the forbidden batch settles.
    const stateBefore = await jobSettings.read();
    const saved = jobSettings.snapshot(stateBefore);
    await jobSettings.save(stateBefore, {
      ...stateBefore.effective,
      batchConcurrency: 1,
      jobBatchSize: 1,
    });
    try {
      await faults.addCounter();
      await faults.addFault({
        kind: 'status',
        method: PATCH_METHOD,
        status: 403,
        reason: 'forbidden',
        count: 1,
      });
      const seeded = await seedJob({ devices, value: 'A1 kill', batchSize: 1 });
      let failedOperation;
      try {
        failedOperation = await waitUntil(
          'No operation failed with the forbidden answer',
          async () => {
            const operations = await db.operations(seeded.jobId);
            return operations.find((one) => one.status === 'failed') ?? null;
          },
          { timeout: 180_000, interval: 200 },
        );
      } catch (error) {
        const job = await db.job(seeded.jobId);
        rec.observe('jobAtTimeout', {
          status: job?.status,
          failure: job?.failure,
          targetCount: job?.target_count,
          succeeded: job?.succeeded,
          failed: job?.failed,
          skipped: job?.skipped,
        });
        rec.observe(
          'operationsAtTimeout',
          (await db.operations(seeded.jobId)).map((one) => [
            one.operation_number,
            one.batch,
            one.status,
            one.outcome_reason,
          ]),
        );
        rec.observe(
          'batchesAtTimeout',
          (await db.batches(seeded.jobId)).map((one) => [
            one.batch,
            one.status,
            one.close_reason,
          ]),
        );
        rec.observe('patchCountAtTimeout', await faults.patchCount());
        throw error;
      }
      rec.observe('failedOperation', {
        number: failedOperation.operation_number,
        batch: failedOperation.batch,
        status: failedOperation.status,
        reason: failedOperation.outcome_reason,
        googleStatus: failedOperation.google_status,
        googleReason: failedOperation.google_reason,
      });
      const job = await jobTerminal(seeded.jobId, 900_000);
      const operations = await db.operations(seeded.jobId);
      const batches = await db.batches(seeded.jobId);
      rec.observe('job', {
        status: job.status,
        failure: job.failure,
        succeeded: job.succeeded,
        failed: job.failed,
        skipped: job.skipped,
        targetCount: job.target_count,
      });
      rec.observe(
        'batches',
        batches.map((one) => [
          one.batch,
          one.status,
          one.close_reason,
          one.stop_reason,
        ]),
      );
      rec.observe(
        'operations',
        operations.map((one) => ({
          number: one.operation_number,
          batch: one.batch,
          status: one.status,
          reason: one.outcome_reason,
          verifiedBy: one.verified_by,
        })),
      );
      rec.observe('patchCount', await faults.patchCount());
      rec.check(
        'The forbidden operation reads failed and the job failure reads permission-denied',
        failedOperation.status === 'failed' &&
          job.failure === 'permission-denied',
        { status: failedOperation.status, failure: job.failure },
      );
      rec.check(
        'The later batch ends skipped with the job failure',
        batches
          .filter((one) => Number(one.batch) > 0)
          .every(
            (one) =>
              one.status === 'skipped' &&
              one.close_reason === 'permission-denied',
          ) &&
          operations
            .filter((one) => Number(one.batch) > 0)
            .every((one) => one.status === 'skipped'),
        operations.map((one) => [
          one.operation_number,
          one.batch,
          one.status,
          one.outcome_reason,
        ]),
      );
      rec.check('The job ends failed', job.status === 'failed', job.status);
    } finally {
      await jobSettings.restore(saved);
    }
  });

  // ---------------------------------------------------------------------------
  // Scope item 10: a stop between a settle commit and its publication (P2 item 20).
  // ---------------------------------------------------------------------------
  const settleAndStop = (run) =>
    runAttack(`S10.${run}`, `Settle and stop, run ${run}`, async (rec) => {
      const [deviceId] = takeDevices(1);
      await faults.addCounter();
      const hang = await faults.addFault({
        kind: 'hang',
        method: PATCH_METHOD,
        ms: 3000,
        count: 1,
      });
      const generationKey = `cc:query-gen:device:${customer}`;
      const generationBefore = Number((await cache.get(generationKey)) ?? 0);
      const eventMark = events.length;
      const seeded = await seedJob({
        devices: [deviceId],
        value: `Settle stop ${run}`,
      });
      await faults.waitRemaining(hang.id, 0, 120_000);
      docker('pause', redisName);
      let publication;
      try {
        publication = await waitUntil(
          'The settlement row did not appear',
          async () => {
            const row = await db.row(
              `SELECT publication_id,revision,device_ids,created_at
                 FROM cc.job_publications
                WHERE job_id=$1 AND jsonb_array_length(device_ids)>0`,
              [seeded.jobId],
            );
            return row ?? null;
          },
          { timeout: 120_000, interval: 100 },
        );
        await killContainer(workerName);
      } finally {
        docker('unpause', redisName);
      }
      docker('start', workerName);
      rec.observe('publication', {
        revision: publication.revision,
        deviceIds: publication.device_ids,
        createdAt: publication.created_at,
      });
      const delivered = await waitUntil(
        'The relay did not publish the settlement within 15 s of the Redis return',
        async () => {
          const seen = events.slice(eventMark);
          const entity = seen.find(
            (one) =>
              one.channel === 'entity' &&
              one.event.type === 'entity-batch' &&
              (one.event.ids ?? []).includes(deviceId),
          );
          const job = seen.find(
            (one) =>
              one.channel === 'job' &&
              one.event.type === 'job-changed' &&
              one.event.jobId === seeded.jobId &&
              Number(one.event.revision) >= Number(publication.revision),
          );
          return entity && job ? { entity, job } : null;
        },
        { timeout: 15_000, interval: 250 },
      );
      rec.check(
        'Within 15 s the subscriber receives entity-batch with the device',
        delivered.entity !== undefined,
        delivered.entity?.event,
      );
      rec.check(
        'Within 15 s the subscriber receives job-changed at or above the row revision',
        delivered.job !== undefined,
        { rowRevision: publication.revision, event: delivered.job?.event },
      );
      const generationAfter = Number((await cache.get(generationKey)) ?? 0);
      rec.check(
        'The query generation rises',
        generationAfter > generationBefore,
        { before: generationBefore, after: generationAfter },
      );
      const remaining = await db.row(
        'SELECT 1 AS present FROM cc.job_publications WHERE publication_id=$1',
        [publication.publication_id],
      );
      rec.check('The row is gone', remaining === undefined, remaining);
      const job = await jobTerminal(seeded.jobId, 900_000);
      rec.check(
        'The job reaches its terminal status',
        terminalJobStates.has(job.status),
        job.status,
      );
    });

  for (const run of [1, 2, 3]) await settleAndStop(run);

  // ---------------------------------------------------------------------------
  // Scope item 11: a Redis restart during a write job.
  // ---------------------------------------------------------------------------
  await runAttack('S11', 'A Redis restart during a write job', async (rec) => {
    const devices = takeDevices(3);
    await faults.addCounter();
    await faults.addFault({
      kind: 'status',
      method: PATCH_METHOD,
      status: 429,
      reason: 'rateLimitExceeded',
      count: 15,
    });
    const seeded = await seedJob({
      devices,
      value: 'Redis restart',
      batchSize: 3,
    });
    throttledJobs.push({ label: 'S11', jobId: seeded.jobId });
    await waitUntil(
      'The throttle did not take effect',
      async () => (await faults.patchCount()) >= 2,
      { timeout: 120_000, interval: 250 },
    );
    // A Redis restart can change the published port. The hook returns the
    // reconnected client, and the subscriber moves to the new port.
    cache = trackClient(await restartRedis());
    rec.observe('redisClientReplaced', true);
    await resubscribe(cache);
    await faults.clearFaults();
    const fresh = await sessions.signIn('administrator');
    Object.assign(admin, fresh);
    const job = await jobTerminal(seeded.jobId, 900_000);
    const operations = await db.operations(seeded.jobId);
    rec.observe('job', {
      status: job.status,
      succeeded: job.succeeded,
      failed: job.failed,
    });
    rec.observe(
      'operations',
      operations.map((one) => ({
        number: one.operation_number,
        status: one.status,
        value: one.observed_value,
      })),
    );
    rec.check(
      'The job ends completed with every operation succeeded',
      job.status === 'completed' &&
        operations.every((one) => one.status === 'succeeded'),
      { status: job.status, statuses: operations.map((one) => one.status) },
    );
    const serial = (await db.device(devices[0])).serial_number;
    const page = await queryPage(admin, {
      predicates: [
        { field: 'serialNumber', operator: 'equals', value: serial },
      ],
    });
    const rows = await byIds(admin, devices);
    rec.observe(
      'pageRows',
      page.rows.map((row) => ({
        id: row.deviceId,
        value: row.annotatedLocation,
      })),
    );
    rec.observe(
      'byIds',
      rows.map((row) => ({ id: row.deviceId, value: row.annotatedLocation })),
    );
    rec.check(
      'The grid page read returns the accepted values',
      page.rows.length === 1 &&
        page.rows[0].annotatedLocation === 'Redis restart',
      page.rows[0]?.annotatedLocation,
    );
    rec.check(
      'The by-ids read returns the accepted values',
      rows.length === 3 &&
        rows.every((row) => row.annotatedLocation === 'Redis restart'),
      rows.map((row) => row.annotatedLocation),
    );
    await delay(15_000);
    const leftover = await db.row(
      'SELECT count(*)::integer AS count FROM cc.job_publications WHERE job_id=$1',
      [seeded.jobId],
    );
    rec.check(
      'No publication row of the job remains 15 s after its end',
      Number(leftover.count) === 0,
      leftover,
    );
  });

  // ---------------------------------------------------------------------------
  // Scope item 12: a refresh interleaved with a write (design:1069, design:1106).
  // ---------------------------------------------------------------------------
  const refreshDuringWrite = (variant) =>
    runAttack(
      `S12.${variant}`,
      `Refresh during a write: ${variant}`,
      async (rec) => {
        const [deviceId] = takeDevices(1);
        const device = await db.device(deviceId);
        await faults.addCounter();
        const hang = await faults.addFault({
          kind: 'hang',
          method: PATCH_METHOD,
          ms: 8000,
          count: 1,
        });
        const value = `Refresh ${variant}`;
        const seeded = await seedJob({ devices: [deviceId], value });
        await faults.waitRemaining(hang.id, 0, 120_000);
        let refreshJobId;
        if (variant === 'id-list') {
          await makeStale(deviceId);
          const page = await queryPage(admin, {
            predicates: [
              {
                field: 'serialNumber',
                operator: 'equals',
                value: device.serial_number,
              },
            ],
          });
          refreshJobId = page.refreshJobId;
          rec.check(
            'The page read starts a refresh job',
            typeof refreshJobId === 'string',
            refreshJobId,
          );
        } else {
          const startedAt = new Date();
          await refreshAll(admin);
          const found = await waitUntil(
            'The Refresh all request started no refresh job',
            async () => {
              const row = await db.row(
                `SELECT job_id,display_id FROM cc.jobs
                WHERE customer_id=$1 AND kind='inventory-refresh'
                  AND scope_kind='all-devices' AND created_at >= $2
                ORDER BY created_at DESC LIMIT 1`,
                [customer, startedAt],
              );
              return row ?? null;
            },
            { timeout: 60_000, interval: 250 },
          );
          refreshJobId = found.job_id;
          rec.observe('refreshDisplayId', found.display_id);
        }
        const refresh =
          refreshJobId === null ? null : await refreshJob(refreshJobId);
        rec.check(
          'The refresh job ends completed',
          refresh?.status === 'completed',
          refresh,
        );
        const job = await jobTerminal(seeded.jobId, 900_000);
        rec.observe('writeJob', {
          status: job.status,
          succeeded: job.succeeded,
        });
        const row = await db.device(deviceId);
        const overlay = await db.overlay(deviceId);
        const rows = await byIds(admin, [deviceId]);
        rec.observe('device', {
          value: row.annotated_location,
          stamp: row.annotated_location_observed_at,
        });
        rec.observe('overlay', overlay);
        rec.check(
          'The device row holds the written value',
          row.annotated_location === value,
          row.annotated_location,
        );
        rec.check(
          'annotated_location_observed_at equals observed_at of the overlay row',
          overlay !== undefined &&
            new Date(row.annotated_location_observed_at).getTime() ===
              new Date(overlay.observed_at).getTime(),
          {
            stamp: row.annotated_location_observed_at,
            overlay: overlay?.observed_at,
          },
        );
        rec.check(
          'The overlay holds source write-response and the write job',
          overlay?.source === 'write-response' &&
            overlay?.job_id === seeded.jobId,
          overlay,
        );
        rec.check(
          'The by-ids read returns the written value',
          rows[0]?.annotatedLocation === value,
          rows[0]?.annotatedLocation,
        );
      },
    );

  const refreshSettled = (jobId) => refreshJob(jobId).catch(() => null);

  for (const variant of ['id-list', 'all']) await refreshDuringWrite(variant);

  // ---------------------------------------------------------------------------
  // Scope item 13: a read-back interleaved with newer observations (P2 items 16 and 17).
  // ---------------------------------------------------------------------------
  /** End one job R with one unknown operation whose write took effect. */
  const unknownJob = async (deviceId, value) => {
    await faults.addCounter();
    await faults.addFault({
      kind: 'status',
      method: GET_METHOD,
      status: 400,
      reason: 'invalid',
      count: 100,
    });
    const hang = await faults.addFault({
      kind: 'hang',
      method: PATCH_METHOD,
      ms: 12_000,
      count: 1,
    });
    const seeded = await seedJob({ devices: [deviceId], value });
    await faults.waitRemaining(hang.id, 0, 180_000);
    await faults.addFault({
      kind: 'status',
      method: PATCH_METHOD,
      status: 503,
      reason: 'backendError',
      count: 20,
    });
    const job = await jobTerminal(seeded.jobId, 900_000);
    return { ...seeded, job };
  };

  const readBackVariant = (variant) =>
    runAttack(
      `S13.${variant}`,
      `A read-back interleaved with newer observations: ${variant}`,
      async (rec) => {
        const [deviceId] = takeDevices(1);
        const device = await db.device(deviceId);
        const valueR = `Read back R ${variant}`;
        const seeded = await unknownJob(deviceId, valueR);
        rec.observe('jobR', {
          status: seeded.job.status,
          displayId: seeded.job.display_id,
          unknown: seeded.job.unknown,
        });
        const before = await db.operations(seeded.jobId);
        rec.observe(
          'operationBefore',
          before.map((one) => ({
            status: one.status,
            reason: one.outcome_reason,
          })),
        );
        let prepared;
        if (variant === 'n') {
          prepared = await preview(admin, [deviceId], {
            field: 'annotatedLocation',
            mode: 'replace',
            value: `Read back N ${variant}`,
          });
        }
        await faults.clearFaults();
        const hang = await faults.addFault({
          kind: 'hang',
          method: GET_METHOD,
          ms: variant === 'n' ? 9000 : 8000,
          count: 1,
        });
        const displayId = seeded.job.display_id;
        // The entity check below must cover the Reconcile publication, not only
        // the settlement commit. Mark the event log and the job revision before
        // the request.
        const eventMark = events.length;
        const revisionBeforeReconcile = Number(
          (await db.job(seeded.jobId)).revision,
        );
        const reconciled = await api.call(
          admin,
          `/api/jobs/${displayId}/operations/1/reconcile`,
          { method: 'POST', body: {} },
        );
        assert.equal(reconciled.status, 202, reconciled.text);
        await faults.waitRemaining(hang.id, 0, 60_000);
        let refresh = null;
        let refreshSettledAt = null;
        let stampAfterRefresh = null;
        let jobN = null;
        if (variant === 'refresh') {
          await makeStale(deviceId);
          const page = await queryPage(admin, {
            predicates: [
              {
                field: 'serialNumber',
                operator: 'equals',
                value: device.serial_number,
              },
            ],
          });
          rec.check(
            'The page read starts a refresh job',
            typeof page.refreshJobId === 'string',
            page.refreshJobId,
          );
          refresh =
            page.refreshJobId === null
              ? null
              : await refreshSettled(page.refreshJobId);
          refreshSettledAt = refresh === null ? null : Date.now();
          stampAfterRefresh =
            refresh === null
              ? null
              : (await db.device(deviceId)).annotated_location_observed_at;
          rec.observe('refreshJob', refresh);
          rec.check(
            'The refresh job ends completed',
            refresh?.status === 'completed',
            refresh?.status,
          );
        } else {
          const receipt = await confirm(
            admin,
            prepared.previewId,
            prepared.manifestDigest,
          );
          jobN = await jobTerminal(receipt.jobId, 600_000);
          rec.observe('jobN', {
            jobId: receipt.jobId,
            status: jobN.status,
            succeeded: jobN.succeeded,
            failed: jobN.failed,
          });
        }
        const settled = await waitUntil(
          'The reconciled operation did not settle',
          async () => {
            const operation = (await db.operations(seeded.jobId))[0];
            return operation.status === 'unknown' ? null : operation;
          },
          { timeout: 180_000, interval: 250 },
        );
        const settledAt = Date.now();
        const row = await db.device(deviceId);
        const overlay = await db.overlay(deviceId);
        const stampBefore = new Date(
          device.annotated_location_observed_at ?? 0,
        ).getTime();
        rec.observe('operationAfter', {
          status: settled.status,
          verifiedBy: settled.verified_by,
          observedValue: settled.observed_value,
        });
        rec.observe('deviceAfter', {
          value: row.annotated_location,
          stamp: row.annotated_location_observed_at,
        });
        rec.observe('overlay', overlay);
        // The settlement commits before its publication. Wait for a job change
        // above the revision read before the Reconcile and for every publication
        // row of R to clear, so a late entity-batch cannot arrive after the
        // absence check. One quiet second covers the entity channel, which the
        // worker publishes before job-changed.
        const jobAfter = await db.job(seeded.jobId);
        const publicationWindow = await waitUntil(
          'The publication of job R did not complete',
          async () => {
            const pending = await db.publications(seeded.jobId);
            const changed = events
              .slice(eventMark)
              .find(
                (one) =>
                  one.channel === 'job' &&
                  one.event.type === 'job-changed' &&
                  one.event.jobId === seeded.jobId &&
                  Number(one.event.revision) > revisionBeforeReconcile,
              );
            return pending.length === 0 && changed !== undefined
              ? { changed }
              : null;
          },
          { timeout: 30_000, interval: 250 },
        );
        await delay(1000);
        rec.observe('publicationWindow', {
          revisionBeforeReconcile,
          revisionAfter: Number(jobAfter.revision),
          jobChangedRevision: publicationWindow.changed.event.revision,
          pendingRows: (await db.publications(seeded.jobId)).length,
          eventsAfterReconcile: events.length - eventMark,
        });
        const rEvents = events
          .slice(eventMark)
          .filter(
            (one) =>
              one.channel === 'entity' && one.event.jobId === seeded.jobId,
          );
        if (variant === 'refresh') {
          // A `read` observation stamps the column, a `list` observation does not
          // (worker/src/entity-sync.ts:222-227, 016-device-inventory.sql:421-424).
          // Read the stamp after the refresh records. R must not change it later.
          const stampFinal = row.annotated_location_observed_at;
          rec.observe('stampWindow', {
            stampBefore,
            stampAfterRefresh,
            stampFinal,
            refreshSettledAt:
              refreshSettledAt === null
                ? null
                : new Date(refreshSettledAt).toISOString(),
            settledAt: new Date(settledAt).toISOString(),
          });
          rec.check(
            'The stamped observation does not change when R settles',
            stampAfterRefresh !== null &&
              stampFinal !== null &&
              new Date(stampFinal).getTime() ===
                new Date(stampAfterRefresh).getTime(),
            { stampAfterRefresh, stampFinal, stampBefore },
          );
          rec.check('D holds no overlay row', overlay === undefined, overlay);
          rec.check(
            'The operation of R reads succeeded with verified_by read-back',
            settled.status === 'succeeded' &&
              settled.verified_by === 'read-back',
            { status: settled.status, verifiedBy: settled.verified_by },
          );
        } else {
          rec.check(
            'The row holds the value of N',
            row.annotated_location === `Read back N ${variant}`,
            row.annotated_location,
          );
          rec.check(
            'The overlay keeps source write-response and job N',
            overlay?.source === 'write-response' &&
              overlay?.job_id === jobN?.job_id,
            overlay,
          );
          rec.check(
            'The stamped observation is the one of N, not of R',
            row.annotated_location_observed_at !== null &&
              new Date(row.annotated_location_observed_at).getTime() ===
                new Date(overlay?.observed_at ?? 0).getTime(),
            {
              stamp: row.annotated_location_observed_at,
              overlayObservedAt: overlay?.observed_at,
              stampBefore,
            },
          );
          rec.check(
            'The operation of R reads failed with value-differs',
            settled.status === 'failed' &&
              settled.outcome_reason === 'value-differs',
            { status: settled.status, reason: settled.outcome_reason },
          );
        }
        rec.check(
          'No entity-batch of job R names D after the Reconcile',
          rEvents.every((one) => !(one.event.ids ?? []).includes(deviceId)),
          rEvents.map((one) => one.event),
        );
      },
    );

  for (const variant of ['refresh', 'n']) await readBackVariant(variant);

  // ---------------------------------------------------------------------------
  // Scope item 14: the retained-failure sequence (design:502-514).
  // ---------------------------------------------------------------------------
  await runAttack('S14', 'The retained-failure sequence', async (rec) => {
    const [deviceId] = takeDevices(1);
    const device = await db.device(deviceId);
    // S1 design 3.7: an invitation holds no asset action. One collection on the root OrgUnit
    // with Include descendants, one role with devices:read, and one assignment for each reader
    // grant the read that the invitation granted at the base.
    const walkDomain = 'S14 Domain';
    const deviceReadRole = 'S14 Device Read';
    const orgUnits = await apiJson(admin, '/api/access/org-units');
    const root = orgUnits.units.find((unit) => unit.parentOrgUnitId === null);
    assert.ok(root, 'The access hierarchy holds no root OrgUnit.');
    const collectionList = await apiJson(admin, '/api/access/collections');
    const existingCollection = collectionList.items.find(
      (item) => item.name === walkDomain,
    );
    const collectionId = existingCollection
      ? existingCollection.collectionId
      : (
          await apiJson(
            admin,
            '/api/access/collections',
            {
              method: 'POST',
              body: {
                name: walkDomain,
                entries: [
                  { orgUnitId: root.orgUnitId, includeDescendants: true },
                ],
              },
            },
            [201],
          )
        ).collection.collectionId;
    const roleList = await apiJson(admin, '/api/access/roles');
    const existingRole = roleList.items.find(
      (item) => item.name === deviceReadRole,
    );
    const roleId = existingRole
      ? existingRole.roleId
      : (
          await apiJson(
            admin,
            '/api/access/roles',
            {
              method: 'POST',
              body: { name: deviceReadRole, permissions: ['devices:read'] },
            },
            [201],
          )
        ).role.roleId;
    const assignments = async () =>
      (await apiJson(admin, '/api/access/assignments?offset=0&limit=100'))
        .items;
    const grantedActions = async (session) =>
      (
        await db.query(
          `SELECT ra.action FROM cc.access_assignments a
             JOIN cc.access_role_actions ra ON ra.role_id=a.role_id
            WHERE a.principal_id=$1 ORDER BY ra.action`,
          [session.identityId],
        )
      ).rows.map((row) => row.action);
    const rowsOf = async (session, action) =>
      (
        await db.query(
          `SELECT 1 FROM cc.access_assignments a
             JOIN cc.access_role_actions ra ON ra.role_id=a.role_id
            WHERE a.principal_id=$1 AND ra.action=$2`,
          [session.identityId, action],
        )
      ).rowCount;
    const holds = async (session, action) =>
      (await rowsOf(session, action)) === 1;
    /** Find one review identity in the platform user list, or answer null when it is absent. */
    const findPrincipal = async (identity) => {
      const principals = await apiJson(
        admin,
        '/api/platform-users?offset=0&limit=100',
      );
      return principals.items.find((one) => one.subject === identity) ?? null;
    };
    /**
     * Grant devices:read to one review identity by assignment.
     *
     * An absent identity is invited with no permission first. An existing identity is never
     * invited, because the duplicate-identity refusal would come before the assignment probe.
     */
    const inviteReader = async (identity, label) => {
      let principal = await findPrincipal(identity);
      if (!principal) {
        const created = await apiJson(
          admin,
          '/api/auth/invitations',
          {
            method: 'POST',
            body: {
              label,
              expectedSubject: identity,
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
        const authorize = new URL(bodyOf(redeemed).url);
        authorize.searchParams.set('review_identity', identity);
        const granted = await request(authorize, { ca, cookie: login });
        assert.equal(granted.status, 303, granted.text);
        const finish = await request(
          new URL(granted.headers.location, publicOrigin),
          { ca, cookie: login },
        );
        assert.equal(finish.status, 303, finish.text);
        const invitations = await apiJson(admin, '/api/auth/invitations');
        const invitation = invitations.find((one) => one.id === created.id);
        assert.ok(invitation, 'The invitation is missing from the list.');
        await apiJson(
          admin,
          `/api/auth/invitations/${created.id}/confirm`,
          {
            method: 'POST',
            body: { version: invitation.version, subject: identity },
          },
          [200, 201],
        );
        principal = await findPrincipal(identity);
        assert.ok(principal, `The platform user ${identity} is missing.`);
      }
      const already = (await assignments()).some(
        (row) =>
          row.assignmentId &&
          row.principal.id === principal.id &&
          row.role.roleId === roleId,
      );
      if (!already)
        await apiJson(
          admin,
          '/api/access/assignments',
          {
            method: 'POST',
            body: {
              principalId: principal.id,
              roleId,
              collectionId,
            },
          },
          [201],
        );
      // The assignment create steps the permission version, so the reader signs in after it.
      const session = await sessions.signIn(identity);
      rec.observe(`actions.${identity}`, await grantedActions(session));
      return session;
    };
    const readerA = await inviteReader('review-recipient', 'Review recipient');
    // The claim rate is one request per two seconds for one address.
    await delay(2500);
    const readerB = await inviteReader('review-observer', 'Review observer');
    rec.check(
      'A holds devices:read without jobs:read',
      (await holds(readerA, 'devices:read')) &&
        (await rowsOf(readerA, 'jobs:read')) === 0,
      {
        actions: rec.observations['actions.review-recipient'],
        jobsReadRows: await rowsOf(readerA, 'jobs:read'),
      },
    );
    rec.check(
      'B holds devices:read without jobs:read',
      (await holds(readerB, 'devices:read')) &&
        (await rowsOf(readerB, 'jobs:read')) === 0,
      {
        actions: rec.observations['actions.review-observer'],
        jobsReadRows: await rowsOf(readerB, 'jobs:read'),
      },
    );
    // U2: the organization unit tree asks for every update action, so a person
    // who holds devices:read alone is refused, and the refusal comes from the
    // permission guard rather than from Google.
    const treeAsReader = await api.call(
      readerA,
      '/api/devices/updates/org-units',
    );
    rec.check(
      'A holds devices:read alone, and the organization unit tree answers 403',
      treeAsReader.status === 403,
      {
        status: treeAsReader.status,
        body: treeAsReader.text.slice(0, 200),
      },
    );
    // The Devices stream visibility check is a Q1a item. Here the streams supply
    // the frames that item 14 names: three open streams and A's full-sync
    // projection of each step.
    const streams = {
      A: trackStream(openStream(readerA)),
      B: trackStream(openStream(readerB)),
      C: trackStream(openStream(admin)),
    };
    const streamGate = await waitUntil(
      'The Devices streams did not answer',
      async () =>
        [streams.A, streams.B, streams.C].every(
          (stream) => stream.status !== undefined || stream.error !== undefined,
        ),
      { timeout: 15_000, interval: 100 },
    ).then(
      () => null,
      (error) => error.message,
    );
    const streamStatus = {
      A: streams.A.status,
      B: streams.B.status,
      C: streams.C.status,
      errors: { A: streams.A.error, B: streams.B.error, C: streams.C.error },
      gate: streamGate,
    };
    rec.observe('streamStatus', streamStatus);
    // R4: a refused or unanswered stream, or a stream that is not 200, fails the
    // attack. The full-sync evidence below needs three open streams.
    rec.check(
      'The three Devices streams answer 200 with no error',
      streamGate === null &&
        [streams.A, streams.B, streams.C].every(
          (stream) => stream.status === 200 && stream.error === undefined,
        ),
      streamStatus,
    );
    const batteryOf = async (session) => {
      const page = await queryPage(session, {
        predicates: [
          {
            field: 'serialNumber',
            operator: 'equals',
            value: device.serial_number,
          },
        ],
      });
      return page.rows[0]?.battery?.status ?? null;
    };
    const refreshFor = async (session, since) =>
      waitUntil(
        'The refresh job did not start',
        async () => {
          const row = await db.row(
            `SELECT job_id,display_id,status FROM cc.jobs
              WHERE customer_id=$1 AND kind='inventory-refresh'
                AND requested_by=$2 AND created_at>=$3
              ORDER BY created_at DESC LIMIT 1`,
            [customer, session.identityId, since],
          );
          return row ?? null;
        },
        { timeout: 60_000, interval: 250 },
      );
    // Step 1: B runs Refresh all with a telemetry 403.
    const frameMarkStep1 = streams.A.frames.length;
    await faults.addCounter();
    await faults.addFault({
      kind: 'status',
      method: 'chrome.telemetry.devices.list',
      status: 403,
      reason: 'forbidden',
      count: 1,
    });
    const sinceB = new Date();
    const answerB = await refreshAll(readerB);
    const jobB = await refreshFor(readerB, sinceB);
    await refreshJob(jobB.job_id);
    const fullSyncStep1 = await waitUntil(
      'The step 1 full-sync did not reach the A stream',
      async () =>
        streams.A.frames
          .slice(frameMarkStep1)
          .find((frame) => frame.type === 'full-sync') ?? null,
      { timeout: 30_000, interval: 100 },
    );
    const state = await db.syncState();
    rec.observe('syncState', {
      failure: state.failure,
      telemetryFailure: state.telemetry_failure,
      failureRequestedBy: state.failure_requested_by,
      telemetryFailureRequestedBy: state.telemetry_failure_requested_by,
    });
    rec.check(
      'cc.device_sync_state holds telemetry_failure permission-denied with B as requester',
      state.telemetry_failure === 'permission-denied' &&
        state.telemetry_failure_requested_by === readerB.identityId,
      state,
    );
    const syncA1 = await syncState(readerA);
    const syncB1 = await syncState(readerB);
    const syncC1 = await syncState(admin);
    rec.observe('syncAfterStep1', {
      A: syncA1.telemetryFailure,
      B: syncB1.telemetryFailure,
      C: syncC1.telemetryFailure,
    });
    rec.check(
      'A reads telemetryFailure null, B and C read permission-denied',
      syncA1.telemetryFailure === null &&
        syncB1.telemetryFailure === 'permission-denied' &&
        syncC1.telemetryFailure === 'permission-denied',
      {
        A: syncA1.telemetryFailure,
        B: syncB1.telemetryFailure,
        C: syncC1.telemetryFailure,
      },
    );
    const batteries = {
      A: await batteryOf(readerA),
      B: await batteryOf(readerB),
      C: await batteryOf(admin),
    };
    rec.observe('batteryAfterStep1', batteries);
    rec.check(
      'The page rows of all three read battery unavailable',
      Object.values(batteries).every((value) => value === 'unavailable'),
      batteries,
    );

    // Step 2: a reset rule on the Directory list, then A starts Refresh all.
    const frameMarkStep2 = streams.A.frames.length;
    await faults.addFault({
      kind: 'reset',
      method: 'directory.chromeosdevices.list',
      count: 50,
    });
    const sinceA = new Date();
    const answerA = await refreshAll(readerA);
    const jobA = await refreshFor(readerA, sinceA);
    await refreshJob(jobA.job_id);
    const fullSyncStep2 = await waitUntil(
      'The step 2 full-sync did not reach the A stream',
      async () =>
        streams.A.frames
          .slice(frameMarkStep2)
          .find((frame) => frame.type === 'full-sync') ?? null,
      { timeout: 30_000, interval: 100 },
    );
    const syncA2 = await syncState(readerA);
    const syncB2 = await syncState(readerB);
    const syncC2 = await syncState(admin);
    rec.observe('syncAfterStep2', {
      A: { failure: syncA2.failure, telemetryFailure: syncA2.telemetryFailure },
      B: { failure: syncB2.failure, telemetryFailure: syncB2.telemetryFailure },
      C: { failure: syncC2.failure, telemetryFailure: syncC2.telemetryFailure },
    });
    rec.check(
      'A reads failure network-failure and telemetryFailure null',
      syncA2.failure === 'network-failure' && syncA2.telemetryFailure === null,
      { failure: syncA2.failure, telemetryFailure: syncA2.telemetryFailure },
    );
    rec.check(
      'B reads failure null and telemetryFailure permission-denied',
      syncB2.failure === null &&
        syncB2.telemetryFailure === 'permission-denied',
      { failure: syncB2.failure, telemetryFailure: syncB2.telemetryFailure },
    );
    rec.check(
      'C reads both failures',
      syncC2.failure === 'network-failure' &&
        syncC2.telemetryFailure === 'permission-denied',
      { failure: syncC2.failure, telemetryFailure: syncC2.telemetryFailure },
    );
    rec.check(
      'The POST answer of A never holds permission-denied',
      !JSON.stringify(answerA).includes('permission-denied'),
      answerA,
    );
    const fullSyncFrames = (stream) =>
      stream.frames
        .filter((frame) => frame.type === 'full-sync')
        .map((frame) => frame.data);
    const frames = {
      A: fullSyncFrames(streams.A),
      B: fullSyncFrames(streams.B),
      C: fullSyncFrames(streams.C),
    };
    rec.observe('fullSyncFrames', {
      step1: { frame: fullSyncStep1.data, at: fullSyncStep1.at },
      step2: { frame: fullSyncStep2.data, at: fullSyncStep2.at },
      A: frames.A,
      B: frames.B,
      C: frames.C,
    });
    rec.check(
      'The A stream holds a full-sync event for both steps',
      frames.A.length >= 2 &&
        fullSyncStep1.type === 'full-sync' &&
        fullSyncStep2.type === 'full-sync' &&
        !JSON.stringify(fullSyncStep1.data).includes('permission-denied') &&
        !JSON.stringify(fullSyncStep2.data).includes('permission-denied'),
      {
        step1: fullSyncStep1.data,
        step2: fullSyncStep2.data,
        frames: frames.A,
      },
    );
    rec.check(
      'The full-sync events of A never hold permission-denied',
      frames.A.length >= 2 &&
        frames.A.every(
          (data) => !JSON.stringify(data).includes('permission-denied'),
        ),
      frames.A,
    );
    for (const stream of Object.values(streams)) stream.close();
    rec.observe('step1Answer', { status: answerB.status });
  });

  // ---------------------------------------------------------------------------
  // Scope item 15: the policy scenarios (after ruling 9).
  // ---------------------------------------------------------------------------
  // Run 1: lines 77, 82, 83, and 90.
  await runAttack(
    'S15.1',
    'Policy run 1: lines 77, 82, 83, and 90',
    async (rec) => {
      const devicesE = takeDevices(2);
      const devicesF = takeDevices(3);
      const devicesG = takeDevices(1);
      await faults.addCounter();
      await faults.addFault({
        kind: 'status',
        method: PATCH_METHOD,
        status: 429,
        reason: 'rateLimitExceeded',
        count: 40,
      });
      const E = await seedJob({ devices: devicesE, value: 'Hold E' });
      throttledJobs.push({ label: 'E', jobId: E.jobId });
      await waitUntil(
        'The throttle did not take effect',
        async () => (await faults.patchCount()) >= 2,
        { timeout: 120_000, interval: 250 },
      );
      const countAtStart = await faults.patchCount();
      await delay(5000);
      const countLater = await faults.patchCount();
      rec.observe('patchCounts', { atStart: countAtStart, later: countLater });
      rec.check(
        'The PATCH count of E keeps rising during the throttle',
        countLater > countAtStart,
        { atStart: countAtStart, later: countLater },
      );
      const previewF = await preview(admin, devicesF, {
        field: 'annotatedLocation',
        mode: 'replace',
        value: 'Hold F',
      });
      const receiptF = await confirm(
        admin,
        previewF.previewId,
        previewF.manifestDigest,
      );
      const previewG = await preview(admin, devicesG, {
        field: 'annotatedLocation',
        mode: 'replace',
        value: 'Hold G',
      });
      const receiptG = await confirm(
        admin,
        previewG.previewId,
        previewG.manifestDigest,
      );
      rec.observe('otherJobs', {
        F: receiptF.jobId,
        G: receiptG.jobId,
      });
      const refreshSince = new Date();
      await refreshAll(admin);
      const refreshJobRow = await waitUntil(
        'The Refresh all job did not appear',
        async () => {
          const row = await db.row(
            `SELECT job_id,display_id FROM cc.jobs
            WHERE customer_id=$1 AND kind='inventory-refresh' AND scope_kind='all-devices'
              AND created_at>=$2 ORDER BY created_at DESC LIMIT 1`,
            [customer, refreshSince],
          );
          return row ?? null;
        },
        { timeout: 60_000, interval: 250 },
      );
      const refreshOne = await refreshJob(refreshJobRow.job_id);
      rec.observe('refreshAll', { status: refreshOne.status });
      rec.check(
        'The Refresh all job ends completed beside the throttled job',
        refreshOne.status === 'completed',
        refreshOne.status,
      );
      await makeStale(devicesF[0]);
      const serialF = (await db.device(devicesF[0])).serial_number;
      const page = await queryPage(admin, {
        predicates: [
          { field: 'serialNumber', operator: 'equals', value: serialF },
        ],
      });
      rec.check(
        'The page read starts an ID-list refresh',
        typeof page.refreshJobId === 'string',
        page.refreshJobId,
      );
      const refreshTwo =
        page.refreshJobId === null
          ? null
          : await refreshSettled(page.refreshJobId);
      rec.observe('refreshIdList', { status: refreshTwo?.status });
      rec.check(
        'The ID-list refresh ends completed beside the throttled job',
        refreshTwo?.status === 'completed',
        refreshTwo?.status,
      );
      await faults.clearFaults();
      const jobE = await jobTerminal(E.jobId, 900_000);
      rec.observe('jobE', { status: jobE.status, succeeded: jobE.succeeded });
      rec.check(
        'E ends completed (line 77)',
        jobE.status === 'completed',
        jobE.status,
      );
      const stateF = await db.job(receiptF.jobId);
      const stateG = await db.job(receiptG.jobId);
      rec.observe('admittedAt', {
        F: stateF?.admitted_at,
        G: stateG?.admitted_at,
      });
    },
  );

  // Run 2: lines 81 and 86.
  await runAttack('S15.2', 'Policy run 2: lines 81 and 86', async (rec) => {
    // Run 1 leaves the worker connection in its quota backoff. A fresh worker
    // starts this run from the state the card describes. A replaced container
    // changes the address that the Kestra JVM caches, so Kestra restarts too.
    await restartWorker({});
    docker('restart', kestraName);
    refreshKestraOrigin();
    await kestraApi.waitReady();
    const devicesH = takeDevices(2);
    const devicesJ = takeDevices(3);
    await faults.addCounter();
    await faults.addFault({
      kind: 'status',
      method: PATCH_METHOD,
      status: 429,
      reason: 'rateLimitExceeded',
      count: 24,
    });
    const H = await seedJob({
      devices: devicesH,
      value: 'Hold H',
      batchSize: 1,
    });
    throttledJobs.push({ label: 'H', jobId: H.jobId });
    await waitUntil(
      'The throttle did not take effect',
      async () => (await faults.patchCount()) >= 1,
      { timeout: 120_000, interval: 250 },
    );
    const previewJ = await preview(admin, devicesJ, {
      field: 'annotatedLocation',
      mode: 'replace',
      value: 'Hold J',
    });
    const receiptJ = await confirm(
      admin,
      previewJ.previewId,
      previewJ.manifestDigest,
    );
    await faults.clearFaults();
    await awaitS15Completion({
      rec,
      db,
      jobTerminal,
      jobHId: H.jobId,
      jobJId: receiptJ.jobId,
    });
  });

  // Run 3: line 87.
  await runAttack('S15.3', 'Policy run 3: line 87', async (rec) => {
    // Run 2 leaves the worker in its quota backoff. Start this run fresh.
    await restartWorker({});
    docker('restart', kestraName);
    refreshKestraOrigin();
    await kestraApi.waitReady();
    const devicesK = takeDevices(2);
    const devicesL = takeDevices(2);
    await faults.addCounter();
    await faults.addFault({
      kind: 'status',
      method: PATCH_METHOD,
      status: 429,
      reason: 'rateLimitExceeded',
      count: 24,
    });
    const K = await seedJob({
      devices: devicesK,
      value: 'Hold K',
      batchSize: 2,
    });
    throttledJobs.push({ label: 'K', jobId: K.jobId });
    await waitUntil(
      'The throttle did not take effect',
      async () => (await faults.patchCount()) >= 1,
      { timeout: 120_000, interval: 250 },
    );
    const previewL = await preview(admin, devicesL, {
      field: 'annotatedLocation',
      mode: 'replace',
      value: 'Hold L',
    });
    const receiptL = await confirm(
      admin,
      previewL.previewId,
      previewL.manifestDigest,
    );
    const claimed = await waitBatch(
      K.jobId,
      (one) => one.claimed_at !== null,
      'The batch was not claimed before the kill',
      120_000,
      200,
    );
    const killedAt = Date.now();
    await killContainer(workerName);
    await faults.clearFaults();
    rec.observe('killed', {
      at: new Date(killedAt).toISOString(),
      claimAt: claimed.claimed_at,
      attempt: claimed.attempt_id,
      attemptCount: claimed.attempt_count,
    });
    // The lease of the killed attempt ends after 180 s. The grace adds 30 s.
    const rotated = await waitBatch(
      K.jobId,
      (one) =>
        Number(one.attempt_count) >= 2 && one.attempt_id !== claimed.attempt_id,
      'The lease and the grace did not return the batch to a new attempt',
      900_000,
      1000,
    );
    const rotatedAt = Date.now();
    rec.observe('rotated', {
      at: new Date(rotatedAt).toISOString(),
      attempt: rotated.attempt_id,
      attemptCount: rotated.attempt_count,
      status: rotated.status,
      startDeadline: rotated.start_deadline_at,
    });
    rec.check(
      'The next attempt is reserved at least 210 s after the kill claim',
      rotatedAt - new Date(claimed.claimed_at).getTime() >= 210_000,
      {
        claimAt: claimed.claimed_at,
        rotatedAt: new Date(rotatedAt).toISOString(),
        seconds: Math.round(
          (rotatedAt - new Date(claimed.claimed_at).getTime()) / 1000,
        ),
      },
    );
    docker('start', workerName);
    try {
      await workerHealthy(60_000);
    } catch (error) {
      containerDiagnosis(rec, workerName);
      throw error;
    }
    const jobK = await jobTerminal(K.jobId, 900_000);
    const operations = await db.operations(K.jobId);
    rec.observe('jobK', {
      status: jobK.status,
      succeeded: jobK.succeeded,
      failed: jobK.failed,
      skipped: jobK.skipped,
    });
    rec.observe(
      'operations',
      operations.map((one) => [one.operation_number, one.status]),
    );
    rec.check(
      'After the worker starts, K ends with every operation settled',
      operations.length === devicesK.length &&
        operations.every(
          (one) => one.status !== 'pending' && one.status !== 'dispatched',
        ),
      operations.map((one) => [one.operation_number, one.status]),
    );
    const stateL = await db.job(receiptL.jobId);
    rec.observe('jobL', {
      status: stateL?.status,
      succeeded: stateL?.succeeded,
    });
  });

  // ---------------------------------------------------------------------------
  // Scope item 16: observations. These pass or fail nothing.
  // ---------------------------------------------------------------------------
  await runAttack(
    'S16',
    'Observations: retry sums and 250-part latency',
    async (rec) => {
      rec.observe('observationOnly', true);
      const retries = [];
      for (const entry of throttledJobs) {
        // A round version is not final evidence (addendum section 6.3). A timed-out terminal wait
        // records the failure instead of a numeric total (card B10h review R2).
        let job = null;
        let waitError = null;
        try {
          job = await jobTerminal(entry.jobId, 600_000);
        } catch (error) {
          waitError = error.message;
        }
        const files = await db.resultFiles(entry.jobId);
        const evidence = retryEvidence({ job, files, waitError });
        retries.push({
          ...entry,
          ...evidence,
          batches: files.map((one) => [
            one.batch,
            one.status,
            one.version,
            one.pointer !== null,
          ]),
        });
      }
      rec.observe('retrySums', retries);
      const devices = takeDevices(250);
      const startedAt = Date.now();
      const seeded = await seedJob({
        devices,
        value: 'Latency batch',
        batchSize: 250,
      });
      const job = await jobTerminal(seeded.jobId, 900_000);
      const batch = (await db.batches(seeded.jobId))[0];
      const operations = await db.operations(seeded.jobId);
      rec.observe('latency', {
        mockTier: mock.tier,
        delays: mock.delays,
        deviceCount: devices.length,
        claimedAt: batch.claimed_at,
        settledAt: batch.settled_at,
        settledMinusClaimedMs:
          batch.settled_at === null
            ? null
            : new Date(batch.settled_at).getTime() -
              new Date(batch.claimed_at).getTime(),
        wallMs: Date.now() - startedAt,
        outcomeCounts: {
          succeeded: operations.filter((one) => one.status === 'succeeded')
            .length,
          failed: operations.filter((one) => one.status === 'failed').length,
          unknown: operations.filter((one) => one.status === 'unknown').length,
          skipped: operations.filter((one) => one.status === 'skipped').length,
        },
        jobStatus: job.status,
      });
    },
  );

  // ---------------------------------------------------------------------------
  // Scope item 17: value parity (design:1802).
  // ---------------------------------------------------------------------------
  await runAttack('S17', 'Value parity of three values', async (rec) => {
    const values = [
      { name: '200 code points', value: 'x'.repeat(200) },
      { name: 'non-ASCII letters', value: 'École François 日本' },
      { name: 'inner double spaces', value: 'Room  A 1' },
    ];
    for (const [index, entry] of values.entries()) {
      const [deviceId] = takeDevices(1);
      let prepared;
      try {
        prepared = await preview(admin, [deviceId], {
          field: 'annotatedLocation',
          mode: 'replace',
          value: entry.value,
        });
      } catch (error) {
        rec.observe(`preview.${entry.name}`, { refused: error.message });
        continue;
      }
      const receipt = await confirm(
        admin,
        prepared.previewId,
        prepared.manifestDigest,
      );
      await jobTerminal(receipt.jobId, 600_000);
      const operation = (await db.operations(receipt.jobId))[0];
      const rows = await byIds(admin, [deviceId]);
      rec.observe(`value.${entry.name}`, {
        requested: [...entry.value].length,
        observedValue: operation?.observed_value,
        requestedValue: operation?.requested_value,
        verifiedBy: operation?.verified_by,
        status: operation?.status,
        pageValue: rows[0]?.annotatedLocation,
      });
      rec.check(
        `The write of "${entry.name}" records the requested value with write-response`,
        operation?.status === 'succeeded' &&
          operation?.verified_by === 'write-response' &&
          operation?.observed_value === entry.value &&
          operation?.requested_value === entry.value,
        {
          status: operation?.status,
          verifiedBy: operation?.verified_by,
          observed: operation?.observed_value,
        },
      );
      rec.check(
        `The by-ids read returns "${entry.name}"`,
        rows[0]?.annotatedLocation === entry.value,
        rows[0]?.annotatedLocation,
      );
    }
  });

  // ---------------------------------------------------------------------------
  // Scope item 18: the hand-off file.
  // ---------------------------------------------------------------------------
  const summary = {
    baseCommit: context.baseCommit ?? null,
    customer,
    mock: {
      version: mock.version,
      tier: mock.tier,
      delays: mock.delays,
      deviceCount: mock.deviceCount,
    },
    mockQuota: await mock.quota().catch(() => null),
    results,
    throttledRetries:
      results.find((one) => one.id === 'S16')?.observations.retrySums ?? [],
    latency:
      results.find((one) => one.id === 'S16')?.observations.latency ?? null,
    notVerified: [
      'Live Google write behavior: every write of this run reached admin-sdk-mock (design:1795).',
      'Scope item 13 held-answer orders: the mock reads the device after its hang, so the read-back observes the value at answer time. Orders design:1108-1110 do not occur on the mock.',
      ...nothingToVerify,
    ],
  };
  const directory = 'dist/q1b';
  await mkdir(directory, { recursive: true });
  await writeFile(
    `${directory}/attacks.json`,
    JSON.stringify(summary, null, 2),
  );
  process.stdout.write(`Q1B summary: ${directory}/attacks.json\n`);
  return summary;
}
