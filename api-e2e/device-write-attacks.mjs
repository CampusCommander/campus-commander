import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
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
  'cancelled',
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

/**
 * The derived job ID of one device preview (slice 6c1, Ruling 4). The API derives the job ID
 * from the preview ID with the version 5 UUID of the fixed category namespace
 * (`api/src/app/devices/device-preview-files.ts:639-645`,
 * `api/src/app/users/user-category-plans.ts:135-157`), and `cc.create_job` stores it as
 * `cc.jobs.job_id` (`052-directory-sync-jobs.sql:113-120`). A confirmed preview stores no row,
 * so this derived ID is the preview-to-job link.
 */
const PREVIEW_JOB_NAMESPACE = Buffer.from(
  '6ba7b8109dad11d180b400c04fd430c8',
  'hex',
);
export function devicePreviewJobId(previewId) {
  const hash = createHash('sha1')
    .update(PREVIEW_JOB_NAMESPACE)
    .update(Buffer.from(previewId, 'utf8'))
    .digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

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
      // Production `successValues` and `failureValue` write no retry counters
      // (`worker/src/device-job-types.ts:1396-1423`). A missing counter is unavailable
      // evidence, never a measured zero (review R4b).
      if (
        typeof item.quotaRetries !== 'number' ||
        typeof item.transientRetries !== 'number'
      )
        return {
          status: 'unavailable',
          reason: `The file of batch ${entry.batch} omits quotaRetries or transientRetries; the producer does not write retry counters.`,
        };
      quota += item.quotaRetries;
      transient += item.transientRetries;
      operations += 1;
    }
    versions.push(Number(entry.version));
  }
  return { status: 'final', quota, transient, operations, versions };
}

/**
 * S9: the forbidden operation and the successful operation identify their own batches. The
 * injected 403 can arrive on either batch, so ordinal selection of the "later" batch is not a
 * stable identity. A batch ends `succeeded` even when one item failed (`job-steps.ts:3278-3293`,
 * `outcomeOf` at 3490-3494), and its row carries the exact success and failure counts.
 */
export function s9ForbiddenBatchBesideSuccess({ batches, operations }) {
  const failed = operations.filter((one) => one.status === 'failed');
  const succeeded = operations.filter((one) => one.status === 'succeeded');
  if (failed.length !== 1 || succeeded.length !== 1) return false;
  const forbidden = failed[0];
  const other = succeeded[0];
  if (
    forbidden.outcome_reason !== 'forbidden' ||
    Number(forbidden.google_status) !== 403
  )
    return false;
  const forbiddenBatch = Number(forbidden.batch);
  const otherBatch = Number(other.batch);
  if (forbiddenBatch === otherBatch) return false;
  if (batches.length !== 2) return false;
  const forbiddenRow = batches.find(
    (one) => Number(one.batch) === forbiddenBatch,
  );
  const otherRow = batches.find((one) => Number(one.batch) === otherBatch);
  return (
    forbiddenRow?.status === 'succeeded' &&
    Number(forbiddenRow.succeeded) === 0 &&
    Number(forbiddenRow.failed) === 1 &&
    otherRow?.status === 'succeeded' &&
    Number(otherRow.succeeded) === 1 &&
    Number(otherRow.failed) === 0
  );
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
  /**
   * The job header and its latest execution (`cc.job_executions`, migration 040). A typed job
   * keeps the accepted header row and reports its outcome on the execution, so the read joins
   * the latest execution beside the header. A job with no execution (a start refusal) keeps the
   * header status.
   */
  const jobRead = `SELECT j.job_id,j.display_id,j.kind,
    COALESCE(e.status,j.status) AS status,
    COALESCE(e.failure,j.failure) AS failure,
    j.revision,j.created_at,j.admitted_at,
    COALESCE(e.started_at,j.started_at) AS started_at,
    COALESCE(e.finished_at,j.finished_at) AS finished_at,
    COALESCE(e.success_count,j.succeeded) AS succeeded,
    COALESCE(e.failure_count,j.failed) AS failed,
    0 AS unknown,0 AS skipped,0 AS cancelled,0 AS expired,
    j.target_count,j.correlation_id,j.batch_size,
    COALESCE((SELECT count(*)::integer FROM cc.job_execution_batches b
      WHERE b.execution_id=e.execution_id AND b.step_name='updateApiData'),0) AS batch_count,
    j.last_dispatched_at,j.cancel_requested_at,
    e.execution_id,e.kestra_execution_id,e.number AS execution_number,e.current_step
    FROM cc.jobs j
    LEFT JOIN LATERAL (
      SELECT x.execution_id,x.status,x.failure,x.started_at,x.finished_at,x.success_count,
        x.failure_count,x.number,x.kestra_execution_id,x.current_step
      FROM cc.job_executions x WHERE x.job_id=j.job_id ORDER BY x.number DESC LIMIT 1
    ) e ON true`;
  const job = (jobId) => row(`${jobRead} WHERE j.job_id=$1`, [jobId]);
  const jobByDisplay = (displayId) =>
    row(`${jobRead} WHERE j.customer_id=$1 AND j.display_id=$2`, [
      customer,
      displayId,
    ]);
  /**
   * The batches of the latest execution's write step (`updateApiData`). The old job batch columns
   * map onto the execution batch row: attempt is the attempt column, started_at is claimed_at, and
   * finished_at is settled_at. The execution has no lease or artifact version, so those fields
   * read null or zero. `first_item` is the 1-based operation number of the first item.
   */
  const batches = async (jobId) =>
    (
      await query(
        `WITH latest AS (
           SELECT execution_id,kestra_execution_id FROM cc.job_executions
           WHERE job_id=$1 ORDER BY number DESC LIMIT 1
         )
         SELECT b.batch,(b.batch*COALESCE(j.batch_size,1)+1)::integer AS first_item,
           b.item_count,b.status,b.attempt AS attempt_id,b.attempt AS attempt_count,
           l.execution_id AS application_execution_id,
           l.kestra_execution_id AS execution_id,
           b.started_at AS claimed_at,b.started_at AS heartbeat_at,
           b.started_at AS changed_at,b.finished_at AS settled_at,
           NULL::timestamptz AS lease_expires_at,
           NULL::timestamptz AS start_deadline_at,
           b.success_count AS succeeded,b.failure_count AS failed,
           0 AS unknown,0 AS skipped,0 AS cancelled,0 AS expired,0 AS issued,
           NULL::text AS close_reason,NULL::text AS stop_reason,
           CASE WHEN b.status IN ('succeeded','failed','cancelled') THEN 1 ELSE 0 END
             AS result_version,
           NULL::text AS input_artifact_id,NULL::text AS result_artifact_id
         FROM latest l
         JOIN cc.job_executions e ON e.execution_id=l.execution_id
         JOIN cc.jobs j ON j.job_id=e.job_id
         JOIN cc.job_execution_batches b
           ON b.execution_id=l.execution_id AND b.step_name='updateApiData'
         ORDER BY b.batch`,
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
  /**
   * Every batch with its result pointer, in batch order (addendum sections 2.5 and 6.3). A batch
   * that sent nothing keeps version 0 and no pointer. The file is read only when the pointer
   * exists, so a missing pointer stays visible to the caller.
   */
  const resultFiles = async (jobId) => {
    const execution = await row(
      `SELECT execution_id,folder_path FROM cc.job_executions
       WHERE job_id=$1 ORDER BY number DESC LIMIT 1`,
      [jobId],
    );
    if (!execution) return [];
    const rows = (
      await query(
        `SELECT batch,status FROM cc.job_execution_batches
         WHERE execution_id=$1 AND step_name='verifyApiData' ORDER BY batch`,
        [execution.execution_id],
      )
    ).rows;
    const files = [];
    for (const descriptor of rows) {
      // SQL stores `folder_path` as `<jobId>/<executionId>` (migration 040:67), and the job file
      // store writes under `<artifacts.location>/jobs/` (`libs/job-files/src/lib/job-files.ts:381-405`).
      const locator = [
        'jobs',
        execution.folder_path,
        'verifyApiData',
        `batchResults${Number(descriptor.batch)}.json`,
      ].join('/');
      let parsed = null;
      try {
        if (typeof readArtifact === 'function')
          parsed = (await readArtifact(locator, { locator })) ?? null;
        else if (typeof artifactsRoot === 'string')
          parsed = JSON.parse(
            await readFile(join(artifactsRoot, locator), 'utf8'),
          );
      } catch {
        parsed = null;
      }
      const items = [];
      for (const [outcome, list] of [
        ['succeeded', parsed?.success ?? []],
        ['failed', parsed?.failure ?? []],
      ])
        for (const entry of list) {
          const value = Object.values(entry)[0] ?? {};
          // Keep a missing counter missing, so retryEvidence reports it unavailable rather
          // than a measured zero.
          items.push({
            outcome,
            ...(typeof value.quotaRetries === 'number'
              ? { quotaRetries: value.quotaRetries }
              : {}),
            ...(typeof value.transientRetries === 'number'
              ? { transientRetries: value.transientRetries }
              : {}),
          });
        }
      const terminal =
        descriptor.status === 'succeeded' || descriptor.status === 'failed';
      const version =
        parsed !== null
          ? 'version' in parsed
            ? Number(parsed.version)
            : 1
          : terminal
            ? 1
            : 0;
      files.push({
        batch: Number(descriptor.batch),
        status:
          descriptor.status === 'succeeded' || descriptor.status === 'failed'
            ? 'settled'
            : descriptor.status,
        version,
        pointer: parsed === null ? null : locator,
        // The retry evidence reads the final version, the sending set, and the item list.
        file:
          parsed === null
            ? null
            : 'version' in parsed
              ? parsed
              : { version, sending: [], items },
      });
    }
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
      `SELECT telemetry_failure,telemetry_failure_requested_by,generation,device_count,observed_at
       FROM cc.device_sync_state WHERE customer_id=$1`,
      [customer],
    );
  const writeJobCount = async (previewId) =>
    Number(
      (
        await row(
          `SELECT count(*)::integer AS count FROM cc.jobs j
            WHERE j.job_id=$1`,
          [devicePreviewJobId(previewId)],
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

/** Every task output of a Kestra execution, including a ForEach iteration's tasks. */
export function kestraTaskOutputs(detail) {
  const out = [];
  const walk = (runs = []) => {
    for (const run of runs) {
      out.push({
        taskId: run.taskId,
        value: run.value ?? null,
        iteration: run.iteration ?? null,
        attempts: Array.isArray(run.attempts)
          ? run.attempts.map((attempt) => attempt?.state?.current ?? null)
          : [],
        history: Array.isArray(run.state?.histories)
          ? run.state.histories.map((entry) => entry?.state ?? null)
          : [],
        state: run.state?.current ?? null,
        outputs: run.outputs ?? null,
      });
      if (Array.isArray(run.taskRunList)) walk(run.taskRunList);
    }
  };
  walk(detail.taskRunList ?? []);
  return out;
}

/** The parsed HTTP answer body of one Kestra task output entry. */
export function kestraResponseBody(entry) {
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
}

/**
 * The HTTP step answers of one batch execution. The HTTP task id is `step`; the ForEach value is
 * the step name. The attempt list and state history stay on each answer so a retry never poses as
 * the first invocation (review R2).
 */
export function kestraDispatchAnswers(detail) {
  return kestraTaskOutputs(detail)
    .filter((entry) => entry.taskId === 'step')
    .map((entry) => ({
      taskId: entry.taskId,
      step: entry.value,
      iteration: entry.iteration,
      state: entry.state,
      attempts: entry.attempts,
      history: entry.history,
      body: kestraResponseBody(entry),
    }));
}

/**
 * S8: the held Kestra update task must record a FAILED attempt before its retry reaches SUCCESS.
 * An answer whose adapter dropped the step value or the attempt history is refused here.
 */
export function s8UpdateRetried(entry) {
  if (!entry || entry.step !== 'updateApiData') return false;
  const sequence = [
    ...(Array.isArray(entry.attempts) ? entry.attempts : []),
    ...(Array.isArray(entry.history) ? entry.history : []),
  ];
  const failed = sequence.indexOf('FAILED');
  return (
    failed >= 0 &&
    entry.state === 'SUCCESS' &&
    sequence.lastIndexOf('SUCCESS') > failed
  );
}

/** The worker log records of the update invocations of one S8 job execution. */
export function workerStepInvocations(
  log,
  { jobId, executionId, step = 'updateApiData', batch = 0 },
) {
  const entries = [];
  const prefix = `job-step step=${step} `;
  for (const line of String(log ?? '').split('\n')) {
    if (!line.startsWith(prefix)) continue;
    if (
      !line.includes(` job=${jobId} `) ||
      !line.includes(` execution=${executionId} `) ||
      !line.includes(` batch=${batch} `)
    )
      continue;
    const attempt = Number(/ attempt=(\d+)/.exec(line)?.[1]);
    if (!Number.isInteger(attempt)) continue;
    if (line.endsWith(' start')) {
      entries.push({ kind: 'start', attempt });
      continue;
    }
    const refused = / refused status=(\d+) error=([a-z-]+)/.exec(line);
    if (refused) {
      entries.push({
        kind: 'refused',
        attempt,
        status: Number(refused[1]),
        error: refused[2],
      });
      continue;
    }
    const done = / done (\{.*\})$/.exec(line);
    if (done) {
      try {
        entries.push({ kind: 'answer', attempt, body: JSON.parse(done[1]) });
      } catch {
        entries.push({ kind: 'answer', attempt, body: null });
      }
    }
  }
  return entries;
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
  const taskOutputs = (detail) => kestraTaskOutputs(detail);
  const responseBody = (entry) => kestraResponseBody(entry);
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
            if (!response.ok) return false;
            const body = await response.json();
            return Array.isArray(body.results) && body.results.length > 0;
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
        const running = rows.find((one) => one.claimed_at !== null);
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
              : ` :: ${String(JSON.stringify(check.detail) ?? 'undefined').slice(0, 1200)}`) +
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
    artifactsRoot,
  } = context;

  /** One direct worker dispatch with the same body that Kestra sends (`dispatch.ts:432-454`). */
  const dispatchJobStep = async (body) => {
    const response = await fetch(`${kestra.workerOrigin}/dispatch/job-step`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: await kestra.workerAuthorization(),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120_000),
    });
    const text = await response.text();
    assert.equal(
      response.status,
      200,
      `The direct job-step dispatch answered ${response.status}: ${text}`,
    );
    return JSON.parse(text);
  };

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
   * One Kestra start of the `job_execution_batch` flow with the inputs that the production
   * dispatcher sends (`deployment/kestra/job-execution-batch.yaml`). The flow has no attempt input:
   * Kestra answers the stored attempt with the `taskrun.attemptsCount` of its own tries.
   */
  const startBatch = (job, batch, steps = ['updateApiData', 'verifyApiData']) =>
    kestraApi.start('job_execution_batch', {
      customerId: customer,
      jobId: job.job_id,
      correlationId: job.correlation_id,
      executionId: batch.application_execution_id,
      batch: Number(batch.batch),
      steps: JSON.stringify(steps),
    });

  /** The HTTP step answers of one batch execution, with step value and attempt history. */
  const dispatchAnswers = (detail) => kestraDispatchAnswers(detail);
  const refreshJob = async (refreshJobId, timeout = 240_000) =>
    waitUntil(
      `The refresh job ${refreshJobId} did not end`,
      async () => {
        const row = await db.job(refreshJobId);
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
      'The preview links one job row',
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
    const devices = takeDevices(20);
    await faults.addCounter();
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
    // The duplicate starts once the verify step has written batch 0, while the job execution
    // is still open on its tail step (`job_execution` flow, `deployment/kestra/job-execution.yaml`).
    // Both batch steps then answer `done` from the recorded batch rows
    // (`cc.claim_job_execution_batch`, migration 040:473-475).
    await waitUntil(
      'The batch did not settle',
      async () => {
        const files = await db.resultFiles(seeded.jobId);
        return files.length > 0 && files[0].status === 'settled';
      },
      { timeout: 120_000, interval: 50 },
    );
    const header = await db.job(seeded.jobId);
    // The second start posts the reserved attempt again, as a duplicate dispatcher would.
    const secondExecution = await startBatch(header, reserved);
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
      (await faults.patchCount()) === devices.length,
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
      Number(after[0].attempt_count) === Number(reserved.attempt_id) &&
      after[0].status === 'succeeded';
    rec.check('The batch keeps the attempt of the first claim', kept, {
      attemptBefore: reserved.attempt_id,
      attemptAfter: after[0].attempt_count,
      status: after[0].status,
    });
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
    'A start while Kestra is stopped and an API restart',
    async (rec) => {
      const [firstDevice] = takeDevices(1);
      await faults.addCounter();
      docker('stop', '--time', '90', kestraName);
      try {
        const before = await preview(admin, [firstDevice], {
          field: 'annotatedLocation',
          mode: 'replace',
          value: 'Restart room',
        });
        const refused = await api.call(
          admin,
          `/api/devices/updates/previews/${before.previewId}/confirm`,
          {
            method: 'POST',
            body: {
              manifestDigest: before.manifestDigest,
              acknowledged: true,
            },
          },
        );
        const refusedBody = bodyOf(refused);
        rec.observe('confirmWhileStopped', {
          status: refused.status,
          body: refusedBody,
        });
        // `JobStart.launch` answers 503 `orchestration-unavailable` when Kestra accepts no start
        // (`api/src/app/jobs/job-start.ts:124,505`). `DeviceWriteConfirm.confirm` keeps that answer
        // and the row keeps no execution (`api/src/app/devices/device-write-confirm.ts:217-220`).
        rec.check(
          'A confirm while Kestra is stopped answers 503',
          refused.status === 503,
          refused.status,
        );
        rec.check(
          'A confirm while Kestra is stopped answers orchestration-unavailable',
          refusedBody?.reason === 'orchestration-unavailable',
          refusedBody,
        );
        const refusedJobId = devicePreviewJobId(before.previewId);
        const jobRow = await db.row(
          `SELECT j.job_id,count(e.execution_id)::integer AS executions
           FROM cc.jobs j
           LEFT JOIN cc.job_executions e ON e.job_id=j.job_id
           WHERE j.job_id=$1 GROUP BY j.job_id`,
          [refusedJobId],
        );
        rec.observe('refusedJob', jobRow ?? null);
        rec.check(
          'The refused confirm records no execution',
          jobRow?.job_id === refusedJobId && Number(jobRow.executions) === 0,
          jobRow ?? null,
        );
        rec.check(
          'The refused confirm sends no PATCH',
          (await faults.patchCount()) === 0,
          await faults.patchCount(),
        );
        await restartApi();
        docker('start', kestraName);
        refreshKestraOrigin();
        try {
          await kestraApi.waitReady();
        } catch (error) {
          containerDiagnosis(rec, kestraName);
          throw error;
        }
        // The restarted API sits behind the edge server. Its first proxied request can ride a
        // pooled connection to the stopped API process and fail, so wait for a 200 first.
        await waitUntil(
          'The restarted API did not answer the session read',
          async () => {
            try {
              return (
                (await api.call(admin, '/api/auth/session')).status === 200
              );
            } catch {
              return false;
            }
          },
          { timeout: 60_000, interval: 500 },
        );
        // A fresh preview runs after both restarts. The earlier preview holds its row and no
        // execution (`job-start.ts:306-310`, `device-write-confirm.ts:217-220`).
        const [deviceId] = takeDevices(1);
        const fresh = await preview(admin, [deviceId], {
          field: 'annotatedLocation',
          mode: 'replace',
          value: 'Restart room after recovery',
        });
        const receipt = await confirm(
          admin,
          fresh.previewId,
          fresh.manifestDigest,
        );
        const job = await jobTerminal(receipt.jobId);
        rec.observe('job', {
          status: job.status,
          succeeded: job.succeeded,
          failed: job.failed,
        });
        rec.check(
          'The job ends completed after both restarts',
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
      ms: 60_000,
      count: 1,
    });
    const seeded = await seedJob({
      devices,
      value: 'Killed batch',
      batchSize: 2,
    });
    const claimed = await waitBatch(
      seeded.jobId,
      (one) => one.claimed_at !== null && one.status === 'running',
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
    // Kestra retries the failed HTTP task after 5 s (`job-execution-batch.yaml:66-70`). The
    // first retry repeats attempt 0 and answers 409 `step-busy` because a killed worker releases
    // nothing; the second retry carries attempt 1 (`taskrun.attemptsCount`) and takes the batch
    // over (`cc.claim_job_execution_batch`, migration 040:447-485). Start the worker now so it
    // answers the second retry.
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
    const rotated = await waitBatch(
      seeded.jobId,
      (one) => Number(one.attempt_id) > Number(firstAttempt),
      'The Kestra retry did not take the batch over',
      180_000,
      200,
    );
    const rotatedAt = Date.now();
    rec.observe('takeover', {
      reservedAt: new Date(rotatedAt).toISOString(),
      attemptBefore: firstAttempt,
      attempt: rotated.attempt_id,
      status: rotated.status,
      executionId: rotated.execution_id,
    });
    rec.check(
      'The Kestra retry takes the batch over with the next attempt',
      Number(rotated.attempt_id) > Number(firstAttempt),
      { attemptBefore: firstAttempt, attempt: rotated.attempt_id },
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
      'Both operations end succeeded',
      operations.length === 2 &&
        operations.every((one) => one.status === 'succeeded'),
      operations.map((one) => [
        one.operation_number,
        one.status,
        one.verified_by,
      ]),
    );
    rec.check(
      'The PATCH count stays within two requests per device',
      (await faults.patchCount()) >= 2 && (await faults.patchCount()) <= 4,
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
    const startedAtIso = new Date().toISOString();
    // Hold the original update round's PATCH inside the mock for 7 s, below the 10 s
    // transport timeout (`libs/google-connection/src/lib/provider.ts:365`). The takeover
    // claims batch 0 while the original invocation still waits, and records the canonical
    // success. A second hold gives the entry-time stale attempt a window while attempt 1 owns
    // the running batch.
    const hold = await faults.addFault({
      kind: 'hang',
      method: PATCH_METHOD,
      ms: 7000,
      count: 1,
    });
    const seeded = await seedJob({
      devices,
      value: 'Stale attempt',
      batchSize: 2,
    });
    const claimed = await waitBatch(
      seeded.jobId,
      (one) =>
        one.claimed_at !== null &&
        one.status === 'running' &&
        Number(one.batch) === 0,
      'The batch was not claimed',
      120_000,
      200,
    );
    await faults.waitRemaining(hold.id, 0, 120_000);
    const applicationExecutionId = claimed.application_execution_id;
    const readUpdateBatch = () =>
      db.row(
        `SELECT status,attempt,success_count,failure_count
           FROM cc.job_execution_batches
          WHERE execution_id=$1 AND step_name='updateApiData' AND batch=0`,
        [applicationExecutionId],
      );
    const originalUpdate = await readUpdateBatch();
    const originalAttempt = Number(originalUpdate?.attempt);
    rec.observe('originalUpdate', {
      attempt: originalUpdate?.attempt ?? null,
      status: originalUpdate?.status ?? null,
      executionId: applicationExecutionId,
    });
    const takeoverHold = await faults.addFault({
      kind: 'hang',
      method: PATCH_METHOD,
      ms: 2000,
      count: 1,
    });
    const header = await db.job(seeded.jobId);
    const identity = {
      customerId: customer,
      jobId: seeded.jobId,
      correlationId: header.correlation_id,
      executionId: applicationExecutionId,
      batch: 0,
    };
    const takeoverResult = dispatchJobStep({
      ...identity,
      step: 'updateApiData',
      attempt: originalAttempt + 1,
    }).then(
      (answer) => ({ answer }),
      (error) => ({ error }),
    );
    const rotated = await waitUntil(
      'The takeover update attempt did not claim batch 0',
      async () => {
        const row = await readUpdateBatch();
        return row?.status === 'running' &&
          Number(row.attempt) > originalAttempt
          ? row
          : null;
      },
      { timeout: 30_000, interval: 50 },
    );
    rec.observe('takeover', {
      status: rotated.status,
      attemptBefore: originalAttempt,
      attempt: rotated.attempt,
      executionId: applicationExecutionId,
    });
    rec.check(
      'The takeover update attempt claims batch 0 across the original invocation',
      rotated.status === 'running' && Number(rotated.attempt) > originalAttempt,
      { attemptBefore: originalAttempt, attempt: rotated.attempt },
    );
    await faults.waitRemaining(takeoverHold.id, 0, 30_000);
    // Entry-time stale control, kept separately: attempt 0 arrives while attempt 1 owns the
    // running batch and answers stale with zero counts and no write
    // (`job-steps.ts:838-847`, migration 040:488-489).
    const patchBeforeStaleEntry = await faults.patchCount();
    const staleEntryAnswer = await dispatchJobStep({
      ...identity,
      step: 'updateApiData',
      attempt: originalAttempt,
    });
    const patchAfterStaleEntry = await faults.patchCount();
    rec.observe('entryTimeStale', {
      answer: staleEntryAnswer,
      patchBefore: patchBeforeStaleEntry,
      patchAfter: patchAfterStaleEntry,
    });
    rec.check(
      'The entry-time stale update attempt answers stale with no writes',
      staleEntryAnswer?.outcome === 'stale' &&
        Number(staleEntryAnswer.successCount) === 0 &&
        Number(staleEntryAnswer.failureCount) === 0 &&
        patchAfterStaleEntry === patchBeforeStaleEntry,
      staleEntryAnswer,
    );
    const settledTakeover = await takeoverResult;
    if (settledTakeover.error) throw settledTakeover.error;
    const takeoverAnswer = settledTakeover.answer;
    const patchAfterTakeover = await faults.patchCount();
    rec.observe('takeoverAnswer', takeoverAnswer);
    rec.check(
      'The takeover update attempt answers succeeded with the two writes',
      takeoverAnswer?.outcome === 'succeeded' &&
        Number(takeoverAnswer.successCount) === devices.length &&
        Number(takeoverAnswer.failureCount) === 0,
      takeoverAnswer,
    );
    const takeoverBatch = await readUpdateBatch();
    rec.check(
      'The batch records the takeover attempt and its two successes',
      takeoverBatch?.status === 'succeeded' &&
        Number(takeoverBatch.attempt) === originalAttempt + 1 &&
        Number(takeoverBatch.success_count) === devices.length &&
        Number(takeoverBatch.failure_count) === 0,
      takeoverBatch,
    );
    const execution = await db.row(
      'SELECT folder_path FROM cc.job_executions WHERE execution_id=$1',
      [applicationExecutionId],
    );
    const canonicalPath = `jobs/${execution.folder_path}/updateApiData/batchResults0.json`;
    const canonicalBeforeRelease = await readFile(
      join(artifactsRoot, canonicalPath),
      'utf8',
    );
    // Let the original held PATCH finish. It resumes at `writeRound` after the takeover persisted
    // the same immutable round path, so it answers 409 `job-file-conflict`
    // (`job-steps.ts:919,3313-3322`). Kestra retries with the next attempt, whose claim finds the
    // terminal batch and answers done with the recorded counts (`job-steps.ts:838-840`,
    // migration 040:480-483). The held invocation that persists its round before takeover and
    // reaches the publication fence is covered by the S8 fixture regression
    // (`job-steps.ts:923,3258-3261`).
    const job = await jobTerminal(seeded.jobId, 600_000);
    const topExecution = await kestraApi.waitExecution(seeded.executionId);
    rec.observe('originalJobExecutionState', topExecution.state.current);
    const originalBatchExecution = await waitUntil(
      'The original batch execution did not end',
      async () => {
        const list = await kestraApi.search('job_execution_batch', 100);
        for (const summary of list) {
          const started = summary.startDate ?? summary.state?.startDate;
          if (started !== undefined && started < startedAtIso) continue;
          const detail = await kestraApi.execution(summary.id);
          const jobId = detail.inputs?.jobId ?? summary.inputs?.jobId;
          if (
            String(jobId) === seeded.jobId &&
            terminalExecutionStates.has(detail.state?.current)
          )
            return detail;
        }
        return null;
      },
      { timeout: 120_000, interval: 1000 },
    );
    const originalAnswers = dispatchAnswers(originalBatchExecution);
    const updateTasks = originalAnswers.filter(
      (one) => one.step === 'updateApiData',
    );
    const retriedTask = updateTasks.find((one) => s8UpdateRetried(one)) ?? null;
    const workerLog = docker(
      'logs',
      '--since',
      String(Math.floor(new Date(startedAtIso).getTime() / 1000) - 2),
      workerName,
    );
    const invocations = workerStepInvocations(workerLog, {
      jobId: seeded.jobId,
      executionId: applicationExecutionId,
    });
    const heldRefusal =
      invocations.find(
        (one) =>
          one.kind === 'refused' &&
          one.attempt === originalAttempt &&
          one.status === 409 &&
          one.error === 'job-file-conflict',
      ) ?? null;
    const retryLogAnswer =
      invocations.find(
        (one) =>
          one.kind === 'answer' &&
          one.body?.outcome === 'done' &&
          Number(one.body.successCount) === devices.length &&
          Number(one.body.failureCount) === 0,
      ) ?? null;
    const retryLogIndex = invocations.indexOf(retryLogAnswer);
    const heldRefusalIndex = invocations.indexOf(heldRefusal);
    rec.observe('originalBatchExecution', {
      id: originalBatchExecution.id,
      state: originalBatchExecution.state.current,
      answers: originalAnswers,
    });
    rec.observe('updateTaskAnswers', updateTasks);
    rec.observe('workerUpdateInvocations', invocations);
    rec.observe('heldOriginalRefusal', heldRefusal);
    rec.observe('retryLogAnswer', retryLogAnswer);
    const patchAfterOriginal = await faults.patchCount();
    rec.observe('patchCount', {
      afterStaleEntry: patchAfterStaleEntry,
      afterTakeover: patchAfterTakeover,
      afterOriginal: patchAfterOriginal,
      devices: devices.length,
    });
    rec.check(
      'The held original update invocation answers 409 job-file-conflict',
      heldRefusal !== null &&
        retryLogIndex > heldRefusalIndex &&
        heldRefusalIndex >= 0,
      {
        attempt: originalAttempt,
        heldRefusal,
        retryLogIndex,
        heldRefusalIndex,
        invocations,
      },
    );
    rec.check(
      'The update task records the held attempt FAILED before its retry succeeds',
      retriedTask !== null,
      {
        step: retriedTask?.step ?? null,
        state: retriedTask?.state ?? null,
        attempts: retriedTask?.attempts ?? null,
        history: retriedTask?.history ?? null,
        tasks: updateTasks.map((one) => ({
          step: one.step,
          state: one.state,
          attempts: one.attempts,
          history: one.history,
        })),
      },
    );
    rec.check(
      'The retry answers done with the canonical counts',
      originalBatchExecution.state.current === 'SUCCESS' &&
        retryLogAnswer !== null &&
        retriedTask?.body?.outcome === 'done' &&
        Number(retriedTask.body.successCount) === devices.length &&
        Number(retriedTask.body.failureCount) === 0,
      {
        state: originalBatchExecution.state.current,
        retryLogAnswer,
        body: retriedTask?.body ?? null,
      },
    );
    const canonicalAfterRelease = await readFile(
      join(artifactsRoot, canonicalPath),
      'utf8',
    );
    const updateBatchAfterRelease = await readUpdateBatch();
    const parsed = JSON.parse(canonicalAfterRelease);
    rec.observe('canonicalUpdate', {
      path: canonicalPath,
      unchanged: canonicalBeforeRelease === canonicalAfterRelease,
      batchStatus: updateBatchAfterRelease?.status,
      batchSuccess: updateBatchAfterRelease?.success_count,
      batchFailure: updateBatchAfterRelease?.failure_count,
      batchAttempt: updateBatchAfterRelease?.attempt,
      success: parsed.success?.length ?? null,
      failure: parsed.failure?.length ?? null,
    });
    rec.check(
      'The canonical update file and batch keep the takeover output and counts',
      canonicalBeforeRelease === canonicalAfterRelease &&
        updateBatchAfterRelease?.status === 'succeeded' &&
        Number(updateBatchAfterRelease.attempt) === originalAttempt + 1 &&
        Number(updateBatchAfterRelease.success_count) === devices.length &&
        Number(updateBatchAfterRelease.failure_count) === 0 &&
        parsed.success?.length === devices.length &&
        (parsed.failure?.length ?? 0) === 0,
      {
        unchanged: canonicalBeforeRelease === canonicalAfterRelease,
        batch: updateBatchAfterRelease,
        success: parsed.success?.length ?? null,
        failure: parsed.failure?.length ?? null,
      },
    );
    // The original held request wrote its two parts before takeover; the takeover round wrote
    // its own two parts. A duplicate write after takeover raises the count; a scripted count
    // of 100 fails this check. Recovery replay after a kill is S7.
    rec.check(
      'No PATCH runs after the takeover round',
      patchAfterOriginal === patchAfterTakeover &&
        patchAfterTakeover === devices.length * 2,
      {
        devices: devices.length,
        beforeStale: patchBeforeStaleEntry,
        afterStale: patchAfterStaleEntry,
        afterTakeover: patchAfterTakeover,
        afterOriginal: patchAfterOriginal,
      },
    );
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
      'Both operations end succeeded',
      operations.length === devices.length &&
        operations.every((one) => one.status === 'succeeded'),
      operations.map((one) => [
        one.operation_number,
        one.status,
        one.verified_by,
      ]),
    );
    const rows = await Promise.all(devices.map((id) => db.device(id)));
    rec.observe(
      'deviceAfter',
      rows.map((row) => ({
        value: row?.annotated_location,
        stamp: row?.annotated_location_observed_at,
      })),
    );
    rec.check(
      'Both device rows hold the written value',
      rows.every((row) => row?.annotated_location === 'Stale attempt'),
      rows.map((row) => row?.annotated_location),
    );
    rec.check(
      'The job ends completed with two successes',
      job.status === 'completed' &&
        Number(job.succeeded) === devices.length &&
        Number(job.failed) === 0,
      { status: job.status, succeeded: job.succeeded, failed: job.failed },
    );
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
      // `classifyWrite` records the Google reason of a 403 refusal on the operation
      // (`device-update.ts:361-372`), and `finishedFailure` falls back to `request-failed` for a
      // code outside the Google failure schema (`job-types.ts:24-43`).
      rec.check(
        'The forbidden operation reads failed with forbidden and the job failure reads request-failed',
        failedOperation.status === 'failed' &&
          failedOperation.outcome_reason === 'forbidden' &&
          failedOperation.google_status === 403 &&
          failedOperation.google_reason === 'forbidden' &&
          job.failure === 'request-failed',
        {
          status: failedOperation.status,
          reason: failedOperation.outcome_reason,
          googleStatus: failedOperation.google_status,
          failure: job.failure,
        },
      );
      // A new model batch finishes with status `succeeded` even when an item failed
      // (`job-steps.ts:3278-3293`, `outcomeOf` at 3490-3494). The other batch still runs in the
      // same execution. The operation identities name the forbidden batch, because the injected
      // 403 can reach either batch (`040-job-executions.sql:444-501`), so no ordinal batch
      // selection is stable.
      rec.check(
        'The other batch runs and succeeds beside the forbidden batch',
        s9ForbiddenBatchBesideSuccess({ batches, operations }),
        {
          batches: batches.map((one) => [
            one.batch,
            one.status,
            one.succeeded,
            one.failed,
          ]),
          operations: operations.map((one) => [
            one.operation_number,
            one.batch,
            one.status,
            one.outcome_reason,
            one.google_status,
          ]),
        },
      );
      rec.check(
        'The job ends completed-with-errors with one success and one failure',
        job.status === 'completed-with-errors' &&
          Number(job.succeeded) === 1 &&
          Number(job.failed) === 1,
        {
          status: job.status,
          succeeded: job.succeeded,
          failed: job.failed,
        },
      );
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
        // The device job model writes no overlay row: the cache step applies verified values
        // directly to `cc.devices` (`deployment/postgres/migrations/044-device-job-steps.sql:105-111`).
        rec.check(
          'No overlay row is written by the device job model',
          overlay === undefined,
          overlay,
        );
        rec.check(
          'The observation stamp falls inside the write job window',
          row.annotated_location_observed_at !== null &&
            job.started_at !== null &&
            job.finished_at !== null &&
            new Date(row.annotated_location_observed_at).getTime() >=
              new Date(job.started_at).getTime() &&
            new Date(row.annotated_location_observed_at).getTime() <=
              new Date(job.finished_at).getTime(),
          {
            stamp: row.annotated_location_observed_at,
            startedAt: job.started_at,
            finishedAt: job.finished_at,
          },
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
        const stampIso = (value) =>
          value === null || value === undefined
            ? null
            : new Date(value).toISOString();
        const findRefreshJob = (mark, deviceId) =>
          waitUntil(
            `The Reconcile started no deviceSync refresh job targeting ${deviceId}`,
            async () => {
              const row = await db.row(
                `SELECT job_id,display_id,type,config_path
                   FROM cc.jobs
                  WHERE customer_id=$1 AND type='deviceSync'
                    AND created_at >= $2::timestamptz
                  ORDER BY created_at DESC,job_id
                  LIMIT 1`,
                [customer, mark],
              );
              if (!row?.config_path) return null;
              try {
                const config = JSON.parse(
                  await readFile(
                    join(artifactsRoot, 'jobs', row.config_path),
                    'utf8',
                  ),
                );
                if (config?.type !== 'deviceSync') return null;
                if (
                  !JSON.stringify(config?.data?.devices ?? []).includes(
                    deviceId,
                  )
                )
                  return null;
                return { ...row, config };
              } catch {
                return null;
              }
            },
            { timeout: 60_000, interval: 100 },
          );
        const refreshObservation = async (jobId) => {
          const execution = await waitUntil(
            `The refresh job ${jobId} has no execution row`,
            async () =>
              (await db.row(
                `SELECT folder_path FROM cc.job_executions
                  WHERE job_id=$1 ORDER BY number DESC LIMIT 1`,
                [jobId],
              )) ?? null,
            { timeout: 60_000, interval: 100 },
          );
          const relative = [
            'jobs',
            execution.folder_path,
            'fetchFromApi',
            'batchResults0.json',
          ].join('/');
          const absolute = join(artifactsRoot, relative);
          const parsed = await waitUntil(
            `The refresh job ${jobId} wrote no fetch result at ${relative}`,
            async () => {
              try {
                return JSON.parse(await readFile(absolute, 'utf8'));
              } catch {
                return null;
              }
            },
            { timeout: 60_000, interval: 100 },
          );
          const entries = [
            ...(parsed.success ?? []),
            ...(parsed.failure ?? []),
          ];
          const entry = entries.find((one) =>
            Object.prototype.hasOwnProperty.call(one, deviceId),
          );
          const value = entry?.[deviceId] ?? null;
          return {
            jobId,
            path: relative,
            observedAt: value?.observedAt ?? null,
            value: value?.annotatedLocation ?? null,
            entry: value,
          };
        };
        const refreshPublication = async (
          jobId,
          deviceId,
          mark,
          { finished: requireFinished = true } = {},
        ) => {
          const entityBatch = await waitUntil(
            `The refresh publication of job ${jobId} did not name ${deviceId}`,
            async () =>
              events
                .slice(mark)
                .find(
                  (one) =>
                    one.channel === 'entity' &&
                    one.event.type === 'entity-batch' &&
                    one.event.jobId === jobId &&
                    (one.event.ids ?? []).includes(deviceId),
                ) ?? null,
            { timeout: 120_000, interval: 100 },
          );
          const finished = requireFinished
            ? await waitUntil(
                `The refresh publication of job ${jobId} did not finish`,
                async () =>
                  events
                    .slice(mark)
                    .find(
                      (one) =>
                        one.channel === 'entity' &&
                        one.event.type === 'job-finished' &&
                        one.event.job?.jobId === jobId,
                    ) ?? null,
                { timeout: 120_000, interval: 100 },
              )
            : null;
          await waitUntil(
            `The refresh job ${jobId} publications did not drain`,
            async () => (await db.publications(jobId)).length === 0,
            { timeout: 60_000, interval: 250 },
          );
          return {
            entityBatch,
            finished,
            entityBatchIndex: events.indexOf(entityBatch),
            entityBatchEvent: entityBatch.event,
          };
        };
        const [deviceId] = takeDevices(1);
        const device = await db.device(deviceId);
        const valueR = `Read back R ${variant}`;
        const valueN = `Read back N ${variant}`;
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
            value: valueN,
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
        // Mark the event log and the job revision before the request.
        const eventMark = events.length;
        const reference = await db.row('SELECT clock_timestamp()::text AS now');
        const revisionBeforeReconcile = Number(
          (await db.job(seeded.jobId)).revision,
        );
        const reconciled = await api.call(
          admin,
          `/api/jobs/${displayId}/operations/1/reconcile`,
          { method: 'POST', body: {} },
        );
        assert.equal(reconciled.status, 202, reconciled.text);
        // Reconcile starts a separate deviceSync refresh
        // (`api/src/app/jobs/job-execution-item-reads.ts:480-495`). Identify that job
        // before any later refresh can start.
        const refresh = await findRefreshJob(reference.now, deviceId);
        await faults.waitRemaining(hang.id, 0, 60_000);
        let page = null;
        let newerPage = null;
        let newerJob = null;
        let newerObservation = null;
        let newerPublication = null;
        let jobN = null;
        let rowN = null;
        if (variant === 'refresh') {
          await makeStale(deviceId);
          page = await queryPage(admin, {
            predicates: [
              {
                field: 'serialNumber',
                operator: 'equals',
                value: device.serial_number,
              },
            ],
          });
          rec.observe('pageRefreshJobId', page.refreshJobId);
          rec.check(
            'The page read reuses the in-flight reconcile refresh claim',
            page.refreshJobId === null,
            page.refreshJobId,
          );
          // The claim holds the device for two minutes (`entity-refresh.ts:46-47,92-101`).
          // Remove the one member to simulate the claim window passing while the mock
          // still holds the older refresh answer, so a genuine newer refresh can start. The
          // Redis ACL allows ZREM but not ZSCORE (`deployment/redis/runtime.mjs:11`).
          const claimKey = `cc:entity-inflight:device:${customer}`;
          const claimRemoved = Number(await cache.zRem(claimKey, deviceId));
          rec.observe('claimWindow', { claimRemoved });
          if (claimRemoved === 1) {
            await makeStale(deviceId);
            newerPage = await queryPage(admin, {
              predicates: [
                {
                  field: 'serialNumber',
                  operator: 'equals',
                  value: device.serial_number,
                },
              ],
            });
            rec.observe('newerRefreshJobId', newerPage.refreshJobId);
            if (typeof newerPage.refreshJobId === 'string') {
              newerJob = await refreshJob(newerPage.refreshJobId, 240_000);
              newerObservation = await refreshObservation(
                newerPage.refreshJobId,
              );
              newerPublication = await refreshPublication(
                newerPage.refreshJobId,
                deviceId,
                eventMark,
              );
            }
          }
        } else {
          const receipt = await confirm(
            admin,
            prepared.previewId,
            prepared.manifestDigest,
          );
          jobN = await jobTerminal(receipt.jobId, 600_000);
          rowN = await db.device(deviceId);
          rec.observe('jobN', {
            jobId: receipt.jobId,
            status: jobN.status,
            succeeded: jobN.succeeded,
            failed: jobN.failed,
            stamp: rowN.annotated_location_observed_at,
          });
        }
        // Wait for the older Reconcile refresh to settle and publish. Its fetch started
        // before the newer observation, so its answer may land after the newer one.
        const refreshEnded = await refreshJob(refresh.job_id, 240_000);
        const refreshRead = await refreshObservation(refresh.job_id);
        const refreshPublished = await refreshPublication(
          refresh.job_id,
          deviceId,
          eventMark,
        );
        await waitUntil(
          `The publications of job ${seeded.jobId} did not drain`,
          async () => (await db.publications(seeded.jobId)).length === 0,
          { timeout: 60_000, interval: 250 },
        );
        const row = await db.device(deviceId);
        const overlay = await db.overlay(deviceId);
        const stampBefore = new Date(
          device.annotated_location_observed_at ?? 0,
        ).getTime();
        rec.observe('refreshJob', {
          jobId: refresh.job_id,
          status: refreshEnded.status,
          fetchObservedAt: refreshRead.observedAt,
          fetchValue: refreshRead.value,
          publicationJobId: refreshPublished.entityBatchEvent?.jobId ?? null,
          entityBatchIndex: refreshPublished.entityBatchIndex,
        });
        if (newerJob !== null)
          rec.observe('newerRefresh', {
            jobId: newerPage.refreshJobId,
            status: newerJob.status,
            fetchObservedAt: newerObservation.observedAt,
            fetchValue: newerObservation.value,
            entityBatchIndex: newerPublication.entityBatchIndex,
          });
        rec.observe('deviceAfter', {
          value: row.annotated_location,
          stamp: row.annotated_location_observed_at,
        });
        rec.observe('overlay', overlay);
        rec.observe('reconcileWindow', {
          revisionBeforeReconcile,
          revisionAfter: Number((await db.job(seeded.jobId)).revision),
          pendingRows: (await db.publications(seeded.jobId)).length,
          eventsAfterReconcile: events.length - eventMark,
        });
        rec.check('D holds no overlay row', overlay === undefined, overlay);
        rec.check(
          'The reconciled operation of R stays unknown',
          (await db.operations(seeded.jobId))[0]?.status === 'unknown',
          (await db.operations(seeded.jobId))[0]?.status,
        );
        // Follow the refresh job identity in the event stream. The publication belongs
        // to the refresh job, never to R (`worker/src/sync-job-types.ts:741-768,992-1013`).
        rec.check(
          'The refresh publication names the refresh job, not R',
          refreshPublished.entityBatchEvent?.jobId === refresh.job_id &&
            (refreshPublished.entityBatchEvent?.ids ?? []).includes(deviceId) &&
            refreshPublished.finished?.event?.job?.jobId === refresh.job_id,
          {
            entityBatch: refreshPublished.entityBatchEvent,
            finishedJobId: refreshPublished.finished?.event?.job?.jobId ?? null,
          },
        );
        if (variant === 'refresh') {
          const stampF = Date.parse(refreshRead.observedAt ?? '');
          const stampG = Date.parse(newerObservation?.observedAt ?? '');
          const interleaved =
            newerJob?.status === 'completed' &&
            Number.isFinite(stampF) &&
            Number.isFinite(stampG) &&
            stampG > stampF &&
            newerPublication !== null &&
            newerPublication.entityBatchIndex <
              refreshPublished.entityBatchIndex;
          rec.observe('interleaving', {
            verified: interleaved,
            olderStamp: refreshRead.observedAt,
            newerStamp: newerObservation?.observedAt ?? null,
            olderValue: refreshRead.value,
            newerValue: newerObservation?.value ?? null,
          });
          if (interleaved) {
            rec.check(
              'The newer refresh job ends completed',
              newerJob.status === 'completed',
              newerJob.status,
            );
            rec.check(
              'The row keeps the value and stamp of the newer refresh',
              row.annotated_location === valueR &&
                row.annotated_location === newerObservation.value &&
                row.annotated_location_observed_at !== null &&
                new Date(row.annotated_location_observed_at).getTime() ===
                  new Date(newerObservation.observedAt).getTime(),
              {
                value: row.annotated_location,
                stamp: row.annotated_location_observed_at,
                newerStamp: newerObservation.observedAt,
                olderStamp: refreshRead.observedAt,
              },
            );
            rec.check(
              'The stamped observation advances to the newer refresh',
              new Date(row.annotated_location_observed_at).getTime() >
                stampBefore &&
                new Date(row.annotated_location_observed_at).getTime() >
                  new Date(refreshRead.observedAt).getTime(),
              {
                stamp: row.annotated_location_observed_at,
                stampBefore,
                olderStamp: refreshRead.observedAt,
              },
            );
          } else {
            rec.observe(
              'notVerified',
              'The newer refresh did not interleave before the older refresh published; the interleaving is unverified.',
            );
          }
        } else {
          const stampN = rowN?.annotated_location_observed_at
            ? new Date(rowN.annotated_location_observed_at).getTime()
            : Number.NaN;
          const stampF = Date.parse(refreshRead.observedAt ?? '');
          const interleaved =
            jobN?.status === 'completed' &&
            Number.isFinite(stampN) &&
            Number.isFinite(stampF) &&
            stampN > stampF &&
            new Date(jobN.finished_at ?? 0).getTime() <
              new Date(refreshEnded.finished_at ?? 0).getTime();
          rec.observe('interleaving', {
            verified: interleaved,
            writeStamp: rowN?.annotated_location_observed_at ?? null,
            olderStamp: refreshRead.observedAt,
            writeFinishedAt: jobN?.finished_at ?? null,
            refreshFinishedAt: refreshEnded.finished_at,
          });
          if (interleaved) {
            rec.check(
              'The row holds the value of N',
              row.annotated_location === valueN,
              row.annotated_location,
            );
            rec.check(
              'The stamped observation keeps the stamp of N',
              row.annotated_location_observed_at !== null &&
                new Date(row.annotated_location_observed_at).getTime() ===
                  stampN &&
                stampN > stampBefore,
              {
                stamp: row.annotated_location_observed_at,
                stampN: rowN.annotated_location_observed_at,
                stampBefore,
                olderStamp: refreshRead.observedAt,
              },
            );
            rec.check(
              'The older refresh observation is older than the write of N',
              Number.isFinite(stampF) && stampF < stampN,
              { refreshStamp: refreshRead.observedAt, stampN },
            );
          } else {
            rec.observe(
              'notVerified',
              'The write of N did not finish while the older refresh was held; the interleaving is unverified.',
            );
          }
        }
        const rEvents = events
          .slice(eventMark)
          .filter(
            (one) =>
              one.channel === 'entity' && one.event.jobId === seeded.jobId,
          );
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
      telemetryFailure: state.telemetry_failure,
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
    // Kestra retries the failed HTTP task after 5 s (`job-execution-batch.yaml:66-70`). The
    // first retry repeats attempt 0 and answers 409 `step-busy` because a killed worker releases
    // nothing. The second retry carries attempt 1 and takes the batch over
    // (`cc.claim_job_execution_batch`, migration 040:447-485). Start the worker now so it answers
    // the second retry.
    docker('start', workerName);
    try {
      await workerHealthy(60_000);
    } catch (error) {
      containerDiagnosis(rec, workerName);
      throw error;
    }
    const rotated = await waitBatch(
      K.jobId,
      (one) => Number(one.attempt_id) > Number(claimed.attempt_id),
      'The Kestra retry did not return the batch to a new attempt',
      180_000,
      200,
    );
    const rotatedAt = Date.now();
    rec.observe('rotated', {
      at: new Date(rotatedAt).toISOString(),
      attemptBefore: claimed.attempt_id,
      attempt: rotated.attempt_id,
      status: rotated.status,
    });
    rec.check(
      'The Kestra retry reserves the next attempt after the kill claim',
      Number(rotated.attempt_id) > Number(claimed.attempt_id) &&
        rotatedAt > killedAt,
      {
        claimAt: claimed.claimed_at,
        rotatedAt: new Date(rotatedAt).toISOString(),
        attempt: rotated.attempt_id,
      },
    );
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
      // A definite success needs no read-back (`worker/src/device-update.ts:250-273`). The batch
      // result file holds the applied field values only (`worker/src/device-job-types.ts:1398-1414`).
      rec.check(
        `The write of "${entry.name}" records the requested value`,
        operation?.status === 'succeeded' &&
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
