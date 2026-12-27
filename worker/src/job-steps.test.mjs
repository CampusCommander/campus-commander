/**
 * The step endpoint frame of the job execution design (slice 4): the request contract, the
 * refusals, and the frame rules on a temporary job file store and a fake database. The real
 * PostgreSQL run is `job-steps-mock-db.test.mjs`; this file pins the order and the write rules
 * that a real database does not show.
 *
 * Guards of the card with a check here:
 * G2  a retried finished batch answers the recorded counts, with no send and no write
 * G3  a batch whose batchResults file exists finishes from the file under a higher attempt
 * G4  round resume sends only the rounds that have no file
 * G5  a cancel before the claim and a cancel between rounds leave the unsent items cancelled
 * G6  a stale attempt answers 200 stale, sends nothing, and writes no file
 * G7  a batch file with other content answers 409 and starts no step
 * G8  finalize writes results.json once and answers its status on a second call
 * G9  four runs end completed, completed-with-errors, failed, and cancelled
 * G10 no SQL parameter holds an echo item ID
 * G11 an end-to-end run adds one write per state change and a replay adds none
 * G12 a step whose jobId does not own the execution answers 404
 * G13 the production registry is empty and no production source imports the fixture
 * G15 the cache applies the data successes only, once, and a cancel does not stop it
 * S1  an item-level failure answers 200 with its counts (Kestra spike requirement 1)
 * S2  a batch call after the end answers the recorded result or `execution-ended`
 * S3  finalize counts a batch with no final file as interrupted (Kestra spike requirement 3)
 * S4  a live attempt answers 409 `step-busy` (eng-lead ruling 2026-12-11 23:20)
 * R1  a post-claim failure releases its attempt and the repeated attempt recovers; a failed
 *     command issue round sends no second command and keeps its accepted answers (review round 1)
 * R2  a cancel or an error keeps the recorded command outcomes and settles issued commands
 *     `interrupted`, never `cancelled` (review round 1); error finalization merges every completed
 *     issue round and the send/answer journal, so an accepted command keeps its ID and a
 *     sent-unanswered item stays `ambiguous` (review round 2)
 * R3  a live duplicate poll answers 409 and a stale owner publishes neither poll file
 *     (review round 1); a completed waiting round replays at the same round and attempt, while a
 *     held handler still answers 409 `step-busy` (review round 2)
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import {
  DEVICE_EDIT_TEMPLATE_COLUMNS,
  JOB_RESULT_FILE_LIMITS,
  JOB_RESULTS_MAX_BYTES,
  createCsvWriter,
  deviceImportRefusalText,
  jobResultsUpperBound,
  userAccountFailureText,
  userAttributeFailureText,
} from '@campus/application-contracts';
import {
  JOB_STEP_NAMES,
  createJobFileStore,
  batchPath,
  batchResultsPath,
  batchResultsRoundPath,
  jobConfigPath,
  resultsPath,
  stepIndexPath,
  uploadPath,
} from '@campus/job-files';
import { JobStepError, JobStepFrame } from './job-steps.ts';
import { EntityCacheError } from './entity-cache.ts';
import { importJobType } from './device-import-steps.ts';
import { importApplyJobType } from './device-import-apply-steps.ts';
import { userAccountJobTypes } from './user-account-job-types.ts';
import { userAttributeJobTypes } from './user-attribute-job-types.ts';
import { userSchemaJobTypes } from './user-schema-job-types.ts';
import { JOB_TYPES, JobListFailure } from './job-types.ts';
import { deviceJobTypes } from './device-job-types.ts';
import { changeReportJobTypes } from './change-report-job-types.ts';
import {
  accountDirectory,
  googleError,
  startAccountRun,
} from './user-account-job.fixture.mjs';
import { untimed } from './user-write-read-back.fixture.mjs';
import {
  BatchServiceError,
  GoogleBatchService,
  GoogleDeviceReader,
} from '@campus/google-connection';
import {
  fakeGoogle,
  testClock,
} from '../../libs/google-connection/src/lib/batch-fake.mjs';
import {
  ECHO_DATA_KEY,
  ECHO_TYPE,
  ECHO_WORKFLOW,
  createEchoJobType,
  echoItem,
  echoJobConfig,
} from './job-step-echo.fixture.ts';

const terminalExecution = new Set([
  'completed',
  'completed-with-errors',
  'failed',
  'needs-review',
  'cancelled',
]);
const terminalStep = new Set(['succeeded', 'failed', 'cancelled', 'skipped']);
const terminalBatch = new Set(['succeeded', 'failed', 'cancelled']);

let location;

before(async () => {
  location = await mkdtemp(join(tmpdir(), 'cc-job-steps-'));
});

after(async () => {
  if (location) await rm(location, { recursive: true, force: true });
});

/** The abort signal of one frame call. */
const signal = () => AbortSignal.timeout(5_000);

/** Wait for one promise, and fail with `message` when it does not settle within `milliseconds`. */
async function withBound(promise, milliseconds, message) {
  let timer;
  const bound = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), milliseconds);
  });
  try {
    await Promise.race([promise, bound]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A fake database of the seven 040 functions and the one 041 read. It holds the state machine of
 * the real functions: a claim that writes carries `publication`, a repeat of the same attempt
 * carries none, and a terminal row answers `done`.
 */
function fakeDatabase(rows) {
  const calls = [];
  const jobs = new Map(rows.map((row) => [row.jobId, row]));
  const executions = new Map();
  const kestraIds = new Map();
  const refusals = new Set();
  const failures = new Set();
  let numbers = 0;
  let writes = 0;
  let inTransaction = false;
  // One lost summary write, to replay the cancel answer of a single step (review R5).
  const screenCalls = [];
  let failNextFinish = false;
  let beginRefusal = false;
  let claimHandler = () => ({ run: true });
  let claimCode = null;
  let expireResult = 0;
  let screenHandler = (items) =>
    items.map((item) => ({
      itemId: item.id,
      currentPath: item.entity === null ? null : '/',
      outside: false,
    }));

  const refuse = () => {
    const error = new Error('refused');
    error.code = '22023';
    return error;
  };
  const executionOf = (customerId, executionId) => {
    const execution = executions.get(executionId);
    if (!execution || customerId !== execution.customerId) throw refuse();
    return execution;
  };
  const batchOf = (execution, stepName, batch) =>
    [...execution.batches.values()].find(
      (entry) => entry.step === stepName && entry.batch === batch,
    );
  const stepOf = (execution, stepName) =>
    execution.steps.find((entry) => entry.name === stepName);

  const run = (name, values) => {
    if (refusals.has(name)) throw refuse();
    if (failures.has(name)) throw new Error('database-unavailable');
    switch (name) {
      case 'claim_job_schedule_run': {
        if (claimCode !== null) {
          const error = new Error('refused');
          error.code = claimCode;
          throw error;
        }
        return claimHandler(values);
      }
      case 'expire_job_details':
        return expireResult;
      case 'begin_job_execution':
      case 'create_job_execution': {
        const [customerId, jobId, trigger, kestraExecutionId, steps] = values;
        const existing = kestraIds.get(kestraExecutionId);
        if (existing) {
          if (existing.jobId !== jobId) throw refuse();
          return {
            executionId: existing.executionId,
            number: existing.number,
            folderPath: existing.folderPath,
            publication: null,
            ...(existing.failure === 'permission-changed'
              ? { failure: 'permission-changed' }
              : {}),
          };
        }
        if (customerId !== jobs.get(jobId)?.customerId) throw refuse();
        numbers += 1;
        const executionId = randomUUID();
        const execution = {
          executionId,
          jobId,
          customerId,
          number: numbers,
          folderPath: `${jobId}/${executionId}`,
          status: 'queued',
          startedAt: null,
          cancelRequested: false,
          steps: steps.map((step, position) => ({
            name: step,
            position,
            status: 'pending',
            batchCount: null,
            batchesDone: null,
            attempt: null,
            releasedAttempt: null,
          })),
          batches: new Map(),
        };
        executions.set(executionId, execution);
        kestraIds.set(kestraExecutionId, execution);
        writes += 1;
        return {
          executionId,
          number: execution.number,
          folderPath: execution.folderPath,
          publication: { revision: writes },
          ...(beginRefusal ? { failure: 'permission-changed' } : {}),
        };
      }
      case 'read_job_execution': {
        const [customerId, executionId] = values;
        const execution = executionOf(customerId, executionId);
        return {
          executionId,
          jobId: execution.jobId,
          status: execution.status,
          startedAt: execution.startedAt,
          cancelRequested: execution.cancelRequested,
          steps: execution.steps.map((entry) => ({ ...entry })),
        };
      }
      case 'set_job_execution_awaiting': {
        // 040:601-640. The execution moves between running and awaiting-devices, and a repeat of
        // the target status writes nothing.
        const [customerId, executionId, awaiting] = values;
        const execution = executionOf(customerId, executionId);
        const target = awaiting ? 'awaiting-devices' : 'running';
        if (execution.status !== target) {
          if (
            (awaiting && execution.status !== 'running') ||
            (!awaiting && execution.status !== 'awaiting-devices')
          )
            throw refuse();
          execution.status = target;
          writes += 1;
          return {
            outcome: target,
            publication: { revision: writes },
          };
        }
        return { outcome: target, publication: null };
      }
      case 'start_job_execution_step': {
        const [customerId, executionId, stepName, counts] = values;
        const execution = executionOf(customerId, executionId);
        if (terminalExecution.has(execution.status)) throw refuse();
        const step = stepOf(execution, stepName);
        if (!step) throw refuse();
        if (step.status === 'running') {
          // An unbatched step answers a repeat of its own start only (040 start rule). The
          // stored batch_count of null tells an unbatched start from an empty batch list.
          if (step.batchCount === null) {
            if (counts === null)
              return {
                outcome: 'running',
                statusChanged: false,
                publication: null,
              };
            throw refuse();
          }
          if (counts === null) throw refuse();
          const stored = [...execution.batches.values()]
            .filter((entry) => entry.step === stepName)
            .sort((left, right) => left.batch - right.batch)
            .map((entry) => entry.itemCount);
          if (
            stored.length === counts.length &&
            stored.every((count, index) => count === counts[index])
          )
            return {
              outcome: 'running',
              statusChanged: false,
              publication: null,
            };
          throw refuse();
        }
        if (step.status !== 'pending') throw refuse();
        if (execution.status === 'queued') {
          execution.status = 'running';
          execution.startedAt ??= new Date().toISOString();
        }
        step.status = 'running';
        step.batchCount = counts === null ? null : counts.length;
        step.batchesDone = counts === null ? null : 0;
        if (counts !== null)
          counts.forEach((itemCount, batch) =>
            execution.batches.set(`${stepName}:${batch}`, {
              step: stepName,
              batch,
              itemCount,
              status: 'pending',
              attempt: null,
              releasedAttempt: null,
              successCount: 0,
              failureCount: 0,
            }),
          );
        writes += 1;
        return {
          outcome: 'running',
          statusChanged: true,
          publication: { revision: writes },
        };
      }
      case 'claim_job_execution_batch': {
        const [customerId, executionId, stepName, batch, attempt] = values;
        const execution = executionOf(customerId, executionId);
        if (terminalExecution.has(execution.status)) throw refuse();
        const step = stepOf(execution, stepName);
        if (!step || step.status !== 'running') throw refuse();
        const entry = batchOf(execution, stepName, batch);
        if (!entry) throw refuse();
        const cancelRequested = execution.cancelRequested;
        if (terminalBatch.has(entry.status))
          return {
            outcome: 'done',
            successCount: entry.successCount,
            failureCount: entry.failureCount,
            cancelRequested,
          };
        if (entry.status === 'running') {
          if (entry.attempt === attempt)
            return { outcome: 'running', cancelRequested };
          if (entry.attempt === null || attempt < entry.attempt)
            return { outcome: 'stale', cancelRequested };
          entry.attempt = attempt;
        } else {
          entry.status = 'running';
          entry.attempt = attempt;
        }
        writes += 1;
        return {
          outcome: 'running',
          cancelRequested,
          publication: { revision: writes },
        };
      }
      case 'begin_job_execution_send': {
        const [customerId, executionId, stepName, batch, attempt] = values;
        const execution = executionOf(customerId, executionId);
        if (terminalExecution.has(execution.status)) throw refuse();
        const step = stepOf(execution, stepName);
        if (!step || step.status !== 'running') throw refuse();
        const entry = batchOf(execution, stepName, batch);
        if (!entry) throw refuse();
        const cancelRequested = execution.cancelRequested;
        if (terminalBatch.has(entry.status))
          return {
            outcome: 'done',
            successCount: entry.successCount,
            failureCount: entry.failureCount,
            cancelRequested,
          };
        if (entry.status !== 'running' || entry.attempt !== attempt)
          return { outcome: 'stale', cancelRequested };
        if (cancelRequested)
          return { outcome: 'cancelled', cancelRequested: true };
        entry.sendStartedAt ??= new Date().toISOString();
        entry.sendCount = (entry.sendCount ?? 0) + 1;
        return {
          outcome: 'started',
          cancelRequested: false,
          sendCount: entry.sendCount,
        };
      }
      case 'release_job_execution_batch': {
        const [customerId, executionId, stepName, batch, attempt] = values;
        const execution = executionOf(customerId, executionId);
        if (terminalExecution.has(execution.status))
          return { outcome: 'ended' };
        const step = stepOf(execution, stepName);
        if (!step) throw refuse();
        const entry = batchOf(execution, stepName, batch);
        if (!entry) throw refuse();
        if (entry.status === 'running' && entry.attempt === attempt) {
          entry.releasedAttempt = attempt;
          writes += 1;
          return { outcome: 'released' };
        }
        return { outcome: 'stale' };
      }
      case 'recover_job_execution_batch': {
        const [customerId, executionId, stepName, batch, attempt] = values;
        const execution = executionOf(customerId, executionId);
        if (terminalExecution.has(execution.status))
          return { outcome: 'ended' };
        const step = stepOf(execution, stepName);
        if (!step) throw refuse();
        const entry = batchOf(execution, stepName, batch);
        if (!entry) throw refuse();
        if (
          entry.status === 'running' &&
          entry.attempt === attempt &&
          entry.releasedAttempt === attempt
        ) {
          entry.releasedAttempt = null;
          writes += 1;
          return { outcome: 'recovered' };
        }
        if (entry.status === 'running' && entry.attempt === attempt)
          return { outcome: 'busy' };
        return { outcome: 'stale' };
      }
      case 'record_job_execution_poll_round': {
        const [
          customerId,
          executionId,
          stepName,
          batch,
          attempt,
          successCount,
          failureCount,
        ] = values;
        const execution = executionOf(customerId, executionId);
        const entry = batchOf(execution, stepName, batch);
        if (!entry) throw refuse();
        if (terminalBatch.has(entry.status))
          return {
            outcome: 'done',
            successCount: entry.successCount,
            failureCount: entry.failureCount,
          };
        if (entry.status !== 'running' || entry.attempt !== attempt)
          return { outcome: 'stale' };
        if (successCount + failureCount > entry.itemCount) throw refuse();
        if (
          entry.successCount === successCount &&
          entry.failureCount === failureCount
        )
          return {
            outcome: 'running',
            successCount,
            failureCount,
            publication: null,
          };
        entry.successCount = successCount;
        entry.failureCount = failureCount;
        writes += 1;
        return {
          outcome: 'running',
          successCount,
          failureCount,
          publication: { revision: writes },
        };
      }
      case 'finish_job_execution_batch': {
        const [
          customerId,
          executionId,
          stepName,
          batch,
          attempt,
          status,
          successCount,
          failureCount,
        ] = values;
        const execution = executionOf(customerId, executionId);
        if (failNextFinish) {
          failNextFinish = false;
          throw new Error('database-unavailable');
        }
        const entry = batchOf(execution, stepName, batch);
        if (!entry) throw refuse();
        const cancelRequested = execution.cancelRequested;
        if (terminalBatch.has(entry.status))
          return {
            outcome: 'done',
            successCount: entry.successCount,
            failureCount: entry.failureCount,
            cancelRequested,
          };
        if (entry.status !== 'running' || entry.attempt !== attempt)
          return { outcome: 'stale', cancelRequested };
        if (successCount + failureCount > entry.itemCount) throw refuse();
        entry.status = status;
        entry.successCount = successCount;
        entry.failureCount = failureCount;
        stepOf(execution, stepName).batchesDone += 1;
        writes += 1;
        return {
          outcome: status,
          successCount,
          failureCount,
          cancelRequested,
          publication: { revision: writes },
        };
      }
      case 'finish_job_execution_step': {
        const [customerId, executionId, stepName, status] = values;
        const execution = executionOf(customerId, executionId);
        const step = stepOf(execution, stepName);
        if (!step) throw refuse();
        const legal =
          (step.status === 'running' &&
            ['succeeded', 'failed', 'cancelled'].includes(status)) ||
          (step.status === 'pending' &&
            ['skipped', 'cancelled'].includes(status));
        if (!legal) throw refuse();
        if (
          status === 'succeeded' &&
          step.batchCount !== null &&
          step.batchesDone !== step.batchCount
        )
          throw refuse();
        step.status = status;
        writes += 1;
        return { outcome: status, publication: { revision: writes } };
      }
      case 'read_job_step_connection': {
        // The device family reads the live connection before every Google call (slice 6a).
        const [customerId, executionId] = values;
        executionOf(customerId, executionId);
        return {
          outcome: 'ready',
          generation: 1,
          credentialId: '66666666-6666-4666-8666-666666666666',
          envelope: { format: 1 },
          delegatedSubject: 'admin@example.org',
          jobBatchSize: 1000,
          googleBatchLimit: 250,
          quotaTimeLimitSeconds: 900,
          quotaMaxWaitSeconds: 60,
        };
      }
      case 'apply_device_job_values': {
        // The cache step of the device family. The fixture publishes nothing, so the frame answers
        // the applied count and no publication.
        const [customerId, executionId, , entities] = values;
        executionOf(customerId, executionId);
        return { applied: JSON.parse(entities).length, publication: null };
      }
      case 'record_entity_jobs': {
        // The audit writer takes at most 1,000 rows per call and answers the inserted count.
        const [customerId, executionId, rowsJson] = values;
        executionOf(customerId, executionId);
        const rows = JSON.parse(rowsJson);
        if (!Array.isArray(rows) || rows.length > 1000) throw refuse();
        return rows.length;
      }
      case 'finalize_job_execution': {
        const [
          customerId,
          executionId,
          status,
          successCount,
          failureCount,
          code,
        ] = values;
        const execution = executionOf(customerId, executionId);
        if (terminalExecution.has(execution.status)) {
          if (
            execution.status === status &&
            execution.successCount === successCount &&
            execution.failureCount === failureCount &&
            (execution.failure ?? null) === (code ?? null)
          )
            return { outcome: 'done', publication: null };
          throw refuse();
        }
        if (
          (status === 'completed' || status === 'completed-with-errors') &&
          execution.steps.some((entry) => !terminalStep.has(entry.status))
        )
          throw refuse();
        if (status === 'completed' && (failureCount !== 0 || code !== null))
          throw refuse();
        if (status === 'completed-with-errors' && failureCount === 0)
          throw refuse();
        if (status === 'cancelled' && !execution.cancelRequested)
          throw refuse();
        execution.status = status;
        execution.successCount = successCount;
        execution.failureCount = failureCount;
        execution.failure = code;
        writes += 1;
        return {
          outcome: 'done',
          status,
          publication: { revision: writes },
        };
      }
      default:
        throw new Error(`unexpected function ${name}`);
    }
  };

  return {
    calls,
    jobs,
    executions,
    get writes() {
      return writes;
    },
    refuse(name) {
      refusals.add(name);
    },
    fail(name) {
      failures.add(name);
    },
    cancel(executionId) {
      executions.get(executionId).cancelRequested = true;
    },
    failFinishOnce() {
      failNextFinish = true;
    },
    refuseBeginPermission() {
      beginRefusal = true;
    },
    onScreen(handler) {
      screenHandler = handler;
    },
    screenCalls,
    onClaim(handler) {
      claimHandler = handler;
    },
    claimError(code) {
      claimCode = code;
    },
    setExpire(count) {
      expireResult = count;
    },
    stateOf(executionId) {
      return executions.get(executionId);
    },
    batchOf(executionId, stepName, batch) {
      return batchOf(executions.get(executionId), stepName, batch);
    },
    async query(text, values = []) {
      if (text.includes('SET LOCAL idle_in_transaction_session_timeout')) {
        calls.push({ name: 'idle-deadline-exempt', values, inTransaction });
        return { rows: [] };
      }
      if (text.includes('FROM cc.jobs')) {
        calls.push({ name: 'jobs', values, inTransaction });
        const row = jobs.get(values[0]);
        if (!row || row.customerId !== values[1]) return { rows: [] };
        return {
          rows: [
            {
              jobId: row.jobId,
              customerId: row.customerId,
              type: row.type ?? null,
              configPath:
                row.type === undefined ? null : `${row.jobId}/jobConfig.json`,
              batchSize: row.batchSize ?? null,
            },
          ],
        };
      }
      // The errors branch reads the poll batch row for the newest recorded round (review R2).
      if (text.includes('FROM cc.job_execution_batches')) {
        calls.push({ name: 'execution-batches', values, inTransaction });
        const [executionId, stepName, batch, customer] = values;
        const execution = executions.get(executionId);
        if (!execution || execution.customerId !== customer)
          return { rows: [] };
        const entry = batchOf(execution, stepName, batch);
        if (!entry) return { rows: [] };
        return {
          rows: [{ status: entry.status, attempt: entry.attempt }],
        };
      }
      if (text.includes('FROM cc.screen_job_batch_scope')) {
        const items = JSON.parse(values[2]);
        screenCalls.push({ values, items, inTransaction });
        return { rows: screenHandler(items, values) };
      }
      const name = /cc\.([a-z_]+)\(/.exec(text)?.[1];
      if (!name) throw new Error(`unexpected query ${text}`);
      calls.push({ name, values, inTransaction });
      return { rows: [{ result: run(name, values) }] };
    },
    async transaction(work) {
      inTransaction = true;
      try {
        return await work(this);
      } finally {
        inTransaction = false;
      }
    },
    countOf(name) {
      return calls.filter((call) => call.name === name).length;
    },
    calls,
  };
}

/**
 * One job, its jobConfig file, and the frame over the fake database. `rows` adds jobs that the
 * frame reads but that own no execution (guard G12).
 */
async function scenario(over = {}) {
  const jobId = over.jobId ?? randomUUID();
  const customerId = over.customerId ?? 'C0stepfixture01';
  const correlationId = randomUUID();
  const items = over.items ?? [echoItem(1), echoItem(2), echoItem(3)];
  const batchSize = over.batchSize ?? 2;
  const roundSize = over.roundSize ?? 2;
  const spy = {
    sent: [],
    applied: [],
    roundCalls: 0,
    afterRound: over.afterRound,
  };
  const definition = {
    ...(over.definition ?? createEchoJobType(spy, over.singles)),
    ...over.add,
  };
  const types = over.types ?? new Map([[ECHO_TYPE, definition]]);
  const row = {
    jobId,
    customerId,
    type: 'type' in over ? over.type : ECHO_TYPE,
    batchSize,
    ...over.row,
  };
  const database = fakeDatabase([row, ...(over.rows ?? [])]);
  const store = await createJobFileStore({ location });
  const frame = new JobStepFrame({
    database,
    store,
    types,
    now: over.now,
  });
  if (over.writeConfig !== false) {
    const baseConfig = echoJobConfig({
      jobId,
      customerId,
      batchSize,
      roundSize,
      items,
      correlationId,
    });
    await store.writeJson(
      `${jobId}/jobConfig.json`,
      over.config ??
        (over.options === undefined
          ? baseConfig
          : { ...baseConfig, options: over.options }),
      1_000_000,
    );
  }
  return {
    jobId,
    customerId,
    correlationId,
    items,
    ids: items.map((item) => Object.keys(item)[0]),
    spy,
    definition,
    types,
    database,
    store,
    frame,
    base: { customerId, jobId, correlationId },
  };
}

/** The begin, split, and batch calls of one run. */
async function beginRun(run, kestraExecutionId = `kestra-${randomUUID()}`) {
  return await run.frame.run(
    {
      step: 'begin',
      ...run.base,
      kestraExecutionId,
    },
    signal(),
  );
}

async function splitRun(run, executionId) {
  return await run.frame.run(
    { step: 'split', ...run.base, executionId },
    signal(),
  );
}

async function batchCall(run, executionId, step, batch, attempt) {
  return await run.frame.run(
    {
      step,
      ...run.base,
      executionId,
      batch,
      attempt,
    },
    signal(),
  );
}

async function finalizeRun(run, executionId, failed = false) {
  return await run.frame.run(
    {
      step: 'finalize',
      ...run.base,
      executionId,
      ...(failed ? { failed: true } : {}),
    },
    signal(),
  );
}

/** The answer of one refused frame call. */
async function refusal(promise) {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof JobStepError, `expected a frame refusal`);
    return { statusCode: error.statusCode, code: error.code };
  }
  assert.fail('the frame call did not refuse');
}

/** Every state function the frame called after the begin that created the execution. */
const stateNames = (database) =>
  database.calls.map((call) => call.name).filter((name) => name !== 'jobs');

test('begin answers the execution and a repeat answers the same row', async () => {
  const run = await scenario();
  const first = await beginRun(run, 'kestra-begin-1');
  assert.deepEqual(Object.keys(first).sort(), [
    'before',
    'executionId',
    'head',
    'number',
  ]);
  assert.equal(first.number, 1);
  assert.deepEqual(first.before, []);
  const second = await beginRun(run, 'kestra-begin-1');
  assert.deepEqual(second, first);
  assert.equal(run.database.countOf('begin_job_execution'), 2);
  assert.equal(run.database.executions.size, 1);
});

test('R4: the frame loads a jobConfig above 64 MiB under the shared contract cap', async () => {
  // A supported device confirmation can exceed the old 64 MiB cap. The frame reads the same shared
  // bound as the API writer, so the file loads and the split runs (review round 1 R4).
  const run = await scenario({
    writeConfig: false,
    items: [echoItem(1)],
    batchSize: 1,
  });
  const padding = 'x'.repeat(65 * 1024 * 1024);
  await run.store.writeJson(
    `${run.jobId}/jobConfig.json`,
    {
      type: ECHO_TYPE,
      createdBy: 'echo-fixture',
      createdOn: new Date().toISOString(),
      // The padding rides in the options, so the batch files stay small while the jobConfig does not.
      options: { roundSize: 1, padding },
      data: { [ECHO_DATA_KEY]: [echoItem(1)] },
      jobId: run.jobId,
      customerId: run.customerId,
      batchSize: 1,
      correlationId: run.correlationId,
    },
    300 * 1024 * 1024,
  );
  const began = await beginRun(run);
  assert.deepEqual(await splitRun(run, began.executionId), {
    batches: [0],
    steps: ['updateApiData', 'updateEntityCache'],
    tail: [],
    after: [],
  });
});

test('R4b: a schema-valid batch above 64 MiB splits and loads under the shared bound', async () => {
  // Review round 2 R4b. Three 4,096-character field baselines per device and 1,000 devices expand
  // past 64 MiB once JSON escapes the control characters. The whole-job input bound admits the
  // jobConfig, so the batch file of that job must also be written and read under the shared bound.
  const baseline = '\u0001'.repeat(4096);
  const items = [];
  for (let index = 0; index < 1000; index += 1) {
    const id = `dev-${String(index).padStart(4, '0')}`;
    items.push({
      [id]: {
        annotatedLocation: baseline,
        annotatedUser: baseline,
        notes: baseline,
      },
    });
  }
  const run = await scenario({ writeConfig: false, items, batchSize: 1000 });
  await run.store.writeJson(
    `${run.jobId}/jobConfig.json`,
    echoJobConfig({
      jobId: run.jobId,
      customerId: run.customerId,
      batchSize: 1000,
      roundSize: 1000,
      items,
      correlationId: run.correlationId,
    }),
    300 * 1024 * 1024,
  );
  const began = await beginRun(run);
  assert.deepEqual(await splitRun(run, began.executionId), {
    batches: [0],
    steps: ['updateApiData', 'updateEntityCache'],
    tail: [],
    after: [],
  });
  // The batch file itself is above the old frame cap.
  const batchBytes = (
    await stat(
      join(
        location,
        'jobs',
        batchPath(run.jobId, began.executionId, 'updateApiData', 0),
      ),
    )
  ).size;
  assert.ok(
    batchBytes > 64 * 1024 * 1024,
    `the batch file holds ${batchBytes} bytes`,
  );
  // The batch call reads that file and settles every item.
  assert.deepEqual(
    await batchCall(run, began.executionId, 'updateApiData', 0, 0),
    {
      outcome: 'succeeded',
      successCount: 1000,
      failureCount: 0,
    },
  );
});

test('begin refuses an unregistered type without creating an execution', async () => {
  const run = await scenario({ types: new Map() });
  const refused = await refusal(beginRun(run, 'kestra-unregistered'));
  assert.deepEqual(refused, { statusCode: 409, code: 'job-type-unavailable' });
  assert.equal(run.database.executions.size, 0);
  assert.equal(run.database.countOf('begin_job_execution'), 0);
});

test('begin refuses a job of another customer, a mismatched config, and a missing config', async () => {
  const missing = await scenario();
  missing.database.jobs.clear();
  assert.deepEqual(await refusal(beginRun(missing, 'kestra-missing')), {
    statusCode: 404,
    code: 'job-not-found',
  });

  const mismatch = await scenario({
    config: {
      type: ECHO_TYPE,
      jobId: randomUUID(),
      customerId: 'C0stepfixture01',
      batchSize: 2,
      options: {},
      data: { [ECHO_DATA_KEY]: [] },
    },
  });
  assert.deepEqual(await refusal(beginRun(mismatch, 'kestra-mismatch')), {
    statusCode: 409,
    code: 'job-config-mismatch',
  });

  const absent = await scenario({ writeConfig: false });
  assert.deepEqual(await refusal(beginRun(absent, 'kestra-absent')), {
    statusCode: 409,
    code: 'step-input-missing',
  });
});

test('split writes one batch file per slice and starts every step with the item counts', async () => {
  const run = await scenario({
    items: [echoItem(1), echoItem(2), echoItem(3)],
    batchSize: 2,
  });
  const { executionId } = await beginRun(run);
  assert.deepEqual(await splitRun(run, executionId), {
    batches: [0, 1],
    steps: ['updateApiData', 'updateEntityCache'],
    tail: [],
    after: [],
  });
  for (const [batch, items] of [
    [0, run.items.slice(0, 2)],
    [1, run.items.slice(2)],
  ]) {
    const file = await run.store.readJson(
      batchPath(run.jobId, executionId, 'updateApiData', batch),
      1_000_000,
    );
    assert.deepEqual(file, { batch, [ECHO_DATA_KEY]: items });
  }
  assert.equal(run.database.countOf('start_job_execution_step'), 2);
  const steps = run.database.stateOf(executionId).steps;
  assert.deepEqual(
    steps.map((step) => [step.name, step.status, step.batchCount]),
    [
      ['updateApiData', 'running', 2],
      ['updateEntityCache', 'running', 2],
    ],
  );
  const counts = run.database.stateOf(executionId).batches;
  assert.deepEqual(
    [...counts.values()].map((entry) => entry.itemCount),
    [2, 1, 2, 1],
  );
});

test('split of an empty job answers no batch and starts the steps with no batch item', async () => {
  const run = await scenario({ items: [] });
  const { executionId } = await beginRun(run);
  assert.deepEqual(await splitRun(run, executionId), {
    batches: [],
    steps: ['updateApiData', 'updateEntityCache'],
    tail: [],
    after: [],
  });
  const steps = run.database.stateOf(executionId).steps;
  assert.deepEqual(
    steps.map((step) => [step.status, step.batchCount, step.batchesDone]),
    [
      ['running', 0, 0],
      ['running', 0, 0],
    ],
  );
  assert.deepEqual(await finalizeRun(run, executionId), {
    status: 'completed',
    successCount: 0,
    failureCount: 0,
  });
});

test('G7: split refuses a batch file with other content and starts no step', async () => {
  const run = await scenario();
  const { executionId } = await beginRun(run);
  const path = batchPath(run.jobId, executionId, 'updateApiData', 0);
  await run.store.writeJson(
    path,
    { batch: 0, [ECHO_DATA_KEY]: [echoItem(9)] },
    1_000_000,
  );
  const before = await readFile(join(location, 'jobs', path), 'utf8');
  assert.deepEqual(await refusal(splitRun(run, executionId)), {
    statusCode: 409,
    code: 'job-file-conflict',
  });
  assert.equal(
    await readFile(join(location, 'jobs', path), 'utf8'),
    before,
    'the first bytes stay',
  );
  assert.equal(run.database.countOf('start_job_execution_step'), 0);
});

test('G12: a step of a job that does not own the execution answers 404', async () => {
  const owner = await scenario();
  const other = await scenario();
  const { executionId } = await beginRun(owner);
  // The other job exists for the same customer, but it owns no execution.
  owner.database.jobs.set(other.jobId, {
    jobId: other.jobId,
    customerId: other.customerId,
    type: ECHO_TYPE,
    batchSize: 2,
  });
  const wrongJob = {
    ...owner.base,
    jobId: other.jobId,
  };
  for (const request of [
    { step: 'split', ...wrongJob, executionId },
    { step: 'updateApiData', ...wrongJob, executionId, batch: 0, attempt: 0 },
    { step: 'finalize', ...wrongJob, executionId },
  ]) {
    assert.deepEqual(
      await refusal(owner.frame.run(request, signal())),
      { statusCode: 404, code: 'job-not-found' },
      request.step,
    );
  }
  assert.equal(owner.database.countOf('claim_job_execution_batch'), 0);
  assert.equal(owner.database.countOf('finalize_job_execution'), 0);
  assert.deepEqual(other.spy.sent, []);
});

test('the data step sends the rounds, writes the files, and finishes the batch', async () => {
  const run = await scenario({
    items: [echoItem(1), echoItem(2), echoItem(3)],
    batchSize: 3,
    roundSize: 2,
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  const answer = await batchCall(run, executionId, 'updateApiData', 0, 0);
  assert.deepEqual(answer, {
    outcome: 'succeeded',
    successCount: 3,
    failureCount: 0,
  });
  assert.deepEqual(run.spy.sent, run.ids);
  for (const round of [1, 2]) {
    const file = await run.store.readJson(
      batchResultsRoundPath(run.jobId, executionId, 'updateApiData', 0, round),
      1_000_000,
    );
    assert.equal(
      file.success.length + file.failure.length,
      round === 1 ? 2 : 1,
    );
  }
  const file = await run.store.readJson(
    batchResultsPath(run.jobId, executionId, 'updateApiData', 0),
    1_000_000,
  );
  assert.deepEqual(
    file.success.map((entry) => Object.keys(entry)[0]),
    run.ids,
  );
  assert.deepEqual(file.failure, []);
});

test('S1: an item-level failure answers 200 with its counts and its code', async () => {
  const run = await scenario({
    items: [
      echoItem(1),
      echoItem(2, { fail: 'quota' }),
      echoItem(3, { fail: 'device-not-found' }),
    ],
    batchSize: 3,
    roundSize: 3,
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  assert.deepEqual(await batchCall(run, executionId, 'updateApiData', 0, 0), {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 2,
  });
  const file = await run.store.readJson(
    batchResultsPath(run.jobId, executionId, 'updateApiData', 0),
    1_000_000,
  );
  assert.deepEqual(file.failure, [
    { [run.ids[1]]: { error: 'quota' } },
    { [run.ids[2]]: { error: 'device-not-found' } },
  ]);
  const batch = run.database.batchOf(executionId, 'updateApiData', 0);
  assert.equal(batch.status, 'succeeded');
  assert.equal(batch.failureCount, 2);
});

test('G2: a retried finished batch answers the recorded counts and sends nothing', async () => {
  const run = await scenario({ batchSize: 2 });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  const first = await batchCall(run, executionId, 'updateApiData', 0, 0);
  const sent = [...run.spy.sent];
  const writes = run.database.writes;
  assert.deepEqual(await batchCall(run, executionId, 'updateApiData', 0, 0), {
    outcome: 'done',
    successCount: first.successCount,
    failureCount: first.failureCount,
  });
  assert.deepEqual(run.spy.sent, sent);
  assert.equal(run.database.writes, writes);
});

test('G2: a completed batch replay keeps its recorded answer when the batch input fails', async () => {
  // Review round 2 F2: the recorded claim answers before the old input file matters.
  for (const fault of ['eio', 'directory', 'absent']) {
    const run = await scenario({ batchSize: 2 });
    const { executionId } = await beginRun(run);
    await splitRun(run, executionId);
    assert.deepEqual(await batchCall(run, executionId, 'updateApiData', 0, 0), {
      outcome: 'succeeded',
      successCount: 2,
      failureCount: 0,
    });
    const sent = [...run.spy.sent];
    const input = batchPath(run.jobId, executionId, 'updateApiData', 0);
    if (fault === 'eio') {
      const exists = run.store.exists.bind(run.store);
      run.store.exists = async (path) => {
        if (path === input)
          throw Object.assign(new Error('synthetic read fault'), {
            code: 'EIO',
          });
        return await exists(path);
      };
    } else {
      await rm(join(location, 'jobs', input));
      if (fault === 'directory') await mkdir(join(location, 'jobs', input));
    }
    assert.deepEqual(
      await batchCall(run, executionId, 'updateApiData', 0, 0),
      { outcome: 'done', successCount: 2, failureCount: 0 },
      fault,
    );
    assert.deepEqual(run.spy.sent, sent, fault);
  }
});

test('G2: an active batch call still validates its batch input', async () => {
  // Review round 2 F2: a call that needs its input refuses a faulty input file.
  for (const fault of ['eio', 'directory']) {
    const run = await scenario({ batchSize: 2 });
    const { executionId } = await beginRun(run);
    await splitRun(run, executionId);
    const input = batchPath(run.jobId, executionId, 'updateApiData', 0);
    if (fault === 'eio') {
      const exists = run.store.exists.bind(run.store);
      run.store.exists = async (path) => {
        if (path === input)
          throw Object.assign(new Error('synthetic read fault'), {
            code: 'EIO',
          });
        return await exists(path);
      };
    } else {
      await rm(join(location, 'jobs', input));
      await mkdir(join(location, 'jobs', input));
    }
    assert.deepEqual(
      await refusal(batchCall(run, executionId, 'updateApiData', 0, 0)),
      { statusCode: 503, code: 'job-step-unavailable' },
      fault,
    );
    assert.deepEqual(run.spy.sent, [], fault);
  }
});

test('G2: an active batch call refuses when only the first input lookup faults', async () => {
  // Review round 3 F2 follow-up: three items in two batches of two and one. An active
  // updateApiData call of batch 0 without a result loses its first store.exists on the batch input
  // to EIO; every later call reads the real store. The base check refuses 503 with no send and no
  // result file, and the same attempt recovers once the store answers again.
  const run = await scenario({ batchSize: 2 });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  const input = batchPath(run.jobId, executionId, 'updateApiData', 0);
  const exists = run.store.exists.bind(run.store);
  let faults = 0;
  run.store.exists = async (path) => {
    if (path === input) {
      faults += 1;
      if (faults === 1)
        throw Object.assign(new Error('synthetic read fault'), { code: 'EIO' });
    }
    return await exists(path);
  };
  assert.deepEqual(
    await refusal(batchCall(run, executionId, 'updateApiData', 0, 0)),
    { statusCode: 503, code: 'job-step-unavailable' },
  );
  assert.equal(faults, 1, 'the active call looked up its batch input once');
  assert.deepEqual(run.spy.sent, []);
  const finalPath = batchResultsPath(
    run.jobId,
    executionId,
    'updateApiData',
    0,
  );
  const roundPath = batchResultsRoundPath(
    run.jobId,
    executionId,
    'updateApiData',
    0,
    1,
  );
  assert.equal(await run.store.exists(finalPath), false);
  assert.equal(await run.store.exists(roundPath), false);
  assert.equal(
    run.database.batchOf(executionId, 'updateApiData', 0).status,
    'running',
    'the failed owner keeps the running row',
  );
  assert.deepEqual(await batchCall(run, executionId, 'updateApiData', 0, 0), {
    outcome: 'succeeded',
    successCount: 2,
    failureCount: 0,
  });
  assert.deepEqual(run.spy.sent, [run.ids[0], run.ids[1]]);
  assert.equal(await run.store.exists(finalPath), true);
  assert.equal(faults, 2, 'the recovered call looked up its batch input once');
});

test('G3: a batch with a final file finishes from it under a higher attempt', async () => {
  const run = await scenario({ batchSize: 2 });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await run.database.query(
    'SELECT cc.claim_job_execution_batch($1,$2,$3,$4,$5) AS result',
    [run.customerId, executionId, 'updateApiData', 0, 0],
  );
  await run.store.writeJson(
    batchResultsPath(run.jobId, executionId, 'updateApiData', 0),
    {
      success: [{ [run.ids[0]]: { value: 'value-1' } }],
      failure: [{ [run.ids[1]]: { error: 'quota' } }],
    },
    1_000_000,
  );
  const writes = run.database.writes;
  assert.deepEqual(await batchCall(run, executionId, 'updateApiData', 0, 1), {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 1,
  });
  assert.deepEqual(run.spy.sent, []);
  assert.ok(run.database.writes > writes, 'the higher attempt wrote the claim');
});

test('G4: with round 1 on disk, a retry sends the later rounds only', async () => {
  const run = await scenario({
    items: [echoItem(1), echoItem(2), echoItem(3)],
    batchSize: 3,
    roundSize: 1,
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await run.database.query(
    'SELECT cc.claim_job_execution_batch($1,$2,$3,$4,$5) AS result',
    [run.customerId, executionId, 'updateApiData', 0, 0],
  );
  await run.store.writeJson(
    batchResultsRoundPath(run.jobId, executionId, 'updateApiData', 0, 1),
    { success: [{ [run.ids[0]]: { value: 'value-1' } }], failure: [] },
    1_000_000,
  );
  assert.deepEqual(await batchCall(run, executionId, 'updateApiData', 0, 1), {
    outcome: 'succeeded',
    successCount: 3,
    failureCount: 0,
  });
  assert.deepEqual(run.spy.sent, [run.ids[1], run.ids[2]]);
  for (const round of [1, 2, 3])
    assert.equal(
      await run.store.exists(
        batchResultsRoundPath(
          run.jobId,
          executionId,
          'updateApiData',
          0,
          round,
        ),
      ),
      true,
      `round ${round} stays`,
    );
});

test('G5: a cancel before the claim sends nothing and cancels every item', async () => {
  const run = await scenario({ batchSize: 3, roundSize: 1 });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  run.database.cancel(executionId);
  assert.deepEqual(await batchCall(run, executionId, 'updateApiData', 0, 0), {
    outcome: 'cancelled',
    successCount: 0,
    failureCount: 3,
  });
  assert.deepEqual(run.spy.sent, []);
  assert.equal(
    run.database.countOf('claim_job_execution_batch'),
    2,
    'the claim and the finish fence only: no round probe sends a cancelled item',
  );
  const file = await run.store.readJson(
    batchResultsPath(run.jobId, executionId, 'updateApiData', 0),
    1_000_000,
  );
  assert.deepEqual(
    file.failure,
    run.ids.map((id) => ({ [id]: { error: 'cancelled' } })),
  );
});

test('G5: a cancel between rounds leaves the later rounds unsent', async () => {
  const run = await scenario({
    batchSize: 3,
    roundSize: 1,
    afterRound(round) {
      if (round === 1) run.database.cancel(executionId);
    },
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  assert.deepEqual(await batchCall(run, executionId, 'updateApiData', 0, 0), {
    outcome: 'cancelled',
    successCount: 1,
    failureCount: 2,
  });
  assert.deepEqual(run.spy.sent, [run.ids[0]]);
  assert.equal(
    await run.store.exists(
      batchResultsRoundPath(run.jobId, executionId, 'updateApiData', 0, 2),
    ),
    false,
    'no later round file',
  );
});

test('R2: a cancelled recovery keeps a recorded round success and cancels the unsent item', async () => {
  const run = await scenario({
    items: [echoItem(1), echoItem(2)],
    batchSize: 2,
    roundSize: 1,
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  // Attempt 0 claimed the batch and persisted round 1, then died before its final file.
  await run.database.query(
    'SELECT cc.claim_job_execution_batch($1,$2,$3,$4,$5) AS result',
    [run.customerId, executionId, 'updateApiData', 0, 0],
  );
  await run.store.writeJson(
    batchResultsRoundPath(run.jobId, executionId, 'updateApiData', 0, 1),
    { success: [{ [run.ids[0]]: { value: 'value-1' } }], failure: [] },
    1_000_000,
  );
  run.database.cancel(executionId);
  assert.deepEqual(await batchCall(run, executionId, 'updateApiData', 0, 1), {
    outcome: 'cancelled',
    successCount: 1,
    failureCount: 1,
  });
  assert.deepEqual(run.spy.sent, [], 'no unsent item reaches the handler');
  const path = batchResultsPath(run.jobId, executionId, 'updateApiData', 0);
  const file = await run.store.readJson(path, 1_000_000);
  assert.deepEqual(file.success, [{ [run.ids[0]]: { value: 'value-1' } }]);
  assert.deepEqual(file.failure, [{ [run.ids[1]]: { error: 'cancelled' } }]);
  // The confirmed success reaches the cache step, not the cancelled path (decision E).
  assert.deepEqual(
    await batchCall(run, executionId, 'updateEntityCache', 0, 0),
    { outcome: 'succeeded', successCount: 1, failureCount: 1 },
  );
  assert.deepEqual(run.spy.applied, [run.ids[0]]);
  const cache = await run.store.readJson(
    batchResultsPath(run.jobId, executionId, 'updateEntityCache', 0),
    1_000_000,
  );
  assert.deepEqual(cache.success, [{ [run.ids[0]]: { cached: true } }]);
  assert.deepEqual(cache.failure, [{ [run.ids[1]]: { error: 'cancelled' } }]);
});

test('G6: a stale attempt answers 200 stale with no send and no file', async () => {
  const run = await scenario({ batchSize: 2 });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await run.database.query(
    'SELECT cc.claim_job_execution_batch($1,$2,$3,$4,$5) AS result',
    [run.customerId, executionId, 'updateApiData', 0, 2],
  );
  assert.deepEqual(await batchCall(run, executionId, 'updateApiData', 0, 1), {
    outcome: 'stale',
    successCount: 0,
    failureCount: 0,
  });
  assert.deepEqual(run.spy.sent, []);
  assert.equal(
    await run.store.exists(
      batchResultsPath(run.jobId, executionId, 'updateApiData', 0),
    ),
    false,
  );
});

test('S4: a live attempt answers 409 step-busy with no send and no file', async () => {
  const run = await scenario({ batchSize: 2 });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await run.database.query(
    'SELECT cc.claim_job_execution_batch($1,$2,$3,$4,$5) AS result',
    [run.customerId, executionId, 'updateApiData', 0, 1],
  );
  assert.deepEqual(
    await refusal(batchCall(run, executionId, 'updateApiData', 0, 1)),
    { statusCode: 409, code: 'step-busy' },
  );
  assert.deepEqual(run.spy.sent, []);
  assert.equal(
    await run.store.exists(
      batchResultsPath(run.jobId, executionId, 'updateApiData', 0),
    ),
    false,
  );
  assert.equal(
    run.database.countOf('release_job_execution_batch'),
    0,
    'a duplicate of a live owner releases nothing',
  );
});

test('R1: a post-claim failure releases the claim and the same attempt recovers in both paths', async () => {
  // The data step: the handler fails once after its claim. The pinned Kestra runtime repeats the
  // call with the same attempt, so the frame must give the claim back for that attempt (R1).
  const external = await scenario({ batchSize: 2 });
  const externalRun = await beginRun(external);
  await splitRun(external, externalRun.executionId);
  const sendRound = external.definition.handlers.updateApiData.sendRound;
  let sends = 0;
  external.definition.handlers.updateApiData.sendRound = async (...args) => {
    sends += 1;
    if (sends === 1) throw new Error('synthetic post-claim fault');
    return await sendRound(...args);
  };
  assert.deepEqual(
    await refusal(
      batchCall(external, externalRun.executionId, 'updateApiData', 0, 0),
    ),
    { statusCode: 503, code: 'job-step-unavailable' },
  );
  assert.equal(
    external.database.batchOf(externalRun.executionId, 'updateApiData', 0)
      .status,
    'running',
    'the failed owner keeps the running row',
  );
  assert.equal(
    external.database.batchOf(externalRun.executionId, 'updateApiData', 0)
      .attempt,
    0,
    'the attempt fence keeps the attempt value',
  );
  assert.equal(
    external.database.batchOf(externalRun.executionId, 'updateApiData', 0)
      .releasedAttempt,
    0,
    'the failed owner released its claim',
  );
  assert.equal(external.database.countOf('release_job_execution_batch'), 1);
  assert.deepEqual(
    await batchCall(external, externalRun.executionId, 'updateApiData', 0, 0),
    { outcome: 'succeeded', successCount: 2, failureCount: 0 },
  );
  assert.equal(sends, 2, 'the repeated attempt ran the handler again');
  assert.equal(
    external.database.batchOf(externalRun.executionId, 'updateApiData', 0)
      .status,
    'succeeded',
  );

  // The cache step: the same failure after the data step succeeded.
  const cache = await scenario({ batchSize: 2 });
  const cacheRun = await beginRun(cache);
  await splitRun(cache, cacheRun.executionId);
  await batchCall(cache, cacheRun.executionId, 'updateApiData', 0, 0);
  const apply = cache.definition.handlers.updateEntityCache.apply;
  let applies = 0;
  cache.definition.handlers.updateEntityCache.apply = async (...args) => {
    applies += 1;
    if (applies === 1) throw new Error('synthetic post-claim fault');
    return await apply(...args);
  };
  assert.deepEqual(
    await refusal(
      batchCall(cache, cacheRun.executionId, 'updateEntityCache', 0, 0),
    ),
    { statusCode: 503, code: 'job-step-unavailable' },
  );
  assert.equal(
    cache.database.batchOf(cacheRun.executionId, 'updateEntityCache', 0)
      .releasedAttempt,
    0,
    'the cache failure released its claim',
  );
  assert.deepEqual(
    await batchCall(cache, cacheRun.executionId, 'updateEntityCache', 0, 0),
    { outcome: 'succeeded', successCount: 2, failureCount: 0 },
  );
  assert.equal(applies, 2, 'the repeated attempt applied the successes again');
});

test('S2: a batch call after the end answers the recorded result', async () => {
  const run = await scenario({ batchSize: 2 });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  for (const batch of [0, 1]) {
    await batchCall(run, executionId, 'updateApiData', batch, 0);
    await batchCall(run, executionId, 'updateEntityCache', batch, 0);
  }
  assert.deepEqual(await finalizeRun(run, executionId), {
    status: 'completed',
    successCount: 3,
    failureCount: 0,
  });
  const sent = [...run.spy.sent];
  const claims = run.database.countOf('claim_job_execution_batch');
  const file = await readFile(
    join(
      location,
      'jobs',
      batchResultsPath(run.jobId, executionId, 'updateApiData', 0),
    ),
    'utf8',
  );
  assert.deepEqual(await batchCall(run, executionId, 'updateApiData', 0, 0), {
    outcome: 'succeeded',
    successCount: 2,
    failureCount: 0,
  });
  assert.deepEqual(run.spy.sent, sent);
  assert.equal(
    await readFile(
      join(
        location,
        'jobs',
        batchResultsPath(run.jobId, executionId, 'updateApiData', 0),
      ),
      'utf8',
    ),
    file,
    'the recorded file stays',
  );
  assert.equal(
    run.database.countOf('claim_job_execution_batch'),
    claims,
    'no claim after the end',
  );
});

test('S2: a batch call after the end with no recorded result answers execution-ended', async () => {
  const run = await scenario({ batchSize: 2 });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await finalizeRun(run, executionId, true);
  assert.deepEqual(
    await refusal(batchCall(run, executionId, 'updateApiData', 0, 0)),
    { statusCode: 409, code: 'execution-ended' },
  );
  assert.deepEqual(run.spy.sent, []);
  assert.equal(
    await run.store.exists(
      batchResultsPath(run.jobId, executionId, 'updateApiData', 0),
    ),
    false,
  );
});

test('G8: finalize writes results.json once in the design shape and answers it again', async () => {
  const run = await scenario({ batchSize: 2 });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  for (const batch of [0, 1]) {
    await batchCall(run, executionId, 'updateApiData', batch, 0);
    await batchCall(run, executionId, 'updateEntityCache', batch, 0);
  }
  assert.deepEqual(await finalizeRun(run, executionId), {
    status: 'completed',
    successCount: 3,
    failureCount: 0,
  });
  const path = join(location, 'jobs', resultsPath(run.jobId, executionId));
  const bytes = await readFile(path, 'utf8');
  const file = JSON.parse(bytes);
  assert.deepEqual(Object.keys(file), [
    'jobId',
    'executionId',
    'status',
    'startedAt',
    'finishedAt',
    'success',
    'failure',
  ]);
  assert.equal(bytes.endsWith('}\n'), true, 'one trailing newline');
  assert.equal(file.jobId, run.jobId);
  assert.equal(file.executionId, executionId);
  assert.equal(file.status, 'completed');
  assert.match(file.startedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.match(file.finishedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(
    file.success.map((entry) => Object.keys(entry)[0]),
    run.ids,
  );
  assert.deepEqual(file.failure, []);
  const writes = run.database.writes;
  assert.deepEqual(await finalizeRun(run, executionId, true), {
    status: 'completed',
    successCount: 3,
    failureCount: 0,
  });
  assert.equal(await readFile(path, 'utf8'), bytes, 'the file stays');
  assert.equal(run.database.writes, writes, 'a repeat writes nothing');
});

test('S9a: finalize writes the projected success items of the type', async () => {
  const run = await scenario({
    add: {
      resultItem: (item) => ({ [Object.keys(item)[0]]: {} }),
    },
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  for (const batch of [0, 1]) {
    await batchCall(run, executionId, 'updateApiData', batch, 0);
    await batchCall(run, executionId, 'updateEntityCache', batch, 0);
  }
  await finalizeRun(run, executionId);
  const file = JSON.parse(
    await readFile(
      join(location, 'jobs', resultsPath(run.jobId, executionId)),
      'utf8',
    ),
  );
  // The result item of a type reaches results.json through the projection, so the export
  // results hold the device ID only (slice 9a scope item 1, guard G13).
  assert.deepEqual(
    file.success,
    run.ids.map((id) => ({ [id]: {} })),
  );
});

/** What an export keeps of an item: its ID alone. */
const idAlone = (item) => ({ [Object.keys(item)[0]]: {} });

/** Run each batched step of an echo job, and give the execution ID. */
async function runEchoSteps(run) {
  const { executionId } = await beginRun(run);
  const { batches } = await splitRun(run, executionId);
  for (const step of ['updateApiData', 'updateEntityCache'])
    for (const batch of batches)
      await batchCall(run, executionId, step, batch, 0);
  return executionId;
}

test('finalize-memory: a repeated finalize gives the same answer', async () => {
  const items = [1, 2, 3, 4, 5].map((number) =>
    echoItem(number, number === 4 ? { fail: 'quota' } : {}),
  );
  const cases = [{}, { keepItem: idAlone }].flatMap((add) =>
    ['nothing', 'the summary', 'the file'].flatMap((lost) =>
      [false, true].map((failed) => ({ add, lost, failed })),
    ),
  );
  for (const { add, lost, failed } of cases) {
    const name = `${Object.keys(add)} loses ${lost}, failed ${failed}`;
    const events = [];
    let calls = 0;
    const run = await scenario({
      items,
      // Each file has a time of its own, so a second write changes the bytes.
      now: () => new Date(Date.now() + (calls += 1) * 60_000),
      add: {
        ...add,
        finished: async (event) => void events.push(event),
      },
    });
    const executionId = await runEchoSteps(run);
    const path = resultsPath(run.jobId, executionId);
    const bytes = () => readFile(join(location, 'jobs', path), 'utf8');
    const { query } = run.database;
    const { writeJson } = run.store;
    const unavailable = { statusCode: 503, code: 'job-step-unavailable' };
    let written;
    if (lost === 'the summary') {
      run.database.query = async function (text, values) {
        if (text.includes('cc.finalize_job_execution('))
          throw new Error('database-unavailable');
        return await query.call(this, text, values);
      };
      assert.deepEqual(
        await refusal(finalizeRun(run, executionId)),
        unavailable,
      );
      run.database.query = query;
      written = await bytes();
    }
    if (lost === 'the file') {
      run.store.writeJson = async () => {
        throw Object.assign(new Error('full'), { code: 'ENOSPC' });
      };
      assert.deepEqual(
        await refusal(finalizeRun(run, executionId)),
        unavailable,
      );
      // The steps have ended, so two calls reach the write. Each one waits there for the other.
      let arrived = 0;
      let open;
      const both = new Promise((resolve) => (open = resolve));
      run.store.writeJson = async (...call) => {
        if ((arrived += 1) === 2) open();
        await both;
        return await writeJson(...call);
      };
    }
    const answers = await Promise.all(
      Array.from({ length: lost === 'the file' ? 2 : 1 }, () =>
        finalizeRun(run, executionId, failed),
      ),
    );
    run.store.writeJson = writeJson;
    written ??= await bytes();
    for (const repeated of [false, true, false])
      answers.push(await finalizeRun(run, executionId, repeated));
    const status =
      failed && lost !== 'the summary' ? 'failed' : 'completed-with-errors';
    for (const answer of answers)
      assert.deepEqual(
        answer,
        { status, successCount: 4, failureCount: 1 },
        name,
      );
    assert.equal(await bytes(), written, name);
    // One finish event leaves, and it counts the batches of the job.
    assert.equal(events.length, 1, name);
    const { success, failure } = JSON.parse(written);
    const [event] = events;
    assert.deepEqual([event.completedBatches, event.failedBatches], [3, 1]);
    assert.deepEqual([event.success, event.failure], [success, failure], name);
    assert.deepEqual(
      success,
      [1, 2, 3, 5].map((number) =>
        add.keepItem ? idAlone(echoItem(number)) : echoItem(number),
      ),
      name,
    );
  }
});

test('finalize-memory: keepItem changes no failure entry', async () => {
  const [kept, skipped, waiting, unknown, expired] = [1, 2, 3, 4, 5].map(
    (number) => Object.keys(echoItem(number))[0],
  );
  const files = [
    {
      success: [{ [kept]: { value: 'large' } }],
      failure: [
        { [skipped]: { error: 'skipped', reason: 'permission-changed' } },
      ],
      issued: [{ [waiting]: { commandId: '7', value: 'waits' } }],
      meta: { value: 'large' },
    },
    {
      success: [],
      failure: [
        {
          [unknown]: {
            error: 'unknown',
            outcome: 'unknown',
            fallback: 'network-failure',
          },
        },
        { [expired]: { error: 'expired', commandId: '8', value: 'large' } },
      ],
    },
  ];
  const failure = files.flatMap((file) => file.failure);
  for (const failed of [false, true]) {
    let resultBatches;
    const run = await scenario({
      items: [1, 2, 3, 4].map((number) => echoItem(number)),
      add: {
        keepItem: idAlone,
        entityIndex: {},
        stepIndex: (context) => {
          resultBatches = context.resultBatches;
          return {};
        },
      },
    });
    const { executionId } = await beginRun(run);
    await splitRun(run, executionId);
    for (const [batch, file] of files.entries())
      await run.store.writeJson(
        batchResultsPath(run.jobId, executionId, 'updateApiData', batch),
        file,
        1_000_000,
      );
    for (const step of run.database.stateOf(executionId).steps)
      step.status = 'succeeded';
    await finalizeRun(run, executionId, failed);
    const results = await run.store.readJson(
      resultsPath(run.jobId, executionId),
      1_000_000,
    );
    assert.deepEqual(results.failure, failure);
    assert.deepEqual(results.success, [{ [kept]: {} }]);
    // The errors branch gives no batches to the type, and it knows no batch of an entry.
    if (!failed)
      assert.deepEqual(resultBatches, [
        { ...files[0], success: [{ [kept]: {} }] },
        files[1],
      ]);
    assert.deepEqual(
      indexRows(run.database).map(({ itemKey, batch }) => [itemKey, batch]),
      [
        [kept, failed ? null : 0],
        [skipped, failed ? null : 0],
        [unknown, failed ? null : 1],
        [expired, failed ? null : 1],
      ],
    );
  }
});

test('import-failure-memory: repeated finalize, lost write, and lost summary keep the failure bytes', async () => {
  const items = [1, 2, 3, 4].map((number) => echoItem(number));
  const keepFailure = (item) => {
    const [[id, value]] = Object.entries(item);
    return { [id]: { error: value.error, row: value.row } };
  };
  for (const lost of ['nothing', 'the summary', 'the file'])
    for (const failed of [false, true]) {
      const definition = createEchoJobType({
        sent: [],
        applied: [],
        roundCalls: 0,
      });
      const external = definition.handlers.updateApiData;
      definition.handlers.updateApiData = {
        ...external,
        async sendRound(group) {
          const success = [];
          const failure = [];
          for (const item of group) {
            const id = Object.keys(item)[0];
            if (id === 'echo-0004')
              failure.push({
                [id]: { error: 'quota', row: 4, big: 'x'.repeat(4_000) },
              });
            else success.push({ [id]: { value: item[id].value } });
          }
          return { success, failure };
        },
      };
      let events = 0;
      const run = await scenario({
        items,
        definition,
        add: { keepFailure, finished: async () => void (events += 1) },
      });
      const executionId = await runEchoSteps(run);
      const path = resultsPath(run.jobId, executionId);
      const bytes = () => readFile(join(location, 'jobs', path), 'utf8');
      const { query } = run.database;
      const { writeJson } = run.store;
      const unavailable = { statusCode: 503, code: 'job-step-unavailable' };
      let written;
      if (lost === 'the summary') {
        run.database.query = async function (text, values) {
          if (text.includes('cc.finalize_job_execution('))
            throw new Error('database-unavailable');
          return await query.call(this, text, values);
        };
        assert.deepEqual(
          await refusal(finalizeRun(run, executionId)),
          unavailable,
        );
        run.database.query = query;
        written = await bytes();
      }
      if (lost === 'the file') {
        run.store.writeJson = async () => {
          throw Object.assign(new Error('write'), { code: 'ENOSPC' });
        };
        assert.deepEqual(
          await refusal(finalizeRun(run, executionId)),
          unavailable,
        );
        let arrived = 0;
        let open;
        const both = new Promise((resolve) => (open = resolve));
        run.store.writeJson = async (folder, value, max) => {
          if ((arrived += 1) === 2) open();
          await both;
          return await writeJson(folder, value, max);
        };
      }
      const answers = await Promise.all(
        Array.from({ length: lost === 'the file' ? 2 : 1 }, () =>
          finalizeRun(run, executionId, failed),
        ),
      );
      run.store.writeJson = writeJson;
      written ??= await bytes();
      for (const repeated of [false, true, false])
        answers.push(await finalizeRun(run, executionId, repeated));
      const status =
        failed && lost !== 'the summary' ? 'failed' : 'completed-with-errors';
      for (const answer of answers)
        assert.deepEqual(
          answer,
          { status, successCount: 3, failureCount: 1 },
          `${lost} ${failed}`,
        );
      assert.equal(await bytes(), written, `${lost} ${failed}`);
      const results = JSON.parse(written);
      assert.deepEqual(
        results.failure,
        [
          {
            'echo-0004': { error: 'quota', row: 4 },
          },
        ],
        `${lost} ${failed}`,
      );
      assert.equal(written.includes('x'.repeat(16)), false);
      assert.equal(events, 1, `${lost} ${failed}`);
    }
});

test('finalize-memory: resultItem maps each kept item at the write', async () => {
  const wrap = (key) => (item) => {
    const [[id, value]] = Object.entries(item);
    return { [id]: { [key]: value } };
  };
  for (const failed of [false, true]) {
    let success;
    const run = await scenario({
      add: {
        keepItem: wrap('kept'),
        resultItem: wrap('written'),
        outputs: ({ stepResults }) => {
          success = stepResults.get('updateApiData').success;
          return {};
        },
      },
    });
    const executionId = await runEchoSteps(run);
    await finalizeRun(run, executionId, failed);
    const results = await run.store.readJson(
      resultsPath(run.jobId, executionId),
      1_000_000,
    );
    // The hooks before the write receive the kept items, and the file holds the mapped ones.
    assert.deepEqual(success, run.items.map(wrap('kept')));
    assert.deepEqual(results.success, success.map(wrap('written')));
  }
});

test('G9: four runs end completed, completed-with-errors, failed, and cancelled', async () => {
  const cases = [
    {
      name: 'completed',
      items: [echoItem(1), echoItem(2)],
      expected: { status: 'completed', successCount: 2, failureCount: 0 },
    },
    {
      name: 'completed-with-errors',
      items: [echoItem(1), echoItem(2, { fail: 'quota' })],
      expected: {
        status: 'completed-with-errors',
        successCount: 1,
        failureCount: 1,
      },
    },
    {
      name: 'failed',
      items: [echoItem(1, { fail: 'quota' }), echoItem(2, { fail: 'quota' })],
      expected: { status: 'failed', successCount: 0, failureCount: 2 },
    },
    {
      name: 'cancelled',
      items: [echoItem(1), echoItem(2)],
      cancel: true,
      expected: { status: 'cancelled', successCount: 0, failureCount: 2 },
    },
  ];
  for (const entry of cases) {
    const run = await scenario({
      items: entry.items,
      batchSize: 2,
      roundSize: 2,
    });
    const { executionId } = await beginRun(run);
    await splitRun(run, executionId);
    if (entry.cancel) run.database.cancel(executionId);
    await batchCall(run, executionId, 'updateApiData', 0, 0);
    await batchCall(run, executionId, 'updateEntityCache', 0, 0);
    assert.deepEqual(
      await finalizeRun(run, executionId),
      entry.expected,
      entry.name,
    );
    const file = await run.store.readJson(
      resultsPath(run.jobId, executionId),
      1_000_000,
    );
    assert.equal(file.status, entry.expected.status);
    assert.equal(file.success.length, entry.expected.successCount);
    assert.equal(file.failure.length, entry.expected.failureCount);
  }
});

test('A1: finalize calls the executionFailure hook, else finishedFailure', async () => {
  const cases = [
    {
      name: 'without hook',
      add: {},
      expected: 'request-failed',
    },
    {
      name: 'with hook',
      add: {
        executionFailure(status, failure) {
          assert.equal(status, 'failed');
          assert.equal(failure.length, 2);
          return 'name-in-use';
        },
      },
      expected: 'name-in-use',
    },
  ];
  for (const entry of cases) {
    const run = await scenario({
      items: [
        echoItem(1, { fail: 'quota' }),
        echoItem(2, { fail: 'not-found' }),
      ],
      batchSize: 2,
      roundSize: 2,
      add: entry.add,
    });
    const { executionId } = await beginRun(run);
    await splitRun(run, executionId);
    await batchCall(run, executionId, 'updateApiData', 0, 0);
    await batchCall(run, executionId, 'updateEntityCache', 0, 0);
    await finalizeRun(run, executionId);
    assert.equal(
      run.database.stateOf(executionId).failure,
      entry.expected,
      entry.name,
    );
  }
});

test('S3: finalize counts a batch with no final file as interrupted', async () => {
  const run = await scenario({
    items: [echoItem(1), echoItem(2)],
    batchSize: 1,
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  assert.deepEqual(await finalizeRun(run, executionId, true), {
    status: 'failed',
    successCount: 0,
    failureCount: 2,
  });
  const file = await run.store.readJson(
    resultsPath(run.jobId, executionId),
    1_000_000,
  );
  assert.deepEqual(file.failure, [
    { [run.ids[0]]: { error: 'interrupted' } },
    { [run.ids[1]]: { error: 'interrupted' } },
  ]);
  const execution = run.database.stateOf(executionId);
  assert.equal(execution.status, 'failed');
  assert.equal(execution.failure, 'interrupted');
});

test('G15: the cache applies the data successes once, and a cancel does not stop it', async () => {
  const run = await scenario({
    items: [echoItem(1), echoItem(2, { fail: 'quota' })],
    batchSize: 2,
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'updateApiData', 0, 0);
  run.database.cancel(executionId);
  assert.deepEqual(
    await batchCall(run, executionId, 'updateEntityCache', 0, 0),
    {
      outcome: 'succeeded',
      successCount: 1,
      failureCount: 1,
    },
  );
  assert.deepEqual(run.spy.applied, [run.ids[0]]);
  const file = await run.store.readJson(
    batchResultsPath(run.jobId, executionId, 'updateEntityCache', 0),
    1_000_000,
  );
  assert.deepEqual(file.success, [{ [run.ids[0]]: { cached: true } }]);
  assert.deepEqual(file.failure, [{ [run.ids[1]]: { error: 'quota' } }]);
  assert.deepEqual(
    await batchCall(run, executionId, 'updateEntityCache', 0, 0),
    {
      outcome: 'done',
      successCount: 1,
      failureCount: 1,
    },
  );
  assert.deepEqual(run.spy.applied, [run.ids[0]], 'no second apply');
});

test('G15: a cache batch whose file exists under a running attempt finishes from the file', async () => {
  const run = await scenario({ items: [echoItem(1)], batchSize: 1 });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'updateApiData', 0, 0);
  // The process died between the cache file write and the finish. A later attempt takes the
  // batch over and answers from the file without a second apply (guard G15).
  await run.database.query(
    'SELECT cc.claim_job_execution_batch($1,$2,$3,$4,$5) AS result',
    [run.customerId, executionId, 'updateEntityCache', 0, 0],
  );
  await run.store.writeJson(
    batchResultsPath(run.jobId, executionId, 'updateEntityCache', 0),
    { success: [{ [run.ids[0]]: { cached: true } }], failure: [] },
    1_000_000,
  );
  const applied = run.spy.applied.length;
  assert.deepEqual(
    await batchCall(run, executionId, 'updateEntityCache', 0, 1),
    { outcome: 'succeeded', successCount: 1, failureCount: 0 },
  );
  assert.equal(run.spy.applied.length, applied, 'the file answers the retry');
});

test('R3/R4: a superseded external attempt answers numeric stale and publishes no file', async () => {
  const run = await scenario({
    items: [echoItem(1), echoItem(2)],
    batchSize: 2,
    roundSize: 1,
    afterRound(round) {
      // Supersede attempt 0 only after its last round, so the finish fence sees the new attempt.
      if (round !== 2) return;
      return Promise.resolve(
        run.database.query(
          'SELECT cc.claim_job_execution_batch($1,$2,$3,$4,$5) AS result',
          [run.customerId, executionId, 'updateApiData', 0, 1],
        ),
      ).then(() => undefined);
    },
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  // The round file now publishes inside the batch claim fence, so a takeover after the last
  // round send cannot dispatch during that write. Run the injected attempt-1 claim after the
  // round-2 file exists; the finish fence still sees the higher attempt and answers stale.
  const afterRound = run.spy.afterRound;
  run.spy.afterRound = undefined;
  const writeRound = run.store.writeJson.bind(run.store);
  run.store.writeJson = async (path, value, limit) => {
    const written = await writeRound(path, value, limit);
    if (
      path ===
      batchResultsRoundPath(run.jobId, executionId, 'updateApiData', 0, 2)
    )
      await afterRound(2, []);
    return written;
  };
  assert.deepEqual(await batchCall(run, executionId, 'updateApiData', 0, 0), {
    outcome: 'stale',
    successCount: 0,
    failureCount: 0,
  });
  assert.equal(
    await run.store.exists(
      batchResultsPath(run.jobId, executionId, 'updateApiData', 0),
    ),
    false,
    'a superseded attempt publishes no canonical file',
  );
  assert.deepEqual(
    run.spy.sent,
    run.ids,
    'the rounds of the superseded attempt stay recorded',
  );
  // The round files of the superseded attempt stay for the higher attempt to resume.
  for (const round of [1, 2])
    assert.equal(
      await run.store.exists(
        batchResultsRoundPath(
          run.jobId,
          executionId,
          'updateApiData',
          0,
          round,
        ),
      ),
      true,
    );
  assert.equal(
    run.database.batchOf(executionId, 'updateApiData', 0).attempt,
    1,
    'the higher attempt owns the batch',
  );
});

test('R4: a finish that answers stale after the fence answers numeric zeros', async () => {
  const run = await scenario({
    items: [echoItem(1), echoItem(2)],
    batchSize: 2,
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'updateApiData', 0, 0);
  // A direct attempt change between the fence and the finish cannot pass the real publication
  // transaction; the fake database reproduces the SQL function's defensive stale answer.
  let raced = false;
  const racing = Object.create(run.store);
  racing.writeJson = async (target, value, max) => {
    if (!raced && target.endsWith('/updateEntityCache/batchResults0.json')) {
      raced = true;
      run.database.batchOf(executionId, 'updateEntityCache', 0).attempt = 1;
    }
    return await run.store.writeJson(target, value, max);
  };
  const frame = new JobStepFrame({
    database: run.database,
    store: racing,
    types: run.types,
  });
  const answer = await frame.run(
    {
      step: 'updateEntityCache',
      ...run.base,
      executionId,
      batch: 0,
      attempt: 0,
    },
    signal(),
  );
  assert.equal(raced, true);
  assert.deepEqual(answer, {
    outcome: 'stale',
    successCount: 0,
    failureCount: 0,
  });
});

test('R3: the publication transaction exempts its claim from the idle deadline', async () => {
  const run = await scenario();
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'updateApiData', 0, 0);
  await batchCall(run, executionId, 'updateEntityCache', 0, 0);
  const inside = run.database.calls.filter((call) => call.inTransaction);
  // The exemption is the first statement of the one transaction that spans the canonical write.
  assert.equal(inside[0]?.name, 'idle-deadline-exempt');
  assert.equal(
    inside.filter((call) => call.name === 'idle-deadline-exempt').length,
    2,
    'one exemption for each publication transaction',
  );
  assert.equal(
    inside.findIndex((call) => call.name === 'claim_job_execution_batch') >
      inside.findIndex((call) => call.name === 'idle-deadline-exempt'),
    true,
    'the exemption precedes the claim of the publication transaction',
  );
});

test('R3: a canonical file that appears during apply supplies the finished counts', async () => {
  const run = await scenario();
  const spy = run.spy;
  const base = createEchoJobType(spy);
  const planted = {
    success: [{ [run.ids[0]]: { cached: true } }],
    failure: [{ [run.ids[1]]: { error: 'cache-write-failed' } }],
  };
  let raced = false;
  const definition = {
    ...base,
    handlers: {
      ...base.handlers,
      updateEntityCache: {
        input: 'updateApiData',
        async apply(success) {
          // Another attempt publishes the canonical cache file before this apply answers.
          if (!raced) {
            raced = true;
            await run.store.writeJson(
              batchResultsPath(run.jobId, executionId, 'updateEntityCache', 0),
              planted,
              1_000_000,
            );
          }
          return {
            success: success.map((item) => ({
              [Object.keys(item)[0]]: { cached: true },
            })),
            failure: [],
          };
        },
      },
    },
  };
  const frame = new JobStepFrame({
    database: run.database,
    store: run.store,
    types: new Map([[ECHO_TYPE, definition]]),
  });
  const call = (step, batch, attempt) =>
    frame.run(
      {
        step,
        ...run.base,
        executionId,
        batch,
        attempt,
      },
      signal(),
    );
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await call('updateApiData', 0, 0);
  assert.deepEqual(await call('updateEntityCache', 0, 0), {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 1,
  });
  assert.equal(raced, true);
  const batch = run.database.batchOf(executionId, 'updateEntityCache', 0);
  assert.equal(
    batch.successCount,
    1,
    'the SQL counts come from the canonical file',
  );
  assert.equal(batch.failureCount, 1);
  const file = await run.store.readJson(
    batchResultsPath(run.jobId, executionId, 'updateEntityCache', 0),
    1_000_000,
  );
  assert.deepEqual(file, planted, 'the canonical bytes stay');
});

test('G8: a concurrent finalize keeps its file and records the reason of that file', async () => {
  const run = await scenario({
    items: [echoItem(1), echoItem(2)],
    batchSize: 2,
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  const path = resultsPath(run.jobId, executionId);
  const first = {
    jobId: run.jobId,
    executionId,
    status: 'failed',
    startedAt: null,
    finishedAt: new Date().toISOString(),
    success: [],
    failure: [{ [run.ids[0]]: { error: 'quota' } }],
  };
  let raced = false;
  const racing = Object.create(run.store);
  racing.writeJson = async (target, value, max) => {
    if (target === path && !raced) {
      raced = true;
      await run.store.writeJson(target, first, max);
    }
    return await run.store.writeJson(target, value, max);
  };
  const frame = new JobStepFrame({
    database: run.database,
    store: racing,
    types: run.types,
  });
  const answer = await frame.run(
    { step: 'finalize', ...run.base, executionId, failed: true },
    signal(),
  );
  assert.equal(raced, true);
  assert.deepEqual(answer, {
    status: 'failed',
    successCount: 0,
    failureCount: 1,
  });
  const summary = run.database.calls
    .filter((call) => call.name === 'finalize_job_execution')
    .at(-1);
  assert.equal(
    summary.values[5],
    'quota',
    'the winner file names the summary reason',
  );
});

test('R1: an interrupted summary replays through the existing file with its code', async () => {
  const run = await scenario({
    items: [echoItem(1), echoItem(2)],
    batchSize: 1,
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  const first = await finalizeRun(run, executionId, true);
  assert.deepEqual(first, {
    status: 'failed',
    successCount: 0,
    failureCount: 2,
  });
  assert.equal(run.database.stateOf(executionId).failure, 'interrupted');
  const path = join(location, 'jobs', resultsPath(run.jobId, executionId));
  const bytes = await readFile(path, 'utf8');
  const writes = run.database.writes;
  // A repeat of the errors branch and a later ordinary finalize both replay the recorded
  // summary, and each one derives the recorded reason from the same file.
  assert.deepEqual(await finalizeRun(run, executionId, true), first);
  assert.deepEqual(await finalizeRun(run, executionId), first);
  assert.equal(await readFile(path, 'utf8'), bytes, 'the file stays');
  assert.equal(run.database.writes, writes, 'a replay writes nothing');
  const codes = run.database.calls
    .filter((call) => call.name === 'finalize_job_execution')
    .map((call) => call.values[5]);
  assert.deepEqual(codes, ['interrupted', 'interrupted', 'interrupted']);
});

test('R1: a lost file write replays the reason that the racing summary recorded', async () => {
  const run = await scenario({
    items: [echoItem(1), echoItem(2)],
    batchSize: 2,
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  const path = resultsPath(run.jobId, executionId);
  const planted = {
    jobId: run.jobId,
    executionId,
    status: 'failed',
    startedAt: null,
    finishedAt: new Date().toISOString(),
    success: [],
    failure: [{ [run.ids[0]]: { error: 'quota' } }],
  };
  let raced = false;
  const racing = Object.create(run.store);
  racing.writeJson = async (target, value, max) => {
    if (target === path && !raced) {
      raced = true;
      // The racing finalize commits the summary with the reason of the file it wins, then its
      // file wins.
      await run.database.query(
        'SELECT cc.finalize_job_execution($1,$2,$3,$4,$5,$6) AS result',
        [run.customerId, executionId, 'failed', 0, 1, 'quota'],
      );
      await run.store.writeJson(target, planted, max);
    }
    return await run.store.writeJson(target, value, max);
  };
  const frame = new JobStepFrame({
    database: run.database,
    store: racing,
    types: run.types,
  });
  const answer = await frame.run(
    { step: 'finalize', ...run.base, executionId, failed: true },
    signal(),
  );
  assert.equal(raced, true);
  assert.deepEqual(answer, {
    status: 'failed',
    successCount: 0,
    failureCount: 1,
  });
  assert.equal(run.database.stateOf(executionId).failure, 'quota');
  const summary = run.database.calls
    .filter((call) => call.name === 'finalize_job_execution')
    .at(-1);
  assert.equal(
    summary.values[5],
    'quota',
    'the lost-write recovery replays the recorded reason',
  );
  assert.deepEqual(
    await run.store.readJson(path, 1_000_000),
    planted,
    'the winner bytes stay',
  );
});

test('the cache step refuses a missing data result file', async () => {
  const run = await scenario({ batchSize: 2 });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  assert.deepEqual(
    await refusal(batchCall(run, executionId, 'updateEntityCache', 0, 0)),
    { statusCode: 409, code: 'step-input-missing' },
  );
  assert.equal(run.database.countOf('claim_job_execution_batch'), 0);
});

test('the frame refuses an unknown step, a state refusal, and a database failure', async () => {
  const run = await scenario({ batchSize: 2 });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  assert.deepEqual(
    await refusal(batchCall(run, executionId, 'verifyApiData', 0, 0)),
    { statusCode: 409, code: 'step-unknown' },
  );
  run.database.refuse('claim_job_execution_batch');
  assert.deepEqual(
    await refusal(batchCall(run, executionId, 'updateApiData', 0, 0)),
    { statusCode: 409, code: 'job-state-refused' },
  );
  run.database.fail('read_job_execution');
  assert.deepEqual(
    await refusal(batchCall(run, executionId, 'updateApiData', 0, 0)),
    { statusCode: 503, code: 'job-step-unavailable' },
  );
});

test('the frame refuses a batch row that does not exist and a missing batch file', async () => {
  const run = await scenario({ batchSize: 2 });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  assert.deepEqual(
    await refusal(batchCall(run, executionId, 'updateApiData', 4, 0)),
    { statusCode: 409, code: 'job-state-refused' },
  );
  const missing = await scenario({ batchSize: 2 });
  const second = await beginRun(missing);
  await splitRun(missing, second.executionId);
  await rm(
    join(
      location,
      'jobs',
      batchPath(missing.jobId, second.executionId, 'updateApiData', 1),
    ),
  );
  assert.deepEqual(
    await refusal(
      batchCall(missing, second.executionId, 'updateApiData', 1, 0),
    ),
    { statusCode: 409, code: 'step-input-missing' },
  );
});

test('G10: no SQL parameter holds an echo item ID', async () => {
  const run = await scenario({ batchSize: 2 });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  for (const batch of [0, 1]) {
    await batchCall(run, executionId, 'updateApiData', batch, 0);
    await batchCall(run, executionId, 'updateEntityCache', batch, 0);
  }
  await finalizeRun(run, executionId);
  const parameters = JSON.stringify(
    run.database.calls.map((call) => call.values),
  );
  for (const id of run.ids)
    assert.equal(parameters.includes(id), false, `${id} reached SQL`);
});

test('G11: the run writes one row per state change and a replay writes none', async () => {
  const run = await scenario({ batchSize: 2 });
  const start = run.database.writes;
  const kestraExecutionId = `kestra-${randomUUID()}`;
  const { executionId } = await beginRun(run, kestraExecutionId);
  const afterBegin = run.database.writes;
  assert.equal(afterBegin, start + 1, 'begin writes once');
  await splitRun(run, executionId);
  assert.equal(
    run.database.writes,
    afterBegin + 2,
    'split writes one row per step',
  );
  for (const batch of [0, 1]) {
    await batchCall(run, executionId, 'updateApiData', batch, 0);
    await batchCall(run, executionId, 'updateEntityCache', batch, 0);
  }
  const beforeFinalize = run.database.writes;
  await finalizeRun(run, executionId);
  assert.equal(
    run.database.writes,
    beforeFinalize + 3,
    'two steps and one summary',
  );
  const settled = run.database.writes;
  assert.deepEqual(await beginRun(run, kestraExecutionId), {
    executionId,
    number: 1,
    head: [],
    before: [],
  });
  assert.equal(run.database.writes, settled, 'a repeated begin writes nothing');
  assert.deepEqual(await splitRun(run, executionId), {
    batches: [],
    steps: [],
    tail: [],
    after: [],
  });
  assert.equal(run.database.writes, settled, 'a terminal split adds no row');
  await batchCall(run, executionId, 'updateApiData', 0, 0);
  await finalizeRun(run, executionId, true);
  assert.equal(run.database.writes, settled, 'a replay adds no row');
});

test('G13: the production registry is empty and no production source imports the fixture', async () => {
  assert.equal(JOB_TYPES.size, 0);
  const files = await readdir(new URL('./', import.meta.url));
  const sources = files.filter(
    (name) =>
      (name.endsWith('.ts') || name.endsWith('.mjs')) &&
      !name.includes('.test.') &&
      !name.includes('.fixture.'),
  );
  for (const name of sources) {
    const text = await readFile(new URL(`./${name}`, import.meta.url), 'utf8');
    assert.equal(
      text.includes('job-step-echo.fixture'),
      false,
      `${name} imports the test fixture`,
    );
  }
});

test('the frame refuses an execution of another job in the read (guard G12)', async () => {
  const run = await scenario();
  const refused = await refusal(
    run.frame.run(
      {
        step: 'split',
        ...run.base,
        executionId: randomUUID(),
      },
      signal(),
    ),
  );
  assert.deepEqual(refused, { statusCode: 409, code: 'job-state-refused' });
  assert.equal(run.database.countOf('start_job_execution_step'), 0);
});

test('the production step names hold no frame step in a type definition', () => {
  assert.deepEqual(
    JOB_STEP_NAMES.filter((name) => name === 'split' || name === 'finalize'),
    ['split', 'finalize'],
  );
  const run = createEchoJobType({ sent: [], applied: [], roundCalls: 0 });
  assert.equal(run.type, ECHO_TYPE);
  assert.equal(run.handlers.updateEntityCache.input, 'updateApiData');
  assert.deepEqual(run.steps, ['updateApiData', 'updateEntityCache']);
  assert.equal(run.resultStep, 'updateApiData');
  assert.equal(ECHO_WORKFLOW, 'test-echo');
});

const listingSignal = () => AbortSignal.timeout(5_000);

const TYPE = 'deviceFullSync';
const CUSTOMER = 'C0stepfixture01';

/** The pages of the fixture listing. Each page is a list of `{ "<id>": {...} }` entries. */
const pagesOf = (count) =>
  Array.from({ length: count }, (_, page) => [
    { [`page-${page + 1}-a`]: { name: 'a' } },
    { [`page-${page + 1}-b`]: { name: 'b' } },
  ]);

/**
 * One listing type of the fixture. The reader answers the pages in order, and `readFault` throws
 * on one round: an `Error` is an infrastructure fault, and `JobListFailure` is a listing failure.
 */
function listingType(over = {}) {
  const pages = over.pages ?? pagesOf(2);
  const spy = { reads: [], applied: [], tails: [], summaries: 0 };
  let faults = over.faults ?? {};
  const list = {
    async read(context) {
      const index = context.token === null ? 0 : Number(context.token);
      spy.reads.push(index);
      const fault = faults[index];
      if (fault === 'infrastructure') throw new Error('google-unavailable');
      if (typeof fault === 'string') throw new JobListFailure(fault);
      const page = pages[index] ?? [];
      const next = index + 1 < pages.length ? String(index + 1) : null;
      return { success: page, failure: [], next };
    },
    async summary() {
      spy.summaries += 1;
      return { success: [], failure: [] };
    },
  };
  const cache = {
    input: 'listFromApi',
    async inputPath(context) {
      return batchResultsRoundPath(
        context.jobId,
        context.executionId,
        'listFromApi',
        0,
        context.batch + 1,
      );
    },
    async apply(success) {
      spy.applied.push(success.map((entry) => Object.keys(entry)[0]));
      return {
        success: success.map((entry) => ({
          [Object.keys(entry)[0]]: { cached: true },
        })),
        failure: [],
      };
    },
  };
  const aggregate = {
    async run(context) {
      spy.tails.push('aggregateDataset');
      return { success: [{ 'gone-1': { removed: true } }], failure: [] };
    },
  };
  const removals = {
    input: 'aggregateDataset',
    async apply(success) {
      spy.tails.push('updateEntityCacheAggregate');
      return { success, failure: [] };
    },
    // Review round 3, R11: a step that keeps slice evidence composes its applied outcomes when the
    // final file never landed. The frame reads this hook in the errors branch.
    async recoverApplied() {
      if (over.recoverable !== true) return undefined;
      spy.tails.push('recoverApplied');
      return { success: [{ 'gone-1': { removed: true } }], failure: [] };
    },
  };
  const definition = {
    type: TYPE,
    itemActions: null,
    head: ['listFromApi'],
    steps: ['updateEntityCache'],
    tail: ['aggregateDataset', 'updateEntityCacheAggregate'],
    resultStep: 'updateEntityCache',
    // Review round 1, R7 and R8: the cache write after the aggregate reports the applied outcomes,
    // and a missing batch recovers its entities from the listing page that named it.
    appliedStep: 'updateEntityCacheAggregate',
    async failedBatchItems(context) {
      const path = batchResultsRoundPath(
        context.jobId,
        context.executionId,
        'listFromApi',
        0,
        context.batch + 1,
      );
      if (!(await context.store.exists(path))) return [];
      const file = await context.store.readJson(path, 1_000_000);
      return file.success;
    },
    handlers: {
      listFromApi: list,
      updateEntityCache: cache,
      aggregateDataset: aggregate,
      updateEntityCacheAggregate: removals,
    },
    async plan(context) {
      const final = batchResultsPath(
        context.jobId,
        context.executionId,
        'listFromApi',
        0,
      );
      if (!(await context.store.exists(final)))
        return { counts: [], groups: null };
      const file = await context.store.readJson(final, 1_000_000);
      if (file.failure.length > 0) return { counts: [], groups: null };
      const counts = [];
      for (let round = 1; ; round += 1) {
        const path = batchResultsRoundPath(
          context.jobId,
          context.executionId,
          'listFromApi',
          0,
          round,
        );
        if (!(await context.store.exists(path))) break;
        const page = await context.store.readJson(path, 1_000_000);
        // One batch per non-empty page, in page order (eng-lead ruling 4).
        if (page.success.length > 0) counts.push(page.success.length);
      }
      return { counts, groups: null };
    },
    failureCode(status, failure) {
      if (status === 'completed') return null;
      if (status === 'cancelled') return 'interrupted';
      const codes = new Set(
        failure.map((entry) => Object.values(entry)[0]?.error),
      );
      const [one] = [...codes];
      return codes.size === 1 && typeof one === 'string'
        ? one
        : 'request-failed';
    },
  };
  return { definition, spy, faults: (next) => (faults = next) };
}

function listDatabase(row) {
  const calls = [];
  const executions = new Map();
  const kestraIds = new Map();
  let writes = 0;
  const refuse = () => {
    const error = new Error('refused');
    error.code = '22023';
    return error;
  };
  const executionOf = (customerId, executionId) => {
    const execution = executions.get(executionId);
    if (!execution || customerId !== execution.customerId) throw refuse();
    return execution;
  };
  const stepOf = (execution, step) =>
    execution.steps.find((entry) => entry.name === step);
  const run = (name, values) => {
    switch (name) {
      case 'begin_job_execution':
      case 'create_job_execution': {
        const [customerId, jobId, , kestraExecutionId, steps] = values;
        const existing = kestraIds.get(kestraExecutionId);
        if (existing) {
          if (existing.jobId !== jobId) throw refuse();
          return {
            executionId: existing.executionId,
            number: existing.number,
            folderPath: existing.folderPath,
            publication: null,
          };
        }
        if (customerId !== row.customerId) throw refuse();
        const executionId = randomUUID();
        const execution = {
          executionId,
          jobId,
          customerId,
          number: 1,
          folderPath: `${jobId}/${executionId}`,
          status: 'queued',
          startedAt: null,
          cancelRequested: false,
          steps: steps.map((step, position) => ({
            name: step,
            position,
            status: 'pending',
            batchCount: null,
            batchesDone: null,
            attempt: null,
            releasedAttempt: null,
          })),
          batches: new Map(),
        };
        executions.set(executionId, execution);
        kestraIds.set(kestraExecutionId, execution);
        writes += 1;
        return {
          executionId,
          number: 1,
          folderPath: execution.folderPath,
          publication: { revision: writes },
        };
      }
      case 'read_job_execution': {
        const [customerId, executionId] = values;
        const execution = executionOf(customerId, executionId);
        return {
          executionId,
          jobId: execution.jobId,
          status: execution.status,
          startedAt: execution.startedAt,
          cancelRequested: execution.cancelRequested,
          steps: execution.steps.map((entry) => ({ ...entry })),
        };
      }
      case 'start_job_execution_step': {
        const [customerId, executionId, stepName, counts] = values;
        const execution = executionOf(customerId, executionId);
        if (execution.status === 'cancelled' || execution.status === 'failed')
          throw refuse();
        const step = stepOf(execution, stepName);
        if (!step) throw refuse();
        if (step.status === 'running') {
          if (step.batchCount === null && counts === null)
            return {
              outcome: 'running',
              statusChanged: false,
              publication: null,
            };
          if (step.batchCount === null || counts === null) throw refuse();
          const stored = [...execution.batches.values()]
            .filter((entry) => entry.step === stepName)
            .map((entry) => entry.itemCount);
          if (
            stored.length === counts.length &&
            stored.every((count, index) => count === counts[index])
          )
            return {
              outcome: 'running',
              statusChanged: false,
              publication: null,
            };
          throw refuse();
        }
        if (step.status !== 'pending') throw refuse();
        if (execution.status === 'queued') {
          execution.status = 'running';
          execution.startedAt ??= new Date().toISOString();
        }
        step.status = 'running';
        step.batchCount = counts === null ? null : counts.length;
        step.batchesDone = counts === null ? null : 0;
        if (counts !== null)
          counts.forEach((itemCount, batch) =>
            execution.batches.set(`${stepName}:${batch}`, {
              step: stepName,
              batch,
              itemCount,
              status: 'pending',
              attempt: null,
              successCount: 0,
              failureCount: 0,
            }),
          );
        writes += 1;
        return { outcome: 'running', statusChanged: true, publication: writes };
      }
      case 'claim_job_execution_single': {
        const [customerId, executionId, stepName, attempt, token] = values;
        const execution = executionOf(customerId, executionId);
        if (terminalExecution.has(execution.status))
          return { outcome: 'ended' };
        const step = stepOf(execution, stepName);
        if (!step || step.batchCount !== null) throw refuse();
        if (step.status === 'running') {
          if (
            step.releasedAttempt !== null &&
            step.releasedAttempt !== undefined &&
            attempt >= step.attempt
          ) {
            step.attempt = attempt;
            step.releasedAttempt = null;
            step.claimToken = token;
            writes += 1;
            return { outcome: 'recovered' };
          }
          return { outcome: 'busy' };
        }
        if (step.status !== 'pending') return { outcome: 'done' };
        if (execution.status === 'queued') {
          execution.status = 'running';
          execution.startedAt ??= new Date().toISOString();
        }
        step.status = 'running';
        step.attempt = attempt;
        step.releasedAttempt = null;
        step.claimToken = token;
        writes += 1;
        return { outcome: 'started', publication: writes };
      }
      case 'release_job_execution_single': {
        const [customerId, executionId, stepName, attempt, token] = values;
        const execution = executionOf(customerId, executionId);
        if (terminalExecution.has(execution.status))
          return { outcome: 'ended' };
        const step = stepOf(execution, stepName);
        if (!step) throw refuse();
        if (
          step.status === 'running' &&
          step.batchCount === null &&
          step.attempt === attempt &&
          step.claimToken === token
        ) {
          step.releasedAttempt = attempt;
          writes += 1;
          return { outcome: 'released' };
        }
        return { outcome: 'stale' };
      }
      case 'claim_job_execution_batch': {
        const [customerId, executionId, stepName, batch, attempt] = values;
        const execution = executionOf(customerId, executionId);
        const entry = [...execution.batches.values()].find(
          (candidate) =>
            candidate.step === stepName && candidate.batch === batch,
        );
        if (!entry) throw refuse();
        if (['succeeded', 'failed', 'cancelled'].includes(entry.status))
          return {
            outcome: 'done',
            successCount: entry.successCount,
            failureCount: entry.failureCount,
            cancelRequested: execution.cancelRequested,
          };
        if (entry.status === 'running' && entry.attempt === attempt)
          return {
            outcome: 'running',
            cancelRequested: execution.cancelRequested,
          };
        entry.status = 'running';
        entry.attempt = attempt;
        writes += 1;
        return {
          outcome: 'running',
          cancelRequested: execution.cancelRequested,
          publication: writes,
        };
      }
      case 'release_job_execution_batch': {
        const [customerId, executionId, stepName, batch, attempt] = values;
        const execution = executionOf(customerId, executionId);
        const entry = [...execution.batches.values()].find(
          (candidate) =>
            candidate.step === stepName && candidate.batch === batch,
        );
        if (!entry) throw refuse();
        if (entry.status === 'running' && entry.attempt === attempt) {
          entry.status = 'pending';
          entry.attempt = null;
          writes += 1;
          return { outcome: 'released' };
        }
        return { outcome: 'stale' };
      }
      case 'recover_job_execution_batch': {
        const [customerId, executionId, stepName, batch, attempt] = values;
        const execution = executionOf(customerId, executionId);
        const entry = [...execution.batches.values()].find(
          (candidate) =>
            candidate.step === stepName && candidate.batch === batch,
        );
        if (!entry) throw refuse();
        if (entry.status === 'running' && entry.attempt === attempt)
          return { outcome: 'busy' };
        return { outcome: 'stale' };
      }
      case 'finish_job_execution_batch': {
        const [
          customerId,
          executionId,
          stepName,
          batch,
          attempt,
          status,
          successCount,
          failureCount,
        ] = values;
        const execution = executionOf(customerId, executionId);
        const entry = [...execution.batches.values()].find(
          (candidate) =>
            candidate.step === stepName && candidate.batch === batch,
        );
        if (!entry || entry.attempt !== attempt) throw refuse();
        entry.status = status;
        entry.successCount = successCount;
        entry.failureCount = failureCount;
        stepOf(execution, stepName).batchesDone += 1;
        writes += 1;
        return {
          outcome: status,
          successCount,
          failureCount,
          cancelRequested: execution.cancelRequested,
          publication: writes,
        };
      }
      case 'finish_job_execution_step': {
        const [customerId, executionId, stepName, status] = values;
        const execution = executionOf(customerId, executionId);
        const step = stepOf(execution, stepName);
        if (!step) throw refuse();
        const legal =
          (step.status === 'running' &&
            ['succeeded', 'failed', 'cancelled'].includes(status)) ||
          (step.status === 'pending' &&
            ['skipped', 'cancelled'].includes(status));
        if (!legal) throw refuse();
        step.status = status;
        writes += 1;
        return { outcome: status, publication: writes };
      }
      case 'finalize_job_execution': {
        const [
          customerId,
          executionId,
          status,
          successCount,
          failureCount,
          code,
        ] = values;
        const execution = executionOf(customerId, executionId);
        if (status === 'cancelled' && !execution.cancelRequested)
          throw refuse();
        if (
          (status === 'completed' || status === 'completed-with-errors') &&
          execution.steps.some(
            (entry) =>
              !['succeeded', 'failed', 'cancelled', 'skipped'].includes(
                entry.status,
              ),
          )
        )
          throw refuse();
        execution.status = status;
        execution.successCount = successCount;
        execution.failureCount = failureCount;
        execution.failure = code;
        writes += 1;
        return { outcome: 'done', status, publication: writes };
      }
      default:
        throw new Error(`unexpected function ${name}`);
    }
  };
  return {
    calls,
    get writes() {
      return writes;
    },
    cancel(executionId) {
      executions.get(executionId).cancelRequested = true;
    },
    stateOf(executionId) {
      return executions.get(executionId);
    },
    async query(text, values = []) {
      if (text.includes('SET LOCAL idle_in_transaction_session_timeout')) {
        calls.push({ name: 'idle-deadline-exempt', values });
        return { rows: [] };
      }
      if (text.includes('FROM cc.jobs')) {
        if (values[0] !== row.jobId || values[1] !== row.customerId)
          return { rows: [] };
        return {
          rows: [
            {
              jobId: row.jobId,
              customerId: row.customerId,
              type: TYPE,
              configPath: jobConfigPath(row.jobId),
              batchSize: 2,
            },
          ],
        };
      }
      const name = /cc\.([a-z_]+)\(/.exec(text)?.[1];
      if (!name) throw new Error(`unexpected query ${text}`);
      calls.push({ name, values });
      return { rows: [{ result: run(name, values) }] };
    },
    async transaction(work) {
      return await work(this);
    },
    countOf(name) {
      return calls.filter((call) => call.name === name).length;
    },
  };
}

async function listingScenario(over = {}) {
  const jobId = randomUUID();
  const correlationId = randomUUID();
  const fixture = listingType(over);
  const database = listDatabase({ jobId, customerId: CUSTOMER });
  const baseStore = await createJobFileStore({ location });
  let failAppliedFinal = over.failAppliedFinal === true;
  // Review round 2, R11: the final publication of the applied tail step can fail after the handler
  // committed its writes. The durable outcome file must survive that fault.
  const store = {
    ...baseStore,
    async writeJson(path, value, maxBytes) {
      if (
        failAppliedFinal &&
        path.endsWith('/updateEntityCacheAggregate/batchResults0.json')
      ) {
        failAppliedFinal = false;
        throw new Error('final publication unavailable');
      }
      return await baseStore.writeJson(path, value, maxBytes);
    },
  };
  const frame = new JobStepFrame({
    database,
    store,
    types: new Map([[TYPE, fixture.definition]]),
  });
  await store.writeJson(
    jobConfigPath(jobId),
    {
      type: TYPE,
      createdBy: 'fixture',
      createdOn: new Date().toISOString(),
      options: {},
      data: {},
      jobId,
      customerId: CUSTOMER,
      batchSize: 2,
      correlationId,
    },
    1_000_000,
  );
  const base = { customerId: CUSTOMER, jobId, correlationId };
  return {
    jobId,
    correlationId,
    store,
    database,
    frame,
    fixture,
    base,
    async begin() {
      return await frame.run(
        { step: 'begin', ...base, kestraExecutionId: `kestra-${randomUUID()}` },
        listingSignal(),
      );
    },
    async split(executionId) {
      return await frame.run({ step: 'split', ...base, executionId }, signal());
    },
    async single(step, executionId, attempt = 0) {
      return await frame.run(
        { step, ...base, executionId, attempt },
        listingSignal(),
      );
    },
    async batch(step, executionId, batch, attempt = 0) {
      return await frame.run(
        { step, ...base, executionId, batch, attempt },
        listingSignal(),
      );
    },
    async finalize(executionId, failed = false) {
      return await frame.run(
        {
          step: 'finalize',
          ...base,
          executionId,
          ...(failed ? { failed: true } : {}),
        },
        signal(),
      );
    },
  };
}

const listingRoundPath = (run, executionId, round) =>
  batchResultsRoundPath(run.jobId, executionId, 'listFromApi', 0, round);

test('begin names the head steps and the split answer names the tail steps', async () => {
  const run = await listingScenario();
  const begun = await run.begin();
  assert.deepEqual(begun.head, ['listFromApi']);
  const started = await run.single('listFromApi', begun.executionId);
  assert.deepEqual(started, { outcome: 'succeeded' });
  const split = await run.split(begun.executionId);
  assert.deepEqual(split.tail, [
    'aggregateDataset',
    'updateEntityCacheAggregate',
  ]);
  // One batch per non-empty page, and no batch file is written (eng-lead ruling 4).
  assert.deepEqual(split.batches, [0, 1]);
  assert.deepEqual(split.steps, ['updateEntityCache']);
  const steps = run.database.stateOf(begun.executionId).steps;
  assert.deepEqual(
    steps.map((step) => [step.name, step.status, step.batchCount]),
    [
      ['listFromApi', 'succeeded', null],
      ['updateEntityCache', 'running', 2],
      ['aggregateDataset', 'pending', null],
      ['updateEntityCacheAggregate', 'pending', null],
    ],
  );
});

test('a listing writes one round file per page with its next token', async () => {
  const run = await listingScenario();
  const { executionId } = await run.begin();
  await run.single('listFromApi', executionId);
  const first = await run.store.readJson(
    listingRoundPath(run, executionId, 1),
    1_000_000,
  );
  const second = await run.store.readJson(
    listingRoundPath(run, executionId, 2),
    1_000_000,
  );
  assert.deepEqual(first, {
    round: 1,
    success: [{ 'page-1-a': { name: 'a' } }, { 'page-1-b': { name: 'b' } }],
    failure: [],
    next: '1',
    continues: false,
  });
  assert.equal(second.next, null);
  const final = await run.store.readJson(
    batchResultsPath(run.jobId, executionId, 'listFromApi', 0),
    1_000_000,
  );
  assert.deepEqual(final, { success: [], failure: [] });
});

test('G5: a repeated listing call resumes after its last round file', async () => {
  const run = await listingScenario({ faults: { 1: 'infrastructure' } });
  const { executionId } = await run.begin();
  await assert.rejects(
    run.single('listFromApi', executionId),
    (error) => error instanceof JobStepError && error.statusCode === 503,
  );
  assert.deepEqual(run.fixture.spy.reads, [0, 1]);
  assert.equal(run.database.stateOf(executionId).steps[0].status, 'running');
  run.fixture.faults({});
  // The repeat reads the written page no second time, and it asks page 2 only.
  await run.single('listFromApi', executionId);
  assert.deepEqual(run.fixture.spy.reads, [0, 1, 1]);
  assert.equal(run.database.stateOf(executionId).steps[0].status, 'succeeded');
});

test('R1: a higher Kestra retry takes a released listing step', async () => {
  const run = await listingScenario({ faults: { 1: 'infrastructure' } });
  const { executionId } = await run.begin();
  await assert.rejects(
    run.single('listFromApi', executionId, 0),
    (error) => error instanceof JobStepError && error.statusCode === 503,
  );
  assert.equal(run.database.stateOf(executionId).steps[0].releasedAttempt, 0);
  run.fixture.faults({});
  // The pinned runtime clears its attempt list before the first retry, so the next call of this
  // task can arrive with attempt 1. A released step takes that higher attempt, not a busy answer.
  await run.single('listFromApi', executionId, 1);
  assert.deepEqual(run.fixture.spy.reads, [0, 1, 1]);
  assert.equal(run.database.stateOf(executionId).steps[0].status, 'succeeded');
  assert.equal(run.database.stateOf(executionId).steps[0].attempt, 1);
});

test('a repeated listing call answers the recorded outcome and writes nothing', async () => {
  const run = await listingScenario();
  const { executionId } = await run.begin();
  await run.single('listFromApi', executionId);
  const settled = run.database.writes;
  assert.deepEqual(await run.single('listFromApi', executionId), {
    outcome: 'succeeded',
  });
  assert.equal(run.database.writes, settled);
  assert.deepEqual(run.fixture.spy.reads, [0, 1]);
});

test('G1 and R5: a failed listing plans no batch, applies no cache, and skips both tail steps', async () => {
  const run = await listingScenario({ faults: { 1: 'quota' } });
  const { executionId } = await run.begin();
  const listed = await run.single('listFromApi', executionId);
  assert.deepEqual(listed, { outcome: 'failed' });
  const final = await run.store.readJson(
    batchResultsPath(run.jobId, executionId, 'listFromApi', 0),
    1_000_000,
  );
  // The failure entry is keyed by the customer ID (eng-lead ruling 4).
  assert.deepEqual(final, {
    success: [],
    failure: [{ [CUSTOMER]: { error: 'quota' } }],
  });
  const split = await run.split(executionId);
  assert.deepEqual(split.batches, []);
  for (const step of ['aggregateDataset', 'updateEntityCacheAggregate'])
    assert.deepEqual(await run.single(step, executionId), {
      outcome: 'skipped',
    });
  const steps = run.database.stateOf(executionId).steps;
  assert.deepEqual(
    steps.map((step) => [step.name, step.status]),
    [
      ['listFromApi', 'failed'],
      ['updateEntityCache', 'running'],
      ['aggregateDataset', 'skipped'],
      ['updateEntityCacheAggregate', 'skipped'],
    ],
  );
  assert.deepEqual(run.fixture.spy.applied, []);
  assert.deepEqual(run.fixture.spy.tails, []);
  const finalized = await run.finalize(executionId);
  assert.equal(finalized.status, 'failed');
  assert.equal(finalized.failureCount, 1);
  // The hook of Ruling 6 names the listing code on the execution row.
  assert.deepEqual(run.database.calls.at(-1).values.slice(2), [
    'failed',
    0,
    1,
    'quota',
    0,
    0,
    0,
    0,
  ]);
  const results = await run.store.readJson(
    resultsPath(run.jobId, executionId),
    1_000_000,
  );
  assert.deepEqual(results.failure, [{ [CUSTOMER]: { error: 'quota' } }]);
  assert.deepEqual(results.success, []);
});

test('R5: a cancelled listing ends the execution cancelled', async () => {
  const run = await listingScenario();
  const { executionId } = await run.begin();
  run.database.cancel(executionId);
  // The cancel is read before the first page, so no page is requested.
  assert.deepEqual(await run.single('listFromApi', executionId), {
    outcome: 'cancelled',
  });
  assert.deepEqual(run.fixture.spy.reads, []);
  await run.split(executionId);
  await run.single('aggregateDataset', executionId);
  await run.single('updateEntityCacheAggregate', executionId);
  const finalized = await run.finalize(executionId);
  assert.equal(finalized.status, 'cancelled');
  assert.equal(run.fixture.spy.applied.length, 0);
});

test('a cancel request read before a page ends the listing cancelled and skips the tails', async () => {
  const run = await listingScenario();
  const { executionId } = await run.begin();
  // The first page lands, and the request arrives before the second.
  run.fixture.faults({});
  run.database.cancel(executionId);
  const listed = await run.single('listFromApi', executionId);
  assert.deepEqual(listed, { outcome: 'cancelled' });
  const final = await run.store.readJson(
    batchResultsPath(run.jobId, executionId, 'listFromApi', 0),
    1_000_000,
  );
  assert.deepEqual(final.failure, [{ [CUSTOMER]: { error: 'cancelled' } }]);
  assert.deepEqual((await run.split(executionId)).batches, []);
  assert.deepEqual(await run.single('aggregateDataset', executionId), {
    outcome: 'skipped',
  });
  assert.deepEqual(
    await run.single('updateEntityCacheAggregate', executionId),
    {
      outcome: 'skipped',
    },
  );
  const finalized = await run.finalize(executionId);
  assert.equal(finalized.status, 'cancelled');
  // The one entry of the whole read is a cancelled entry.
  assert.deepEqual(run.database.calls.at(-1).values.slice(2), [
    'cancelled',
    0,
    1,
    'interrupted',
    0,
    1,
    0,
    0,
  ]);
  assert.deepEqual(run.fixture.spy.applied, []);
});

test('R7: finalize joins the tail successes to the cache results in workflow order', async () => {
  const run = await listingScenario();
  const { executionId } = await run.begin();
  await run.single('listFromApi', executionId);
  const split = await run.split(executionId);
  for (const batch of split.batches)
    await run.batch('updateEntityCache', executionId, batch);
  assert.deepEqual(await run.single('aggregateDataset', executionId), {
    outcome: 'succeeded',
  });
  assert.deepEqual(
    await run.single('updateEntityCacheAggregate', executionId),
    { outcome: 'succeeded' },
  );
  assert.deepEqual(run.fixture.spy.tails, [
    'aggregateDataset',
    'updateEntityCacheAggregate',
  ]);
  assert.deepEqual(run.fixture.spy.applied, [
    ['page-1-a', 'page-1-b'],
    ['page-2-a', 'page-2-b'],
  ]);
  const finalized = await run.finalize(executionId);
  assert.deepEqual(finalized, {
    status: 'completed',
    successCount: 5,
    failureCount: 0,
  });
  const results = await run.store.readJson(
    resultsPath(run.jobId, executionId),
    1_000_000,
  );
  assert.deepEqual(
    results.success.map((entry) => Object.keys(entry)[0]),
    ['page-1-a', 'page-1-b', 'page-2-a', 'page-2-b', 'gone-1'],
  );
});

test('R8: finalize of a file-planned type needs no jobConfig item list', async () => {
  // The API start writes `data: {}` for a full sync, and the listing pages are the batch source.
  const run = await listingScenario();
  const { executionId } = await run.begin();
  await run.single('listFromApi', executionId);
  const split = await run.split(executionId);
  for (const batch of split.batches)
    await run.batch('updateEntityCache', executionId, batch);
  await run.single('aggregateDataset', executionId);
  await run.single('updateEntityCacheAggregate', executionId);
  assert.deepEqual(await run.finalize(executionId), {
    status: 'completed',
    successCount: 5,
    failureCount: 0,
  });

  // The errors branch calls the same finalize, so a failed listing must end its execution too.
  const failed = await listingScenario({ faults: { 1: 'quota' } });
  const begun = await failed.begin();
  assert.deepEqual(await failed.single('listFromApi', begun.executionId), {
    outcome: 'failed',
  });
  await failed.split(begun.executionId);
  for (const step of ['aggregateDataset', 'updateEntityCacheAggregate'])
    await failed.single(step, begun.executionId);
  const finalized = await failed.finalize(begun.executionId);
  assert.deepEqual(finalized, {
    status: 'failed',
    successCount: 0,
    failureCount: 1,
  });
  // The listing code reaches the execution row through the failure code hook of ruling 6.
  assert.deepEqual(failed.database.calls.at(-1).values.slice(2), [
    'failed',
    0,
    1,
    'quota',
    0,
    0,
    0,
    0,
  ]);
});

test('R8: a batch-mode type still refuses a jobConfig without its item list', async () => {
  const jobId = randomUUID();
  const run = await scenario({
    jobId,
    config: {
      type: ECHO_TYPE,
      jobId,
      customerId: 'C0stepfixture01',
      batchSize: 2,
      options: {},
      data: {},
    },
  });
  const { executionId } = await beginRun(run, `kestra-${randomUUID()}`);
  assert.deepEqual(await refusal(splitRun(run, executionId)), {
    statusCode: 409,
    code: 'job-config-mismatch',
  });
});

test('R1: a second unbatched call while the owner runs answers busy and reads no page', async () => {
  const run = await listingScenario();
  const { executionId } = await run.begin();
  const handler = run.fixture.definition.handlers.listFromApi;
  const original = handler.read.bind(handler);
  let release;
  const held = new Promise((resolve) => (release = resolve));
  let markEntered;
  const entered = new Promise((resolve) => (markEntered = resolve));
  let entries = 0;
  handler.read = async (context) => {
    entries += 1;
    if (entries === 1) markEntered();
    await held;
    return await original(context);
  };
  const owner = run.single('listFromApi', executionId);
  await withBound(
    entered,
    5_000,
    'the owner did not enter handler.read within 5 s',
  );
  assert.equal(entries, 1);
  const second = run.single('listFromApi', executionId);
  second.catch(() => undefined);
  const answer = await Promise.race([
    second,
    new Promise((resolve) => setTimeout(() => resolve('held'), 250)),
  ]);
  release();
  assert.deepEqual(await owner, { outcome: 'succeeded' });
  // The step row is running under attempt 0 of this owner, so the second call is not its start.
  assert.notEqual(answer, 'held', 'the second call entered the handler');
  assert.deepEqual(answer, { outcome: 'busy' });
  // The two page reads below belong to the owner: no second request read a page.
  assert.deepEqual(run.fixture.spy.reads, [0, 1]);
});

test('R1: a retry whose final file exists records the file and ends the stale owner', async () => {
  const run = await listingScenario();
  const { executionId } = await run.begin();
  await run.single('listFromApi', executionId);
  // An owner that wrote the final file and stopped before it ended its step row.
  const state = run.database.stateOf(executionId);
  state.steps[0].status = 'running';
  state.steps[0].attempt = 0;
  assert.deepEqual(await run.single('listFromApi', executionId), {
    outcome: 'succeeded',
  });
  assert.equal(state.steps[0].status, 'succeeded');
  assert.deepEqual(run.fixture.spy.reads, [0, 1]);
});

test('R1a: a committed claim whose answer is lost recovers on the retry', async () => {
  const run = await listingScenario();
  const { executionId } = await run.begin();
  const original = run.database.query.bind(run.database);
  let lost = true;
  run.database.query = async (text, values = []) => {
    if (lost && text.includes('cc.claim_job_execution_single')) {
      // PostgreSQL commits the claim, then its answer is lost on the way back.
      await original(text, values);
      lost = false;
      throw new Error('claim answer lost');
    }
    return await original(text, values);
  };
  await assert.rejects(
    run.single('listFromApi', executionId),
    (error) => error instanceof JobStepError && error.statusCode === 503,
  );
  // The uncertain claim went back with the fault, so the retry takes the step and reads its pages.
  assert.deepEqual(await run.single('listFromApi', executionId, 1), {
    outcome: 'succeeded',
  });
  assert.deepEqual(run.fixture.spy.reads, [0, 1]);
  assert.equal(run.database.stateOf(executionId).steps[0].status, 'succeeded');
});

test('R1b: a duplicate that loses a busy answer keeps the live owner', async () => {
  const run = await listingScenario();
  const { executionId } = await run.begin();
  const handler = run.fixture.definition.handlers.listFromApi;
  const original = handler.read.bind(handler);
  let release;
  const held = new Promise((resolve) => (release = resolve));
  let markEntered;
  const entered = new Promise((resolve) => (markEntered = resolve));
  let entries = 0;
  handler.read = async (context) => {
    entries += 1;
    if (entries === 1) markEntered();
    await held;
    return await original(context);
  };
  const owner = run.single('listFromApi', executionId);
  try {
    await withBound(
      entered,
      5_000,
      'the owner did not enter handler.read within 5 s',
    );
    assert.equal(entries, 1);
    // The duplicate claim answers busy, then that answer is lost on the way back.
    const originalQuery = run.database.query.bind(run.database);
    let lost = true;
    run.database.query = async (text, values = []) => {
      if (lost && text.includes('cc.claim_job_execution_single')) {
        await originalQuery(text, values);
        lost = false;
        throw new Error('busy answer lost');
      }
      return await originalQuery(text, values);
    };
    await assert.rejects(
      run.single('listFromApi', executionId),
      (error) => error instanceof JobStepError && error.statusCode === 503,
    );
    // The duplicate's release names its own token, so the live owner keeps the step.
    assert.equal(
      run.database.stateOf(executionId).steps[0].releasedAttempt,
      null,
      'the duplicate released the live owner',
    );
    assert.deepEqual(await run.single('listFromApi', executionId), {
      outcome: 'busy',
    });
    assert.equal(entries, 1, 'a duplicate entered the handler');
  } finally {
    // A failure above still gives the held handler its release, so no promise outlives the test.
    release();
    await owner.catch(() => undefined);
  }
  assert.deepEqual(await owner, { outcome: 'succeeded' });
  assert.deepEqual(run.fixture.spy.reads, [0, 1]);
});

test('R11: a failed tail publication keeps the applied removal and the retry reuses it', async () => {
  const run = await listingScenario({ failAppliedFinal: true });
  const { executionId } = await run.begin();
  await run.single('listFromApi', executionId);
  for (const batch of (await run.split(executionId)).batches)
    await run.batch('updateEntityCache', executionId, batch);
  await run.single('aggregateDataset', executionId);
  const applies = () =>
    run.fixture.spy.tails.filter(
      (step) => step === 'updateEntityCacheAggregate',
    ).length;
  const before = applies();
  const finalPath = batchResultsPath(
    run.jobId,
    executionId,
    'updateEntityCacheAggregate',
    0,
  );
  await assert.rejects(
    run.single('updateEntityCacheAggregate', executionId),
    (error) => error instanceof JobStepError && error.statusCode === 503,
  );
  assert.equal(applies(), before + 1);
  assert.equal(await run.store.exists(finalPath), false);
  // The retry publishes the durable outcome and never runs the applied handler again.
  assert.deepEqual(
    await run.single('updateEntityCacheAggregate', executionId, 1),
    { outcome: 'succeeded' },
  );
  assert.equal(applies(), before + 1);
  const file = await run.store.readJson(finalPath, 1_000_000);
  assert.deepEqual(file.success, [{ 'gone-1': { removed: true } }]);
});

test('R11: errors-branch finalization keeps the committed applied outcome', async () => {
  const run = await listingScenario({ failAppliedFinal: true });
  const { executionId } = await run.begin();
  await run.single('listFromApi', executionId);
  for (const batch of (await run.split(executionId)).batches)
    await run.batch('updateEntityCache', executionId, batch);
  await run.single('aggregateDataset', executionId);
  await assert.rejects(
    run.single('updateEntityCacheAggregate', executionId),
    (error) => error instanceof JobStepError && error.statusCode === 503,
  );
  // The errors branch finalizes without the retry. The committed removal is still a result.
  const finalized = await run.finalize(executionId, true);
  assert.equal(finalized.status, 'failed');
  const results = await run.store.readJson(
    resultsPath(run.jobId, executionId),
    1_000_000,
  );
  assert.deepEqual(
    results.success.filter((entry) => 'gone-1' in entry),
    [{ 'gone-1': { removed: true } }],
  );
});

test('R11: errors-branch finalization reads the slice evidence when no applied file exists', async () => {
  const run = await listingScenario({ recoverable: true });
  const { executionId } = await run.begin();
  await run.single('listFromApi', executionId);
  for (const batch of (await run.split(executionId)).batches)
    await run.batch('updateEntityCache', executionId, batch);
  await run.single('aggregateDataset', executionId);
  // The applied step wrote neither its final file nor its applied file: only slice evidence exists.
  const finalized = await run.finalize(executionId, true);
  assert.equal(finalized.status, 'failed');
  assert.deepEqual(run.fixture.spy.tails, [
    'aggregateDataset',
    'recoverApplied',
  ]);
  const results = await run.store.readJson(
    resultsPath(run.jobId, executionId),
    1_000_000,
  );
  assert.deepEqual(
    results.success.filter((entry) => 'gone-1' in entry),
    [{ 'gone-1': { removed: true } }],
  );
});

test('R11: a recorded applied outcome never turns a proposal into a removal', async () => {
  const run = await listingScenario({ failAppliedFinal: true });
  // Review round 1, R7 control: the aggregate proposes `gone-1`, but the applied step reports it
  // as unchanged (a newer presence). The failed publication must not restore the proposal.
  run.fixture.definition.handlers.updateEntityCacheAggregate = {
    input: 'aggregateDataset',
    async apply(success) {
      return {
        success: success.map((entry) => ({ [Object.keys(entry)[0]]: {} })),
        failure: [],
      };
    },
  };
  const { executionId } = await run.begin();
  await run.single('listFromApi', executionId);
  for (const batch of (await run.split(executionId)).batches)
    await run.batch('updateEntityCache', executionId, batch);
  await run.single('aggregateDataset', executionId);
  await assert.rejects(
    run.single('updateEntityCacheAggregate', executionId),
    (error) => error instanceof JobStepError && error.statusCode === 503,
  );
  await run.single('updateEntityCacheAggregate', executionId, 1);
  const file = await run.store.readJson(
    batchResultsPath(run.jobId, executionId, 'updateEntityCacheAggregate', 0),
    1_000_000,
  );
  assert.deepEqual(file.success, [{ 'gone-1': {} }]);
});

test('R6: a retry after the terminal round summarizes without reading a page again', async () => {
  const run = await listingScenario();
  const { executionId } = await run.begin();
  const list = run.fixture.definition.handlers.listFromApi;
  const original = list.summary.bind(list);
  let interruptions = 1;
  list.summary = async (context) => {
    if (interruptions > 0) {
      interruptions -= 1;
      throw new Error('summary interrupted');
    }
    return await original(context);
  };
  await assert.rejects(
    run.single('listFromApi', executionId),
    (error) => error instanceof JobStepError && error.statusCode === 503,
  );
  assert.deepEqual(run.fixture.spy.reads, [0, 1]);
  assert.deepEqual(await run.single('listFromApi', executionId), {
    outcome: 'succeeded',
  });
  // The durable last round names itself terminal, so the retry does not read page one again.
  assert.deepEqual(run.fixture.spy.reads, [0, 1]);
  assert.equal(run.database.stateOf(executionId).steps[0].status, 'succeeded');
});

test('R7: a removal that the cache write did not apply is not a final removal', async () => {
  const run = await listingScenario();
  run.fixture.definition.handlers.updateEntityCacheAggregate = {
    input: 'aggregateDataset',
    async apply(success) {
      return {
        success: success.map((entry) => ({ [Object.keys(entry)[0]]: {} })),
        failure: [],
      };
    },
  };
  const { executionId } = await run.begin();
  await run.single('listFromApi', executionId);
  for (const batch of (await run.split(executionId)).batches)
    await run.batch('updateEntityCache', executionId, batch);
  await run.single('aggregateDataset', executionId);
  await run.single('updateEntityCacheAggregate', executionId);
  const finalized = await run.finalize(executionId);
  assert.deepEqual(finalized, {
    status: 'completed',
    successCount: 5,
    failureCount: 0,
  });
  const results = await run.store.readJson(
    resultsPath(run.jobId, executionId),
    1_000_000,
  );
  assert.deepEqual(
    results.success.find((entry) => 'gone-1' in entry),
    { 'gone-1': {} },
  );
});

test('R8: the errors branch records the interrupted batch IDs of the listing plan', async () => {
  const run = await listingScenario();
  const { executionId } = await run.begin();
  await run.single('listFromApi', executionId);
  const split = await run.split(executionId);
  await run.batch('updateEntityCache', executionId, split.batches[0]);
  // Batch 1 fails before it writes its own result file, so only the listing page names its items.
  const finalized = await run.finalize(executionId, true);
  assert.deepEqual(finalized, {
    status: 'failed',
    successCount: 2,
    failureCount: 2,
  });
  const results = await run.store.readJson(
    resultsPath(run.jobId, executionId),
    1_000_000,
  );
  assert.deepEqual(results.failure, [
    { 'page-2-a': { error: 'interrupted' } },
    { 'page-2-b': { error: 'interrupted' } },
  ]);
  assert.deepEqual(
    results.success.map((entry) => Object.keys(entry)[0]),
    ['page-1-a', 'page-1-b'],
  );
});

test('R9: an applied battery change joins the entry of its device and counts once', async () => {
  const run = await listingScenario();
  run.fixture.definition.handlers.updateEntityCacheAggregate = {
    input: 'aggregateDataset',
    async apply() {
      return {
        success: [
          {
            'page-1-a': {
              battery: { status: 'reported', capacityPercent: 40 },
            },
          },
        ],
        failure: [],
      };
    },
  };
  const { executionId } = await run.begin();
  await run.single('listFromApi', executionId);
  for (const batch of (await run.split(executionId)).batches)
    await run.batch('updateEntityCache', executionId, batch);
  await run.single('aggregateDataset', executionId);
  await run.single('updateEntityCacheAggregate', executionId);
  const finalized = await run.finalize(executionId);
  assert.equal(finalized.successCount, 4);
  const results = await run.store.readJson(
    resultsPath(run.jobId, executionId),
    1_000_000,
  );
  const entries = results.success.filter((entry) => 'page-1-a' in entry);
  assert.equal(entries.length, 1);
  assert.deepEqual(entries[0]['page-1-a'], {
    cached: true,
    battery: { status: 'reported', capacityPercent: 40 },
  });
});

/**
 * The verify variant of the echo type: `verifyApiData` follows the data step (slice 6a scope item
 * 1, design 6.2 step 2a). The handler answers what the test asks, so the frame rules show alone.
 */
function verifyType(spy, verify) {
  const base = createEchoJobType(spy);
  return {
    ...base,
    steps: ['updateApiData', 'verifyApiData'],
    resultStep: 'verifyApiData',
    handlers: {
      updateApiData: base.handlers.updateApiData,
      verifyApiData: verify,
    },
  };
}

test('the verify step reads its input, its batch items, and writes its answer', async () => {
  const calls = [];
  const verify = {
    input: 'updateApiData',
    async verify(input, data, context) {
      calls.push({ input, data, step: context.step });
      return input;
    },
  };
  const run = await scenario({
    definition: verifyType({ sent: [], applied: [], roundCalls: 0 }, verify),
    items: [echoItem(1), echoItem(2)],
  });
  const begun = await beginRun(run);
  await splitRun(run, begun.executionId);
  await batchCall(run, begun.executionId, 'updateApiData', 0, 0);
  const answer = await batchCall(run, begun.executionId, 'verifyApiData', 0, 0);
  assert.equal(calls.length, 1);
  // The input file holds the data step answer, in batch item order.
  assert.deepEqual(
    calls[0].input.success.map((item) => Object.keys(item)[0]),
    ['echo-0001', 'echo-0002'],
  );
  // The requested values come from the batch items of the job, not from the input file.
  assert.deepEqual(
    calls[0].data.map((item) => Object.keys(item)[0]),
    ['echo-0001', 'echo-0002'],
  );
  assert.equal(calls[0].step, 'verifyApiData');
  assert.equal(answer.successCount, 2);
  assert.equal(answer.failureCount, 0);
  // The answer is the result step of the type, so finalize reads it.
  const finalized = await finalizeRun(run, begun.executionId);
  assert.equal(finalized.status, 'completed');
  assert.equal(finalized.successCount, 2);
  assert.equal(
    await run.store.exists(resultsPath(run.jobId, begun.executionId)),
    true,
  );
});

test('G5: a verify answer that drops an ID refuses the batch', async () => {
  const verify = {
    input: 'updateApiData',
    async verify(input) {
      return { success: input.success.slice(0, 1), failure: [] };
    },
  };
  const run = await scenario({
    definition: verifyType({ sent: [], applied: [], roundCalls: 0 }, verify),
  });
  const begun = await beginRun(run);
  await splitRun(run, begun.executionId);
  await batchCall(run, begun.executionId, 'updateApiData', 0, 0);
  const refused = await refusal(
    batchCall(run, begun.executionId, 'verifyApiData', 0, 0),
  );
  assert.deepEqual(refused, {
    statusCode: 409,
    code: 'step-output-mismatch',
  });
  assert.equal(
    await run.store.exists(
      batchResultsPath(run.jobId, begun.executionId, 'verifyApiData', 0),
    ),
    false,
  );
});

test('G5: a verify answer that adds an ID refuses the batch', async () => {
  const verify = {
    input: 'updateApiData',
    async verify(input) {
      return {
        success: [...input.success, { 'echo-9999': { value: 'x' } }],
        failure: [],
      };
    },
  };
  const run = await scenario({
    definition: verifyType({ sent: [], applied: [], roundCalls: 0 }, verify),
  });
  const begun = await beginRun(run);
  await splitRun(run, begun.executionId);
  await batchCall(run, begun.executionId, 'updateApiData', 1, 0);
  const refused = await refusal(
    batchCall(run, begun.executionId, 'verifyApiData', 1, 0),
  );
  assert.deepEqual(refused, {
    statusCode: 409,
    code: 'step-output-mismatch',
  });
});

test('a verify step without its input file writes nothing', async () => {
  const calls = [];
  const verify = {
    input: 'updateApiData',
    async verify(input, data) {
      calls.push({ input, data });
      return input;
    },
  };
  const run = await scenario({
    definition: verifyType({ sent: [], applied: [], roundCalls: 0 }, verify),
  });
  const begun = await beginRun(run);
  await splitRun(run, begun.executionId);
  const refused = await refusal(
    batchCall(run, begun.executionId, 'verifyApiData', 1, 0),
  );
  assert.deepEqual(refused, {
    statusCode: 409,
    code: 'step-input-missing',
  });
  assert.equal(run.database.countOf('claim_job_execution_batch'), 0);
  assert.deepEqual(calls, []);
});

test('a recorded verify answer finishes a repeated call without a second handler call', async () => {
  let calls = 0;
  const verify = {
    input: 'updateApiData',
    async verify(input) {
      calls += 1;
      return input;
    },
  };
  const run = await scenario({
    definition: verifyType({ sent: [], applied: [], roundCalls: 0 }, verify),
  });
  const begun = await beginRun(run);
  await splitRun(run, begun.executionId);
  await batchCall(run, begun.executionId, 'updateApiData', 0, 0);
  const first = await batchCall(run, begun.executionId, 'verifyApiData', 0, 0);
  const second = await batchCall(run, begun.executionId, 'verifyApiData', 0, 0);
  // A repeat answers the recorded counts with no second handler call (guard G2).
  assert.equal(first.outcome, 'succeeded');
  assert.deepEqual(second, {
    outcome: 'done',
    successCount: first.successCount,
    failureCount: first.failureCount,
  });
  assert.equal(calls, 1);
});
/**
 * The device family on the frame (review round 3, R7). The two type definitions are production
 * code; the Google reader, the credential, and the publication are doubles. The database is the
 * fake of this file, which answers the two device functions.
 */

/** One device as the reader answers it. */
const deviceOf = (over = {}) => ({
  deviceId: 'dev-1',
  serialNumber: 'SN-1',
  model: 'Chromebook',
  assetTag: null,
  orgUnitPath: '/Schools/A',
  lastContact: null,
  annotatedLocation: null,
  annotatedUser: null,
  notes: null,
  status: 'ACTIVE',
  ...over,
});

/**
 * The Google reader double. A device listed in `unknown` answers a transient part failure, which
 * `classifyWrite` settles `unknown`. `readBack` answers `deviceStates`: `throw` leaves every
 * read-back unsettled; `found` answers the device values.
 */
function deviceReaderOf({
  unknown = [],
  rejected = [],
  rejectionReason = 'badRequest',
  readBack = 'throw',
  beforeSend = null,
} = {}) {
  const calls = [];
  const sent = [];
  return {
    calls,
    sent,
    async patchDevices(credential, customer, writes, signal, options) {
      calls.push({ name: 'patchDevices', writes });
      beforeSend?.();
      await options?.onSend?.(writes.map((write) => write.deviceId));
      sent.push(writes.map((write) => write.deviceId));
      const succeeded = new Map();
      const failed = new Map();
      for (const write of writes) {
        if (unknown.includes(write.deviceId)) {
          failed.set(write.deviceId, {
            kind: 'transient',
            status: 503,
            reason: null,
            attempts: { quota: 0, transient: 1 },
            body: null,
          });
          continue;
        }
        if (rejected.includes(write.deviceId)) {
          failed.set(write.deviceId, {
            kind: 'rejected',
            status: 400,
            reason: rejectionReason,
            attempts: { quota: 0, transient: 0 },
            body: null,
          });
          continue;
        }
        const page = [deviceOf({ deviceId: write.deviceId, ...write.fields })];
        succeeded.set(write.deviceId, page);
        await options?.onResponse?.({
          id: write.deviceId,
          request: { id: write.deviceId },
          attempts: { quota: 0, transient: 0 },
          status: 200,
          outcome: { kind: 'success', page: page[0] },
        });
      }
      return { succeeded, failed };
    },
    async changeDeviceStatus(credential, customer, changes, signal, options) {
      calls.push({ name: 'changeDeviceStatus', changes });
      const parts = changes.map((change, index) => ({
        id: `status:${index}`,
        action: change.action,
        ...(change.deprovisionReason === undefined
          ? {}
          : { deprovisionReason: change.deprovisionReason }),
        deviceIds: [change.deviceId],
      }));
      beforeSend?.();
      await options?.onSend?.(parts);
      sent.push(changes.map((change) => change.deviceId));
      const answers = [];
      for (const change of changes) {
        if (unknown.includes(change.deviceId)) {
          answers.push({
            deviceId: change.deviceId,
            result: {
              deviceId: change.deviceId,
              outcome: 'unknown',
              reason: 'invalid-response',
              googleReason: null,
            },
            failure: null,
          });
          continue;
        }
        if (rejected.includes(change.deviceId)) {
          answers.push({
            deviceId: change.deviceId,
            result: {
              deviceId: change.deviceId,
              outcome: 'failed',
              reason: rejectionReason,
              googleReason: rejectionReason,
            },
            failure: null,
          });
          continue;
        }
        const result = {
          deviceId: change.deviceId,
          outcome: 'succeeded',
          reason: null,
          googleReason: null,
        };
        answers.push({ deviceId: change.deviceId, result, failure: null });
        await options?.onResponse?.({
          id: change.deviceId,
          request: { id: change.deviceId },
          attempts: { quota: 0, transient: 0 },
          status: 200,
          outcome: { kind: 'success', page: [result] },
        });
      }
      return { answers, parts };
    },
    async deviceStates(credential, customer, ids) {
      calls.push({ name: 'deviceStates', ids });
      if (readBack === 'throw') throw new Error('the read-back did not answer');
      return ids.map((id) => ({
        deviceId: id,
        status: 'found',
        device: deviceOf({ deviceId: id, notes: 'Second note' }),
      }));
    },
  };
}

/**
 * One device job on the frame. The fake database answers the two device functions, and the type
 * definitions are the production `deviceJobTypes` with doubles. `sleep` decides whether the
 * verification wait answers.
 */
async function deviceScenario(over = {}) {
  const type = over.type ?? 'deviceUpdate';
  const jobId = randomUUID();
  const customerId = 'C0stepfixture01';
  const correlationId = randomUUID();
  const batchSize = over.batchSize ?? 10;
  const action =
    over.action ?? (type === 'deviceUpdate' ? 'annotated-location' : 'disable');
  const items =
    over.items ??
    (type === 'deviceUpdate'
      ? [
          { 'dev-1': { notes: { before: null, requested: 'New note' } } },
          { 'dev-2': { notes: { before: null, requested: 'Second note' } } },
        ]
      : [
          { 'dev-1': { status: { before: 'ACTIVE' } } },
          { 'dev-2': { status: { before: 'ACTIVE' } } },
        ]);
  const options =
    type === 'deviceUpdate'
      ? {
          action,
          actionVersion: 1,
          changes: [{ field: 'notes', mode: 'set', value: 'New note' }],
          roundSize: 250,
        }
      : { action, deprovisionReason: null, roundSize: 250 };
  const reader = over.readerDirect ?? deviceReaderOf(over.reader);
  const dependencies = {
    database: null,
    credential: {
      open: () => ({ subject: 'admin@example.org', accessToken: 'token' }),
    },
    reader,
    publication: {
      remove: async () => undefined,
      increment: async () => undefined,
      publish: async () => undefined,
    },
    now: () => new Date('2026-12-12T10:00:00.000Z'),
    sleep: over.sleep ?? (async () => true),
  };
  const definitions = deviceJobTypes(dependencies);
  const run = await scenario({
    jobId,
    type,
    items,
    batchSize,
    config: {
      type,
      createdBy: 'device-fixture',
      createdOn: '2026-12-12T09:59:00.000Z',
      options,
      data: { devices: items },
      jobId,
      customerId,
      batchSize,
      correlationId,
    },
    types: new Map(definitions.map((entry) => [entry.type, entry])),
    now: () => new Date('2026-12-12T10:00:00.000Z'),
  });
  dependencies.database = run.database;
  return { ...run, reader };
}

const resultsOf = (run, executionId) =>
  run.store.readJson(resultsPath(run.jobId, executionId), 1_000_000);

/** One Google failure body in the standard error shape. */
function googleFailure(status, reason) {
  return {
    error: {
      code: status,
      message: reason,
      errors: [{ domain: 'global', reason, message: reason }],
    },
  };
}

/** The production device reader over the fake Google transport and the virtual clock. */
function productionDeviceReader(google, clock) {
  class ProductionBatch extends GoogleBatchService {
    constructor() {
      super({ sleep: clock.sleep, now: clock.now, random: clock.random });
    }

    execute(call) {
      return super.execute({ ...call, getClient: google.getClient });
    }
  }
  return new GoogleDeviceReader({ batch: new ProductionBatch() });
}

/** The number of multipart envelopes of one HTTP method that the fake Google received. */
function envelopesOf(google, method) {
  return google.sent.filter((parts) =>
    parts.some((part) => part.method === method),
  ).length;
}

/** The failure code of every failure entry, keyed by device ID. */
function failureCodesOf(file) {
  return Object.fromEntries(
    file.failure.map((entry) => {
      const id = Object.keys(entry)[0];
      return [id, entry[id].error];
    }),
  );
}

test('cancel before send: a device update or status job cancelled before its request sends nothing', async () => {
  for (const type of ['deviceUpdate', 'deviceStatus']) {
    const holder = {};
    const run = await deviceScenario({
      type,
      reader: { beforeSend: () => run.database.cancel(holder.executionId) },
    });
    const begun = await beginRun(run);
    const executionId = begun.executionId;
    holder.executionId = executionId;
    await splitRun(run, executionId);
    assert.deepEqual(await batchCall(run, executionId, 'updateApiData', 0, 0), {
      outcome: 'cancelled',
      successCount: 0,
      failureCount: 2,
    });
    assert.deepEqual(
      run.reader.sent,
      [],
      'no request reached the Google reader',
    );
    const file = await run.store.readJson(
      batchResultsPath(run.jobId, executionId, 'updateApiData', 0),
      1_000_000,
    );
    assert.deepEqual(file.failure, [
      { 'dev-1': { error: 'cancelled' } },
      { 'dev-2': { error: 'cancelled' } },
    ]);
    assert.equal(run.database.stateOf(executionId).cancelRequested, true);
  }
});

test('cancel before send: an earlier device answer stays while the next send is cancelled', async () => {
  for (const type of ['deviceUpdate', 'deviceStatus']) {
    const run = await deviceScenario({ type });
    const sent = [];
    const holder = {};
    if (type === 'deviceUpdate') {
      run.reader.patchDevices = async (
        credential,
        customer,
        writes,
        signal,
        options,
      ) => {
        const first = writes.slice(0, 1);
        const rest = writes.slice(1);
        await options?.onSend?.(first.map((write) => write.deviceId));
        const observed = deviceOf({
          deviceId: first[0].deviceId,
          notes: first[0].fields.notes,
        });
        await options?.onResponse?.({
          id: first[0].deviceId,
          request: { id: first[0].deviceId },
          attempts: { quota: 0, transient: 0 },
          status: 200,
          outcome: { kind: 'success', page: observed },
        });
        sent.push(first.map((write) => write.deviceId));
        run.database.cancel(holder.executionId);
        await options?.onSend?.(rest.map((write) => write.deviceId));
        sent.push(rest.map((write) => write.deviceId));
        return { succeeded: new Map(), failed: new Map() };
      };
    } else {
      run.reader.changeDeviceStatus = async (
        credential,
        customer,
        changes,
        signal,
        options,
      ) => {
        const first = changes.slice(0, 1);
        const rest = changes.slice(1);
        const firstPart = {
          id: 'status:0',
          action: first[0].action,
          deviceIds: [first[0].deviceId],
        };
        await options?.onSend?.([firstPart]);
        const result = {
          deviceId: first[0].deviceId,
          outcome: 'succeeded',
          reason: null,
          googleReason: null,
        };
        await options?.onResponse?.({
          id: firstPart.id,
          request: { id: firstPart.id },
          attempts: { quota: 0, transient: 0 },
          status: 200,
          outcome: { kind: 'success', page: [result] },
        });
        sent.push(first.map((change) => change.deviceId));
        run.database.cancel(holder.executionId);
        const secondPart = {
          id: 'status:1',
          action: rest[0].action,
          deviceIds: rest.map((change) => change.deviceId),
        };
        await options?.onSend?.([secondPart]);
        sent.push(rest.map((change) => change.deviceId));
        return { answers: [], parts: [firstPart, secondPart] };
      };
    }
    const begun = await beginRun(run);
    const executionId = begun.executionId;
    holder.executionId = executionId;
    await splitRun(run, executionId);
    assert.deepEqual(
      await batchCall(run, executionId, 'updateApiData', 0, 0),
      { outcome: 'cancelled', successCount: 1, failureCount: 1 },
      `${type} keeps the answered item`,
    );
    assert.deepEqual(sent, [['dev-1']], 'only the first request left');
    const file = await run.store.readJson(
      batchResultsPath(run.jobId, executionId, 'updateApiData', 0),
      1_000_000,
    );
    assert.deepEqual(
      file.success,
      type === 'deviceUpdate'
        ? [
            {
              'dev-1': {
                notes: 'New note',
                observedAt: '2026-12-12T10:00:00.000Z',
              },
            },
          ]
        : [
            {
              'dev-1': {
                status: 'DISABLED',
                observedAt: '2026-12-12T10:00:00.000Z',
              },
            },
          ],
    );
    assert.deepEqual(file.failure, [{ 'dev-2': { error: 'cancelled' } }]);
  }
});

test('send admission: device update and status requests record under the send transaction', async () => {
  for (const type of ['deviceUpdate', 'deviceStatus']) {
    const run = await deviceScenario({ type });
    const { executionId } = await beginRun(run);
    await splitRun(run, executionId);
    assert.equal(
      (await batchCall(run, executionId, 'updateApiData', 0, 0)).outcome,
      'succeeded',
    );
    const admissions = run.database.calls.filter(
      (call) => call.name === 'begin_job_execution_send',
    );
    const admissionIndex = run.database.calls.findIndex(
      (call) => call.name === 'begin_job_execution_send',
    );
    assert.notEqual(admissionIndex, -1, `${type} admits its send once`);
    assert.equal(admissions.length, 1, `${type} admits its send once`);
    assert.equal(
      run.database.calls[admissionIndex].inTransaction,
      true,
      `${type} admits in its transaction`,
    );
    assert.equal(run.database.calls[admissionIndex].values[1], executionId);
    assert.equal(run.database.calls[admissionIndex].values[4], 0);
    const claims = run.database.calls
      .slice(0, admissionIndex)
      .filter(
        (call) =>
          call.name === 'claim_job_execution_batch' && call.inTransaction,
      );
    assert.equal(claims.length, 1, `${type} holds the claim lock at the send`);
    assert.equal(
      run.database.batchOf(executionId, 'updateApiData', 0).sendCount,
      1,
    );
  }
});

test('R3: a device update gate read fault keeps confirmed answers and finishes after a cancelled retry', async () => {
  // Review round 3 R3. The first envelope answered one success and one definite refusal; the
  // quota retry of the third item failed its send admission. The cancelled retry must keep the
  // recorded answers, settle the unresolved send unknown, and finish through verification,
  // cache, and finalization.
  const google = fakeGoogle((part, round) => {
    if (part.method === 'GET')
      return { status: 404, body: googleFailure(404, 'notFound') };
    if (part.key === 'dev-1')
      return {
        status: 200,
        body: {
          deviceId: 'dev-1',
          orgUnitPath: '/School A',
          notes: 'New note',
        },
      };
    if (part.key === 'dev-2')
      return { status: 404, body: googleFailure(404, 'notFound') };
    if (round === 0)
      return {
        status: 429,
        headers: { 'retry-after': '1' },
        body: googleFailure(429, 'rateLimitExceeded'),
      };
    return {
      status: 200,
      body: { deviceId: 'dev-3', orgUnitPath: '/School A', notes: 'New note' },
    };
  });
  const run = await deviceScenario({
    type: 'deviceUpdate',
    readerDirect: productionDeviceReader(google, testClock()),
    items: [
      { 'dev-1': { notes: { before: null, requested: 'New note' } } },
      { 'dev-2': { notes: { before: null, requested: 'New note' } } },
      { 'dev-3': { notes: { before: null, requested: 'New note' } } },
    ],
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  const originalQuery = run.database.query.bind(run.database);
  let admissions = 0;
  run.database.query = async (text, values) => {
    if (text.includes('cc.begin_job_execution_send')) {
      admissions += 1;
      if (admissions === 2) throw new Error('database-unavailable');
    }
    return await originalQuery(text, values);
  };
  assert.deepEqual(
    await refusal(batchCall(run, executionId, 'updateApiData', 0, 0)),
    { statusCode: 503, code: 'job-step-unavailable' },
  );
  assert.equal(admissions, 2, 'the second envelope failed before admission');
  assert.equal(
    envelopesOf(google, 'PATCH'),
    1,
    'one envelope left before the fault',
  );
  run.database.cancel(executionId);
  run.database.query = originalQuery;
  assert.deepEqual(await batchCall(run, executionId, 'updateApiData', 0, 0), {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 2,
  });
  assert.equal(
    envelopesOf(google, 'PATCH'),
    1,
    'the cancelled retry sent no second envelope',
  );
  const written = await run.store.readJson(
    batchResultsPath(run.jobId, executionId, 'updateApiData', 0),
    1_000_000,
  );
  assert.deepEqual(written.success, [
    {
      'dev-1': {
        notes: 'New note',
        observedAt: '2026-12-12T10:00:00.000Z',
      },
    },
  ]);
  assert.deepEqual(failureCodesOf(written), {
    'dev-2': 'not-found',
    'dev-3': 'unknown',
  });
  assert.deepEqual(await batchCall(run, executionId, 'verifyApiData', 0, 0), {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 2,
  });
  assert.deepEqual(
    google.sent
      .flat()
      .filter((part) => part.method === 'GET')
      .map((part) => part.key),
    ['dev-3'],
    'verification read back only the unresolved item',
  );
  assert.deepEqual(
    await batchCall(run, executionId, 'updateEntityCache', 0, 0),
    {
      outcome: 'succeeded',
      successCount: 1,
      failureCount: 2,
    },
  );
  assert.deepEqual(await finalizeRun(run, executionId), {
    status: 'completed-with-errors',
    successCount: 1,
    failureCount: 2,
  });
});

test('R3: a device status gate read fault keeps fifty answers and finishes after a cancelled retry', async () => {
  // Review round 3 R3. The first envelope holds two status parts: one answers 49 successes and
  // one definite refusal, the other answers quota. The retry failed its send admission. The
  // cancelled retry must keep the 50 recorded answers and read back the one unresolved send.
  const ids = Array.from(
    { length: 51 },
    (_, index) => `dev-${String(index + 1).padStart(2, '0')}`,
  );
  const google = fakeGoogle((part) => {
    if (part.method === 'GET')
      return {
        status: 200,
        body: {
          deviceId: part.key,
          orgUnitPath: '/School A',
          status: 'DISABLED',
        },
      };
    const deviceIds = part.body.deviceIds;
    if (deviceIds.length === 50)
      return {
        status: 200,
        body: {
          changeChromeOsDeviceStatusResults: deviceIds.map((deviceId, index) =>
            index === 49
              ? { deviceId, error: { code: 5, message: 'NotFound' } }
              : { deviceId, response: {} },
          ),
        },
      };
    return {
      status: 429,
      headers: { 'retry-after': '1' },
      body: googleFailure(429, 'rateLimitExceeded'),
    };
  });
  const run = await deviceScenario({
    type: 'deviceStatus',
    readerDirect: productionDeviceReader(google, testClock()),
    items: ids.map((id) => ({ [id]: { status: { before: 'ACTIVE' } } })),
    batchSize: 51,
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  const originalQuery = run.database.query.bind(run.database);
  let admissions = 0;
  run.database.query = async (text, values) => {
    if (text.includes('cc.begin_job_execution_send')) {
      admissions += 1;
      if (admissions === 2) throw new Error('database-unavailable');
    }
    return await originalQuery(text, values);
  };
  assert.deepEqual(
    await refusal(batchCall(run, executionId, 'updateApiData', 0, 0)),
    { statusCode: 503, code: 'job-step-unavailable' },
  );
  assert.equal(admissions, 2, 'the retry envelope failed before admission');
  assert.equal(
    envelopesOf(google, 'POST'),
    1,
    'one envelope left before the fault',
  );
  run.database.cancel(executionId);
  run.database.query = originalQuery;
  assert.deepEqual(await batchCall(run, executionId, 'updateApiData', 0, 0), {
    outcome: 'succeeded',
    successCount: 49,
    failureCount: 2,
  });
  assert.equal(
    envelopesOf(google, 'POST'),
    1,
    'the cancelled retry sent no second envelope',
  );
  const written = await run.store.readJson(
    batchResultsPath(run.jobId, executionId, 'updateApiData', 0),
    1_000_000,
  );
  assert.equal(written.success.length, 49);
  assert.deepEqual(failureCodesOf(written), {
    'dev-50': 'not-found',
    'dev-51': 'unknown',
  });
  assert.deepEqual(await batchCall(run, executionId, 'verifyApiData', 0, 0), {
    outcome: 'succeeded',
    successCount: 50,
    failureCount: 1,
  });
  assert.deepEqual(
    google.sent
      .flat()
      .filter((part) => part.method === 'GET')
      .map((part) => part.key),
    ['dev-51'],
    'verification read back only the unresolved item',
  );
  assert.deepEqual(
    await batchCall(run, executionId, 'updateEntityCache', 0, 0),
    {
      outcome: 'succeeded',
      successCount: 50,
      failureCount: 1,
    },
  );
  assert.deepEqual(await finalizeRun(run, executionId), {
    status: 'completed-with-errors',
    successCount: 50,
    failureCount: 1,
  });
});

test('R1: a cancelled higher-attempt device update keeps the earlier send unknown and verifies it', async () => {
  // Review R1 of t_8fe52097. Attempt 0 sent dev-3 and failed admission before its quota retry.
  // The cancelled retry runs at attempt 1. The earlier send stays uncertainty evidence: dev-3
  // stays unknown instead of cancelled, and verification reads back only dev-3.
  const google = fakeGoogle((part, round) => {
    if (part.method === 'GET')
      return { status: 404, body: googleFailure(404, 'notFound') };
    if (part.key === 'dev-1')
      return {
        status: 200,
        body: {
          deviceId: 'dev-1',
          orgUnitPath: '/School A',
          notes: 'New note',
        },
      };
    if (part.key === 'dev-2')
      return { status: 404, body: googleFailure(404, 'notFound') };
    if (round === 0)
      return {
        status: 429,
        headers: { 'retry-after': '1' },
        body: googleFailure(429, 'rateLimitExceeded'),
      };
    return {
      status: 200,
      body: { deviceId: 'dev-3', orgUnitPath: '/School A', notes: 'New note' },
    };
  });
  const run = await deviceScenario({
    type: 'deviceUpdate',
    readerDirect: productionDeviceReader(google, testClock()),
    items: [
      { 'dev-1': { notes: { before: null, requested: 'New note' } } },
      { 'dev-2': { notes: { before: null, requested: 'New note' } } },
      { 'dev-3': { notes: { before: null, requested: 'New note' } } },
    ],
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  const originalQuery = run.database.query.bind(run.database);
  let admissions = 0;
  run.database.query = async (text, values) => {
    if (text.includes('cc.begin_job_execution_send')) {
      admissions += 1;
      if (admissions === 2) throw new Error('database-unavailable');
    }
    return await originalQuery(text, values);
  };
  assert.deepEqual(
    await refusal(batchCall(run, executionId, 'updateApiData', 0, 0)),
    { statusCode: 503, code: 'job-step-unavailable' },
  );
  assert.equal(admissions, 2, 'the second envelope failed before admission');
  assert.equal(
    envelopesOf(google, 'PATCH'),
    1,
    'one envelope left before the fault',
  );
  run.database.cancel(executionId);
  run.database.query = originalQuery;
  assert.deepEqual(await batchCall(run, executionId, 'updateApiData', 0, 1), {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 2,
  });
  assert.equal(
    envelopesOf(google, 'PATCH'),
    1,
    'the cancelled higher attempt sent no second envelope',
  );
  const written = await run.store.readJson(
    batchResultsPath(run.jobId, executionId, 'updateApiData', 0),
    1_000_000,
  );
  assert.deepEqual(written.success, [
    {
      'dev-1': {
        notes: 'New note',
        observedAt: '2026-12-12T10:00:00.000Z',
      },
    },
  ]);
  assert.deepEqual(failureCodesOf(written), {
    'dev-2': 'not-found',
    'dev-3': 'unknown',
  });
  assert.deepEqual(await batchCall(run, executionId, 'verifyApiData', 0, 0), {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 2,
  });
  assert.deepEqual(
    google.sent
      .flat()
      .filter((part) => part.method === 'GET')
      .map((part) => part.key),
    ['dev-3'],
    'verification read back only the unresolved item',
  );
  assert.deepEqual(
    await batchCall(run, executionId, 'updateEntityCache', 0, 0),
    {
      outcome: 'succeeded',
      successCount: 1,
      failureCount: 2,
    },
  );
  assert.deepEqual(await finalizeRun(run, executionId), {
    status: 'completed-with-errors',
    successCount: 1,
    failureCount: 2,
  });
});

test('R1: a cancelled higher-attempt device status keeps the earlier send unknown and verifies it', async () => {
  const ids = Array.from(
    { length: 51 },
    (_, index) => `dev-${String(index + 1).padStart(2, '0')}`,
  );
  const google = fakeGoogle((part) => {
    if (part.method === 'GET')
      return {
        status: 200,
        body: {
          deviceId: part.key,
          orgUnitPath: '/School A',
          status: 'DISABLED',
        },
      };
    const deviceIds = part.body.deviceIds;
    if (deviceIds.length === 50)
      return {
        status: 200,
        body: {
          changeChromeOsDeviceStatusResults: deviceIds.map((deviceId, index) =>
            index === 49
              ? { deviceId, error: { code: 5, message: 'NotFound' } }
              : { deviceId, response: {} },
          ),
        },
      };
    return {
      status: 429,
      headers: { 'retry-after': '1' },
      body: googleFailure(429, 'rateLimitExceeded'),
    };
  });
  const run = await deviceScenario({
    type: 'deviceStatus',
    readerDirect: productionDeviceReader(google, testClock()),
    items: ids.map((id) => ({ [id]: { status: { before: 'ACTIVE' } } })),
    batchSize: 51,
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  const originalQuery = run.database.query.bind(run.database);
  let admissions = 0;
  run.database.query = async (text, values) => {
    if (text.includes('cc.begin_job_execution_send')) {
      admissions += 1;
      if (admissions === 2) throw new Error('database-unavailable');
    }
    return await originalQuery(text, values);
  };
  assert.deepEqual(
    await refusal(batchCall(run, executionId, 'updateApiData', 0, 0)),
    { statusCode: 503, code: 'job-step-unavailable' },
  );
  assert.equal(admissions, 2, 'the retry envelope failed before admission');
  assert.equal(
    envelopesOf(google, 'POST'),
    1,
    'one envelope left before the fault',
  );
  run.database.cancel(executionId);
  run.database.query = originalQuery;
  assert.deepEqual(await batchCall(run, executionId, 'updateApiData', 0, 1), {
    outcome: 'succeeded',
    successCount: 49,
    failureCount: 2,
  });
  assert.equal(
    envelopesOf(google, 'POST'),
    1,
    'the cancelled higher attempt sent no second envelope',
  );
  const written = await run.store.readJson(
    batchResultsPath(run.jobId, executionId, 'updateApiData', 0),
    1_000_000,
  );
  assert.equal(written.success.length, 49);
  assert.deepEqual(failureCodesOf(written), {
    'dev-50': 'not-found',
    'dev-51': 'unknown',
  });
  assert.deepEqual(await batchCall(run, executionId, 'verifyApiData', 0, 0), {
    outcome: 'succeeded',
    successCount: 50,
    failureCount: 1,
  });
  assert.deepEqual(
    google.sent
      .flat()
      .filter((part) => part.method === 'GET')
      .map((part) => part.key),
    ['dev-51'],
    'verification read back only the unresolved item',
  );
  assert.deepEqual(
    await batchCall(run, executionId, 'updateEntityCache', 0, 0),
    {
      outcome: 'succeeded',
      successCount: 50,
      failureCount: 1,
    },
  );
  assert.deepEqual(await finalizeRun(run, executionId), {
    status: 'completed-with-errors',
    successCount: 50,
    failureCount: 1,
  });
});

test('R1: a cancelled higher-attempt round keeps a sent item unknown and cancels the unsent item', async () => {
  for (const type of ['deviceUpdate', 'deviceStatus']) {
    const run = await deviceScenario({ type });
    let calls = 0;
    if (type === 'deviceUpdate') {
      const send = run.reader.patchDevices.bind(run.reader);
      run.reader.patchDevices = async (
        credential,
        customer,
        writes,
        signal,
        options,
      ) => {
        calls += 1;
        if (calls > 1)
          return await send(credential, customer, writes, signal, options);
        await options?.onSend?.([writes[0].deviceId]);
        throw new Error('the worker stopped after the first send');
      };
    } else {
      const send = run.reader.changeDeviceStatus.bind(run.reader);
      run.reader.changeDeviceStatus = async (
        credential,
        customer,
        changes,
        signal,
        options,
      ) => {
        calls += 1;
        if (calls > 1)
          return await send(credential, customer, changes, signal, options);
        await options?.onSend?.([
          {
            id: 'status:0',
            action: changes[0].action,
            deviceIds: [changes[0].deviceId],
          },
        ]);
        throw new Error('the worker stopped after the first send');
      };
    }
    const { executionId } = await beginRun(run);
    await splitRun(run, executionId);
    assert.deepEqual(
      await refusal(batchCall(run, executionId, 'updateApiData', 0, 0)),
      { statusCode: 503, code: 'job-step-unavailable' },
    );
    assert.equal(calls, 1, 'one send reached the reader');
    run.database.cancel(executionId);
    assert.deepEqual(await batchCall(run, executionId, 'updateApiData', 0, 1), {
      outcome: 'cancelled',
      successCount: 0,
      failureCount: 2,
    });
    assert.equal(calls, 1, 'the cancelled higher attempt sent no request');
    const written = await run.store.readJson(
      batchResultsPath(run.jobId, executionId, 'updateApiData', 0),
      1_000_000,
    );
    assert.deepEqual(failureCodesOf(written), {
      'dev-1': 'unknown',
      'dev-2': 'cancelled',
    });
  }
});

test('R3 control: a production device update reader finishes its retry and keeps answers on cancel', async () => {
  const items = [
    { 'dev-1': { notes: { before: null, requested: 'New note' } } },
    { 'dev-2': { notes: { before: null, requested: 'New note' } } },
    { 'dev-3': { notes: { before: null, requested: 'New note' } } },
  ];
  const answers = (part, round) => {
    if (part.key === 'dev-1')
      return {
        status: 200,
        body: {
          deviceId: 'dev-1',
          orgUnitPath: '/School A',
          notes: 'New note',
        },
      };
    if (part.key === 'dev-2')
      return { status: 404, body: googleFailure(404, 'notFound') };
    if (round === 0)
      return {
        status: 429,
        headers: { 'retry-after': '1' },
        body: googleFailure(429, 'rateLimitExceeded'),
      };
    return {
      status: 200,
      body: { deviceId: 'dev-3', orgUnitPath: '/School A', notes: 'New note' },
    };
  };
  const controlGoogle = fakeGoogle(answers);
  const control = await deviceScenario({
    type: 'deviceUpdate',
    readerDirect: productionDeviceReader(controlGoogle, testClock()),
    items,
  });
  const first = await beginRun(control);
  await splitRun(control, first.executionId);
  assert.deepEqual(
    await batchCall(control, first.executionId, 'updateApiData', 0, 0),
    { outcome: 'succeeded', successCount: 2, failureCount: 1 },
  );
  assert.equal(
    envelopesOf(controlGoogle, 'PATCH'),
    2,
    'the quota answer retried once',
  );
  const controlFile = await control.store.readJson(
    batchResultsPath(control.jobId, first.executionId, 'updateApiData', 0),
    1_000_000,
  );
  assert.deepEqual(failureCodesOf(controlFile), { 'dev-2': 'not-found' });
  assert.deepEqual(
    controlFile.success.map((entry) => Object.keys(entry)[0]).sort(),
    ['dev-1', 'dev-3'],
  );

  const holder = {};
  const cancelGoogle = fakeGoogle((part, round) => {
    if (part.key === 'dev-3' && round === 0)
      holder.run.database.cancel(holder.executionId);
    return answers(part, round);
  });
  const cancelled = await deviceScenario({
    type: 'deviceUpdate',
    readerDirect: productionDeviceReader(cancelGoogle, testClock()),
    items,
  });
  holder.run = cancelled;
  const second = await beginRun(cancelled);
  holder.executionId = second.executionId;
  await splitRun(cancelled, second.executionId);
  assert.deepEqual(
    await batchCall(cancelled, second.executionId, 'updateApiData', 0, 0),
    { outcome: 'succeeded', successCount: 1, failureCount: 2 },
  );
  assert.equal(
    envelopesOf(cancelGoogle, 'PATCH'),
    1,
    'the cancel before the sibling retry sent no second envelope',
  );
  const cancelledFile = await cancelled.store.readJson(
    batchResultsPath(cancelled.jobId, second.executionId, 'updateApiData', 0),
    1_000_000,
  );
  assert.deepEqual(failureCodesOf(cancelledFile), {
    'dev-2': 'not-found',
    'dev-3': 'unknown',
  });
});

test('R3 control: a production device status reader finishes its retry and keeps answers on cancel', async () => {
  const ids = Array.from(
    { length: 51 },
    (_, index) => `dev-${String(index + 1).padStart(2, '0')}`,
  );
  const items = ids.map((id) => ({ [id]: { status: { before: 'ACTIVE' } } }));
  const answers = (part, round) => {
    if (part.method === 'GET')
      return {
        status: 200,
        body: {
          deviceId: part.key,
          orgUnitPath: '/School A',
          status: 'DISABLED',
        },
      };
    const deviceIds = part.body.deviceIds;
    if (deviceIds.length === 50)
      return {
        status: 200,
        body: {
          changeChromeOsDeviceStatusResults: deviceIds.map((deviceId, index) =>
            index === 49
              ? { deviceId, error: { code: 5, message: 'NotFound' } }
              : { deviceId, response: {} },
          ),
        },
      };
    if (round === 0)
      return {
        status: 429,
        headers: { 'retry-after': '1' },
        body: googleFailure(429, 'rateLimitExceeded'),
      };
    return {
      status: 200,
      body: {
        changeChromeOsDeviceStatusResults: deviceIds.map((deviceId) => ({
          deviceId,
          response: {},
        })),
      },
    };
  };
  const controlGoogle = fakeGoogle(answers);
  const control = await deviceScenario({
    type: 'deviceStatus',
    readerDirect: productionDeviceReader(controlGoogle, testClock()),
    items,
    batchSize: 51,
  });
  const first = await beginRun(control);
  await splitRun(control, first.executionId);
  assert.deepEqual(
    await batchCall(control, first.executionId, 'updateApiData', 0, 0),
    { outcome: 'succeeded', successCount: 50, failureCount: 1 },
  );
  assert.equal(
    envelopesOf(controlGoogle, 'POST'),
    2,
    'the quota answer retried once',
  );
  const controlFile = await control.store.readJson(
    batchResultsPath(control.jobId, first.executionId, 'updateApiData', 0),
    1_000_000,
  );
  assert.deepEqual(failureCodesOf(controlFile), { 'dev-50': 'not-found' });

  const holder = {};
  const cancelGoogle = fakeGoogle((part, round) => {
    if (
      part.method === 'POST' &&
      part.body.deviceIds.length === 1 &&
      round === 0
    )
      holder.run.database.cancel(holder.executionId);
    return answers(part, round);
  });
  const cancelled = await deviceScenario({
    type: 'deviceStatus',
    readerDirect: productionDeviceReader(cancelGoogle, testClock()),
    items,
    batchSize: 51,
  });
  holder.run = cancelled;
  const second = await beginRun(cancelled);
  holder.executionId = second.executionId;
  await splitRun(cancelled, second.executionId);
  assert.deepEqual(
    await batchCall(cancelled, second.executionId, 'updateApiData', 0, 0),
    { outcome: 'succeeded', successCount: 49, failureCount: 2 },
  );
  assert.equal(
    envelopesOf(cancelGoogle, 'POST'),
    1,
    'the cancel before the sibling retry sent no second envelope',
  );
  const cancelledFile = await cancelled.store.readJson(
    batchResultsPath(cancelled.jobId, second.executionId, 'updateApiData', 0),
    1_000_000,
  );
  assert.deepEqual(failureCodesOf(cancelledFile), {
    'dev-50': 'not-found',
    'dev-51': 'unknown',
  });
});

test('R7: finalization keeps the recorded write outcomes when verification wrote no file', async () => {
  // Review round 3 R7. The write settled one success and one unknown, then the read-back wait
  // refused. The errors branch must keep the confirmed success and the unknown outcome; the old
  // summary relabelled both `interrupted`.
  for (const type of ['deviceUpdate', 'deviceStatus']) {
    const run = await deviceScenario({
      type,
      reader: { unknown: ['dev-2'] },
      sleep: async () => false,
    });
    const begun = await beginRun(run);
    await splitRun(run, begun.executionId);
    const wrote = await batchCall(
      run,
      begun.executionId,
      'updateApiData',
      0,
      0,
    );
    assert.equal(wrote.outcome, 'succeeded');
    const verifyResult = batchResultsPath(
      run.jobId,
      begun.executionId,
      'verifyApiData',
      0,
    );
    const refused = await refusal(
      batchCall(run, begun.executionId, 'verifyApiData', 0, 0),
    );
    assert.deepEqual(refused, {
      statusCode: 503,
      code: 'job-step-unavailable',
    });
    assert.equal(await run.store.exists(verifyResult), false);
    const finalized = await finalizeRun(run, begun.executionId, true);
    // The errors branch records the execution `failed` (slice 4); the entries below are the
    // recorded write outcomes, not `interrupted`.
    assert.deepEqual(finalized, {
      status: 'failed',
      successCount: 1,
      failureCount: 1,
    });
    const file = await resultsOf(run, begun.executionId);
    if (type === 'deviceUpdate') {
      assert.deepEqual(file.success, [
        {
          'dev-1': {
            notes: 'New note',
            observedAt: '2026-12-12T10:00:00.000Z',
          },
        },
      ]);
      assert.deepEqual(file.failure, [
        {
          'dev-2': { error: 'unknown', googleStatus: 503, googleReason: null },
        },
      ]);
    } else {
      assert.deepEqual(file.success, [
        {
          'dev-1': {
            status: 'DISABLED',
            observedAt: '2026-12-12T10:00:00.000Z',
          },
        },
      ]);
      assert.deepEqual(file.failure, [
        {
          'dev-2': { error: 'unknown', googleStatus: null, googleReason: null },
        },
      ]);
    }
  }
});

test('S7/S8: a takeover attempt sends the device write that a lost attempt journaled', async () => {
  for (const type of ['deviceUpdate', 'deviceStatus']) {
    const run = await deviceScenario({ type });
    let lost = true;
    if (type === 'deviceUpdate') {
      const send = run.reader.patchDevices;
      run.reader.patchDevices = async (
        credential,
        customer,
        writes,
        signal,
        options,
      ) => {
        if (!lost)
          return await send(credential, customer, writes, signal, options);
        lost = false;
        await options?.onSend?.(writes.map((write) => write.deviceId));
        throw new Error('the worker stopped after the send left');
      };
    } else {
      const send = run.reader.changeDeviceStatus;
      run.reader.changeDeviceStatus = async (
        credential,
        customer,
        changes,
        signal,
        options,
      ) => {
        if (!lost)
          return await send(credential, customer, changes, signal, options);
        lost = false;
        const parts = changes.map((change, index) => ({
          id: `status:${index}`,
          action: change.action,
          ...(change.deprovisionReason === undefined
            ? {}
            : { deprovisionReason: change.deprovisionReason }),
          deviceIds: [change.deviceId],
        }));
        await options?.onSend?.(parts);
        throw new Error('the worker stopped after the send left');
      };
    }
    const begun = await beginRun(run);
    const executionId = begun.executionId;
    await splitRun(run, executionId);
    assert.deepEqual(
      await refusal(batchCall(run, executionId, 'updateApiData', 0, 0)),
      { statusCode: 503, code: 'job-step-unavailable' },
    );
    assert.deepEqual(run.reader.sent, [], 'the lost attempt sent nothing');
    // The next attempt takes the batch over. It sends the items that only attempt 0 journaled.
    assert.deepEqual(await batchCall(run, executionId, 'updateApiData', 0, 1), {
      outcome: 'succeeded',
      successCount: 2,
      failureCount: 0,
    });
    assert.deepEqual(run.reader.sent, [['dev-1', 'dev-2']]);
    const journal = [];
    for (let round = 2; ; round += 1) {
      const path = batchResultsRoundPath(
        run.jobId,
        executionId,
        'updateApiData',
        0,
        round,
      );
      if (!(await run.store.exists(path))) break;
      journal.push(await run.store.readJson(path, 1_000_000));
    }
    assert.deepEqual(
      journal
        .filter((one) => one.sent !== undefined)
        .map((one) => one.attempt ?? 0),
      [0, 1],
    );
  }
});

test('S8: a held device attempt answers after takeover and keeps its late journal answers', async () => {
  const run = await deviceScenario({ type: 'deviceUpdate' });
  let reached;
  const held = new Promise((resolve) => (reached = resolve));
  let release;
  const hold = new Promise((resolve) => (release = resolve));
  const send = run.reader.patchDevices;
  let first = true;
  run.reader.patchDevices = async (
    credential,
    customer,
    writes,
    signal,
    options,
  ) => {
    if (!first)
      return await send(credential, customer, writes, signal, options);
    first = false;
    await options?.onSend?.(writes.map((write) => write.deviceId));
    reached();
    await hold;
    const succeeded = new Map();
    for (const write of writes) {
      const page = deviceOf({ deviceId: write.deviceId, ...write.fields });
      succeeded.set(write.deviceId, [page]);
      await options?.onResponse?.({
        id: write.deviceId,
        request: { id: write.deviceId },
        attempts: { quota: 0, transient: 0 },
        status: 200,
        outcome: { kind: 'success', page },
      });
    }
    return { succeeded, failed: new Map() };
  };
  const begun = await beginRun(run);
  const executionId = begun.executionId;
  await splitRun(run, executionId);
  const original = batchCall(run, executionId, 'updateApiData', 0, 0);
  await held;
  // The takeover attempt claims the batch and persists the canonical round while attempt 0 holds.
  assert.deepEqual(await batchCall(run, executionId, 'updateApiData', 0, 1), {
    outcome: 'succeeded',
    successCount: 2,
    failureCount: 0,
  });
  release();
  // The held attempt writes its two late answers into free journal slots, then its round write
  // meets the canonical file and answers 409.
  assert.deepEqual(await refusal(original), {
    statusCode: 409,
    code: 'job-file-conflict',
  });
  const journal = [];
  for (let round = 2; ; round += 1) {
    const path = batchResultsRoundPath(
      run.jobId,
      executionId,
      'updateApiData',
      0,
      round,
    );
    if (!(await run.store.exists(path))) break;
    journal.push(await run.store.readJson(path, 1_000_000));
  }
  assert.equal(journal.filter((one) => one.sent !== undefined).length, 2);
  assert.equal(
    journal.filter((one) => one.answer !== undefined).length,
    4,
    'the takeover answers and the two late answers of the held attempt',
  );
});

test('R2: a superseded attempt answers stale and leaves the round its takeover published canonical', async () => {
  // Review R2 of t_8fe52097, the owner-completion order that the S8 test does not cover. Attempt 0
  // is held after dispatch and released first with exhausted transient refusals. It keeps its late
  // journal answers, but attempt 1 already sent the round, so attempt 0 publishes no canonical
  // round and answers stale. Attempt 1 publishes its two successes, and its replay, verification,
  // cache, and finalization keep them.
  for (const type of ['deviceUpdate', 'deviceStatus']) {
    const run = await deviceScenario({ type });
    const gates = Array.from({ length: 2 }, () => {
      let reached;
      let release;
      return {
        reached: new Promise((resolve) => (reached = resolve)),
        hold: new Promise((resolve) => (release = resolve)),
        reach: () => reached(),
        release: () => release(),
      };
    });
    const method =
      type === 'deviceUpdate' ? 'patchDevices' : 'changeDeviceStatus';
    const send = run.reader[method].bind(run.reader);
    let calls = 0;
    run.reader[method] = async (
      credential,
      customer,
      writes,
      signal,
      options,
    ) => {
      const which = calls;
      calls += 1;
      if (which > 1) throw new Error('the device round sent a third time');
      const failure = {
        kind: 'transient',
        status: 503,
        reason: null,
        attempts: { quota: 0, transient: 1 },
        body: null,
      };
      if (type === 'deviceUpdate') {
        await options?.onSend?.(writes.map((write) => write.deviceId));
        gates[which].reach();
        await gates[which].hold;
        if (which === 1)
          return await send(credential, customer, writes, signal, options);
        for (const write of writes) {
          await options?.onResponse?.({
            id: write.deviceId,
            request: { id: write.deviceId },
            attempts: failure.attempts,
            status: 503,
            outcome: { kind: 'failed', failure },
          });
        }
        return {
          succeeded: new Map(),
          failed: new Map(writes.map((write) => [write.deviceId, failure])),
        };
      }
      const parts = writes.map((change, index) => ({
        id: `status:${index}`,
        action: change.action,
        deviceIds: [change.deviceId],
      }));
      await options?.onSend?.(parts);
      gates[which].reach();
      await gates[which].hold;
      if (which === 1)
        return await send(credential, customer, writes, signal, options);
      for (const part of parts) {
        await options?.onResponse?.({
          id: part.id,
          request: { id: part.id },
          attempts: failure.attempts,
          status: 503,
          outcome: { kind: 'failed', failure },
        });
      }
      return {
        answers: parts.map((part) => ({
          deviceId: part.deviceIds[0],
          result: null,
          failure,
        })),
        parts,
      };
    };
    const { executionId } = await beginRun(run);
    await splitRun(run, executionId);
    const older = batchCall(run, executionId, 'updateApiData', 0, 0).then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    await gates[0].reached;
    const current = batchCall(run, executionId, 'updateApiData', 0, 1).then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    await gates[1].reached;
    gates[0].release();
    assert.deepEqual(await older, {
      value: { outcome: 'stale', successCount: 0, failureCount: 0 },
    });
    gates[1].release();
    assert.deepEqual(await current, {
      value: { outcome: 'succeeded', successCount: 2, failureCount: 0 },
    });
    const round = await run.store.readJson(
      batchResultsRoundPath(run.jobId, executionId, 'updateApiData', 0, 1),
      1_000_000,
    );
    assert.deepEqual(
      round.success.map((entry) => Object.keys(entry)[0]),
      ['dev-1', 'dev-2'],
      'the canonical round holds the takeover successes',
    );
    assert.deepEqual(round.failure, []);
    for (const entry of round.success) {
      const value = Object.values(entry)[0];
      assert.equal(value.observedAt, '2026-12-12T10:00:00.000Z');
      if (type === 'deviceUpdate')
        assert.equal(
          value.notes,
          Object.keys(entry)[0] === 'dev-1' ? 'New note' : 'Second note',
        );
      else assert.equal(value.status, 'DISABLED');
    }
    const journal = [];
    for (let slot = 2; ; slot += 1) {
      const path = batchResultsRoundPath(
        run.jobId,
        executionId,
        'updateApiData',
        0,
        slot,
      );
      if (!(await run.store.exists(path))) break;
      journal.push(await run.store.readJson(path, 1_000_000));
    }
    assert.equal(journal.filter((one) => one.sent !== undefined).length, 2);
    assert.deepEqual(
      journal
        .filter((one) => one.answer !== undefined)
        .map((one) => one.attempt ?? 0)
        .sort(),
      [0, 0, 1, 1],
      'the superseded attempt kept its two late answers',
    );
    assert.deepEqual(await batchCall(run, executionId, 'updateApiData', 0, 1), {
      outcome: 'done',
      successCount: 2,
      failureCount: 0,
    });
    assert.deepEqual(await batchCall(run, executionId, 'verifyApiData', 0, 0), {
      outcome: 'succeeded',
      successCount: 2,
      failureCount: 0,
    });
    assert.deepEqual(
      await batchCall(run, executionId, 'updateEntityCache', 0, 0),
      {
        outcome: 'succeeded',
        successCount: 2,
        failureCount: 0,
      },
    );
    const finalized = await finalizeRun(run, executionId);
    assert.equal(finalized.status, 'completed');
    assert.equal(finalized.successCount, 2);
    assert.equal(finalized.failureCount, 0);
  }
});

test('R2: a cancelled superseded round leaves publication to the higher journal writer', async () => {
  const run = await deviceScenario({ type: 'deviceUpdate' });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  // A higher attempt already journaled its send for round 1. The cancelled attempt 0 holds the
  // database claim, so it reaches the cancelled publication branch and must stop there.
  await run.store.writeJson(
    batchResultsRoundPath(run.jobId, executionId, 'updateApiData', 0, 2),
    { round: 0, sent: ['dev-1', 'dev-2'], attempt: 1 },
    1_000_000,
  );
  run.database.cancel(executionId);
  assert.deepEqual(await batchCall(run, executionId, 'updateApiData', 0, 0), {
    outcome: 'stale',
    successCount: 0,
    failureCount: 0,
  });
  assert.equal(
    await run.store.exists(
      batchResultsPath(run.jobId, executionId, 'updateApiData', 0),
    ),
    false,
    'the superseded cancelled attempt publishes no canonical file',
  );
  assert.equal(
    await run.store.exists(
      batchResultsRoundPath(run.jobId, executionId, 'updateApiData', 0, 1),
    ),
    false,
    'the superseded cancelled attempt publishes no round',
  );
  assert.deepEqual(
    run.reader.sent,
    [],
    'the cancelled attempt sent no request',
  );
});

test('R2: a takeover before the single-round publication refuses the stale canonical round', async () => {
  for (const type of ['deviceUpdate', 'deviceStatus']) {
    const run = await deviceScenario({ type });
    const gates = Array.from({ length: 2 }, () => {
      let reached;
      let release;
      return {
        reached: new Promise((resolve) => (reached = resolve)),
        hold: new Promise((resolve) => (release = resolve)),
        reach: () => reached(),
        release: () => release(),
      };
    });
    const method =
      type === 'deviceUpdate' ? 'patchDevices' : 'changeDeviceStatus';
    const send = run.reader[method].bind(run.reader);
    let calls = 0;
    run.reader[method] = async (
      credential,
      customer,
      writes,
      signal,
      options,
    ) => {
      const which = calls;
      calls += 1;
      if (which > 1) throw new Error('the device round sent a third time');
      if (which === 1) {
        // Attempt 1 has claimed the batch and loaded its journal snapshot, but its send journal
        // has not left yet. The older attempt must not publish its obsolete round while this
        // takeover owns the batch.
        gates[1].reach();
        await gates[1].hold;
        return await send(credential, customer, writes, signal, options);
      }
      const failure = {
        kind: 'transient',
        status: 503,
        reason: null,
        attempts: { quota: 0, transient: 1 },
        body: null,
      };
      if (type === 'deviceUpdate') {
        await options?.onSend?.(writes.map((write) => write.deviceId));
        gates[0].reach();
        await gates[0].hold;
        for (const write of writes) {
          await options?.onResponse?.({
            id: write.deviceId,
            request: { id: write.deviceId },
            attempts: failure.attempts,
            status: 503,
            outcome: { kind: 'failed', failure },
          });
        }
        return {
          succeeded: new Map(),
          failed: new Map(writes.map((write) => [write.deviceId, failure])),
        };
      }
      const parts = writes.map((change, index) => ({
        id: `status:${index}`,
        action: change.action,
        deviceIds: [change.deviceId],
      }));
      await options?.onSend?.(parts);
      gates[0].reach();
      await gates[0].hold;
      for (const part of parts) {
        await options?.onResponse?.({
          id: part.id,
          request: { id: part.id },
          attempts: failure.attempts,
          status: 503,
          outcome: { kind: 'failed', failure },
        });
      }
      return {
        answers: parts.map((part) => ({
          deviceId: part.deviceIds[0],
          result: null,
          failure,
        })),
        parts,
      };
    };
    const { executionId } = await beginRun(run);
    await splitRun(run, executionId);
    const older = batchCall(run, executionId, 'updateApiData', 0, 0).then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    await gates[0].reached;
    const current = batchCall(run, executionId, 'updateApiData', 0, 1).then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    await gates[1].reached;
    gates[0].release();
    assert.deepEqual(await older, {
      value: { outcome: 'stale', successCount: 0, failureCount: 0 },
    });
    assert.equal(
      await run.store.exists(
        batchResultsRoundPath(run.jobId, executionId, 'updateApiData', 0, 1),
      ),
      false,
      'the superseded attempt published no canonical round',
    );
    gates[1].release();
    assert.deepEqual(await current, {
      value: { outcome: 'succeeded', successCount: 2, failureCount: 0 },
    });
    const round = await run.store.readJson(
      batchResultsRoundPath(run.jobId, executionId, 'updateApiData', 0, 1),
      1_000_000,
    );
    assert.deepEqual(
      round.success.map((entry) => Object.keys(entry)[0]),
      ['dev-1', 'dev-2'],
      'the canonical round holds the takeover successes',
    );
    assert.deepEqual(round.failure, []);
    assert.deepEqual(await batchCall(run, executionId, 'updateApiData', 0, 1), {
      outcome: 'done',
      successCount: 2,
      failureCount: 0,
    });
  }
});

test('S8 fence: a late owner after its round persists answers done without a second finish', async () => {
  const run = await scenario({
    items: [echoItem(1), echoItem(2)],
    batchSize: 2,
    roundSize: 2,
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  const roundPath = batchResultsRoundPath(
    run.jobId,
    executionId,
    'updateApiData',
    0,
    1,
  );
  let roundPersisted;
  const persisted = new Promise((resolve) => (roundPersisted = resolve));
  let releaseOriginal;
  const gate = new Promise((resolve) => (releaseOriginal = resolve));
  let intercepted = false;
  const writeJson = run.store.writeJson.bind(run.store);
  run.store.writeJson = async (path, value, maximum) => {
    await writeJson(path, value, maximum);
    if (!intercepted && path === roundPath) {
      intercepted = true;
      roundPersisted();
      await gate;
    }
  };
  const original = batchCall(run, executionId, 'updateApiData', 0, 0);
  await persisted;
  assert.equal(await run.store.exists(roundPath), true);
  const takeover = await batchCall(run, executionId, 'updateApiData', 0, 1);
  releaseOriginal();
  assert.deepEqual(takeover, {
    outcome: 'succeeded',
    successCount: 2,
    failureCount: 0,
  });
  assert.deepEqual(await original, {
    outcome: 'done',
    successCount: 2,
    failureCount: 0,
  });
  assert.equal(run.database.countOf('finish_job_execution_batch'), 1);
  assert.equal(run.spy.roundCalls, 1);
  assert.deepEqual(run.spy.sent, ['echo-0001', 'echo-0002']);
});

test('R2: a takeover after a multi-round send refuses the superseded round publication', async () => {
  const run = await scenario({
    items: [echoItem(1), echoItem(2)],
    batchSize: 2,
    roundSize: 1,
    afterRound(round) {
      // The higher attempt claims after the first round sent and before its canonical file.
      if (round !== 1) return;
      return Promise.resolve(
        run.database.query(
          'SELECT cc.claim_job_execution_batch($1,$2,$3,$4,$5) AS result',
          [run.customerId, executionId, 'updateApiData', 0, 1],
        ),
      ).then(() => undefined);
    },
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  assert.deepEqual(await batchCall(run, executionId, 'updateApiData', 0, 0), {
    outcome: 'stale',
    successCount: 0,
    failureCount: 0,
  });
  assert.equal(
    await run.store.exists(
      batchResultsRoundPath(run.jobId, executionId, 'updateApiData', 0, 1),
    ),
    false,
    'the superseded attempt published no checked round file',
  );
  assert.equal(
    await run.store.exists(
      batchResultsPath(run.jobId, executionId, 'updateApiData', 0),
    ),
    false,
    'the superseded attempt published no canonical file',
  );
  assert.deepEqual(run.spy.sent, [run.ids[0]]);
});

test('R2: a takeover during the cancelled round publication refuses the superseded round', async () => {
  const run = await scenario({
    items: [echoItem(1)],
    batchSize: 1,
    roundSize: 1,
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  // The earlier attempt sent the item and left its journal record; the cancel request arrived
  // before its round file. The cancelled branch recovers the record and tries to publish.
  await run.store.writeJson(
    batchResultsRoundPath(run.jobId, executionId, 'updateApiData', 0, 2),
    { round: 0, sent: run.ids },
    1_000_000,
  );
  run.database.cancel(executionId);
  run.definition.handlers.updateApiData.sendRound = async () => {
    // The higher attempt claims while the cancelled attempt settles the recorded send.
    await run.database.query(
      'SELECT cc.claim_job_execution_batch($1,$2,$3,$4,$5) AS result',
      [run.customerId, executionId, 'updateApiData', 0, 1],
    );
    return {
      success: run.ids.map((id) => ({ [id]: { value: 'value-1' } })),
      failure: [],
    };
  };
  assert.deepEqual(await batchCall(run, executionId, 'updateApiData', 0, 0), {
    outcome: 'stale',
    successCount: 0,
    failureCount: 0,
  });
  assert.equal(
    await run.store.exists(
      batchResultsRoundPath(run.jobId, executionId, 'updateApiData', 0, 1),
    ),
    false,
    'the superseded cancelled attempt published no round',
  );
  assert.equal(
    await run.store.exists(
      batchResultsPath(run.jobId, executionId, 'updateApiData', 0),
    ),
    false,
    'the superseded cancelled attempt published no final file',
  );
});

test('R7: a cancel keeps the recorded outcomes and cancels only the unsent batch', async () => {
  // The first batch recorded a success and an unknown before the cancel. The second batch never
  // ran, so its item is `cancelled`. The recorded unknown stays unknown, not cancelled.
  const items = [
    { 'dev-1': { notes: { before: null, requested: 'New note' } } },
    { 'dev-2': { notes: { before: null, requested: 'Second note' } } },
    { 'dev-3': { notes: { before: null, requested: 'Third note' } } },
  ];
  const run = await deviceScenario({
    items,
    batchSize: 2,
    reader: { unknown: ['dev-2'] },
    sleep: async () => false,
  });
  const begun = await beginRun(run);
  await splitRun(run, begun.executionId);
  await batchCall(run, begun.executionId, 'updateApiData', 0, 0);
  run.database.cancel(begun.executionId);
  const finalized = await finalizeRun(run, begun.executionId, true);
  assert.deepEqual(finalized, {
    status: 'failed',
    successCount: 1,
    failureCount: 2,
  });
  const file = await resultsOf(run, begun.executionId);
  assert.deepEqual(file.success, [
    { 'dev-1': { notes: 'New note', observedAt: '2026-12-12T10:00:00.000Z' } },
  ]);
  assert.deepEqual(file.failure, [
    { 'dev-2': { error: 'unknown', googleStatus: 503, googleReason: null } },
    { 'dev-3': { error: 'cancelled' } },
  ]);
});

test('R7: a verification that writes its file stays the result source', async () => {
  // The control. Verification ran and wrote its result, which keeps one success and one unknown
  // (the read-back did not answer). Finalization reads that file, not the recorded write outcomes.
  for (const type of ['deviceUpdate', 'deviceStatus']) {
    const run = await deviceScenario({ type, reader: { unknown: ['dev-2'] } });
    const begun = await beginRun(run);
    await splitRun(run, begun.executionId);
    await batchCall(run, begun.executionId, 'updateApiData', 0, 0);
    const verified = await batchCall(
      run,
      begun.executionId,
      'verifyApiData',
      0,
      0,
    );
    assert.equal(verified.outcome, 'succeeded');
    assert.equal(
      await run.store.exists(
        batchResultsPath(run.jobId, begun.executionId, 'verifyApiData', 0),
      ),
      true,
    );
    const finalized = await finalizeRun(run, begun.executionId, true);
    assert.deepEqual(finalized, {
      status: 'failed',
      successCount: 1,
      failureCount: 1,
    });
    const file = await resultsOf(run, begun.executionId);
    assert.equal(file.success.length, 1);
    // The verification entry of an unanswered read holds the code only, unlike the write entry
    // that carries the Google status.
    assert.deepEqual(file.failure, [{ 'dev-2': { error: 'unknown' } }]);
  }
});

test('R7: a verification that settles the unknown keeps its settled success', async () => {
  // The second control: the read-back answered the requested value, so the verify file holds two
  // successes. Finalization reads it, and the recorded `unknown` of the write does not return.
  const run = await deviceScenario({
    reader: { unknown: ['dev-2'], readBack: 'found' },
  });
  const begun = await beginRun(run);
  await splitRun(run, begun.executionId);
  await batchCall(run, begun.executionId, 'updateApiData', 0, 0);
  await batchCall(run, begun.executionId, 'verifyApiData', 0, 0);
  await batchCall(run, begun.executionId, 'updateEntityCache', 0, 0);
  const finalized = await finalizeRun(run, begun.executionId);
  assert.deepEqual(finalized, {
    status: 'completed',
    successCount: 2,
    failureCount: 0,
  });
  const file = await resultsOf(run, begun.executionId);
  assert.deepEqual(
    file.success.map((entry) => Object.keys(entry)[0]),
    ['dev-1', 'dev-2'],
  );
});
test('R4c: an admitted job writes aggregate results above the old 256 MiB cap', async () => {
  // Review round 3 R4c. The admitted jobConfig bound is 273,884,276 bytes and the old results cap
  // was 268,435,456 bytes, so a supported job can admit more than its own summary may hold. This
  // fixture fills one value of every item to the 4,096-unit bound at the control-character escape
  // width: 11,000 items admit 270 MB of jobConfig and write a results.json above the old cap.
  const value = '\u0001'.repeat(4096);
  const items = [];
  for (let index = 0; index < 11_000; index += 1) {
    items.push({ [`dev-${String(index).padStart(5, '0')}`]: { value } });
  }
  const run = await scenario({ writeConfig: false, items, batchSize: 1000 });
  await run.store.writeJson(
    `${run.jobId}/jobConfig.json`,
    echoJobConfig({
      jobId: run.jobId,
      customerId: run.customerId,
      batchSize: 1000,
      roundSize: 1000,
      items,
      correlationId: run.correlationId,
    }),
    300 * 1024 * 1024,
  );
  // The admitted jobConfig and the expected result both sit at the shared bound. The result is
  // above the old 256 MiB cap, so the old writer refused it.
  const configBytes = (
    await stat(join(location, 'jobs', `${run.jobId}/jobConfig.json`))
  ).size;
  assert.ok(
    configBytes <= 273_884_276,
    `the jobConfig holds ${configBytes} admitted bytes`,
  );
  const longSignal = () => AbortSignal.timeout(300_000);
  const begun = await run.frame.run(
    {
      step: 'begin',
      ...run.base,
      kestraExecutionId: `kestra-${randomUUID()}`,
    },
    longSignal(),
  );
  const split = await run.frame.run(
    { step: 'split', ...run.base, executionId: begun.executionId },
    longSignal(),
  );
  assert.equal(split.batches.length, 11);
  for (const batch of split.batches) {
    const wrote = await run.frame.run(
      {
        step: 'updateApiData',
        ...run.base,
        executionId: begun.executionId,
        batch,
        attempt: 0,
      },
      longSignal(),
    );
    assert.equal(wrote.outcome, 'succeeded');
    const applied = await run.frame.run(
      {
        step: 'updateEntityCache',
        ...run.base,
        executionId: begun.executionId,
        batch,
        attempt: 0,
      },
      longSignal(),
    );
    assert.equal(applied.outcome, 'succeeded');
  }
  const finalized = await run.frame.run(
    { step: 'finalize', ...run.base, executionId: begun.executionId },
    longSignal(),
  );
  assert.deepEqual(finalized, {
    status: 'completed',
    successCount: 11_000,
    failureCount: 0,
  });
  const results = join(
    location,
    'jobs',
    resultsPath(run.jobId, begun.executionId),
  );
  const resultsBytes = (await stat(results)).size;
  assert.ok(
    resultsBytes > 268_435_456,
    `the results file holds ${resultsBytes} bytes above the old cap`,
  );
  const file = await run.store.readJson(
    resultsPath(run.jobId, begun.executionId),
    1_000_000_000,
  );
  assert.equal(file.status, 'completed');
  assert.equal(file.success.length, 11_000);
  assert.deepEqual(file.success[10_999], {
    'dev-10999': { value },
  });
});

test('R4d: produced failure results stay inside the admitted results bound', async () => {
  // Review round 4 R4d and R4e. A write job whose Google refusals carry the widest reason
  // produces one failure entry per item through the production classifier. The final results
  // file must stay inside the bound that the start path admits for those items, and inside the
  // string capacity of the one-string writer.
  const reason = '\u0001'.repeat(1024);
  const count = 2000;
  for (const type of ['deviceUpdate', 'deviceStatus']) {
    const items = Array.from({ length: count }, (_, index) => {
      const id = `dev-${String(index).padStart(5, '0')}`;
      return type === 'deviceUpdate'
        ? { [id]: { notes: { before: null, requested: 'New note' } } }
        : { [id]: { status: { before: 'ACTIVE' } } };
    });
    const ids = items.map((item) => Object.keys(item)[0]);
    const run = await deviceScenario({
      type,
      items,
      batchSize: 1000,
      reader: { rejected: ids, rejectionReason: reason },
    });
    const bound = jobResultsUpperBound(items);
    assert.ok(
      bound <= JOB_RESULTS_MAX_BYTES,
      `${type}: the admitted bound ${bound} exceeds the writer capacity`,
    );
    const begun = await beginRun(run);
    await splitRun(run, begun.executionId);
    for (let batch = 0; batch < 2; batch += 1) {
      for (const step of [
        'updateApiData',
        'verifyApiData',
        'updateEntityCache',
      ]) {
        const answer = await batchCall(run, begun.executionId, step, batch, 0);
        assert.equal(answer.successCount, 0, `${type} ${step}`);
        assert.equal(answer.failureCount, 1000, `${type} ${step}`);
      }
    }
    const finalized = await finalizeRun(run, begun.executionId);
    assert.deepEqual(finalized, {
      status: 'failed',
      successCount: 0,
      failureCount: count,
    });
    const file = await run.store.readJson(
      resultsPath(run.jobId, begun.executionId),
      JOB_RESULTS_MAX_BYTES,
    );
    assert.equal(file.failure.length, count);
    for (const entry of file.failure)
      assert.ok(
        Buffer.byteLength(JSON.stringify(entry), 'utf8') <=
          JOB_RESULT_FILE_LIMITS.failureEntryBytes,
        `${type}: one failure entry encodes above its allowance`,
      );
    const bytes = (
      await stat(
        join(location, 'jobs', resultsPath(run.jobId, begun.executionId)),
      )
    ).size;
    assert.ok(
      bytes <= bound,
      `${type}: the results file holds ${bytes} bytes above the admitted bound ${bound}`,
    );
  }
});

/**
 * Slice 9a scope item 4: the single steps of a type. A `before` step runs before `split`, an
 * `after` step runs after every batch, and the run of one single step is batch 0 of its own step
 * with one item. The step answers 200 with its arrays, and a repeated call repeats no work.
 */
test('S5: a single step runs as batch 0 with one item and a replay answers its file', async () => {
  const seen = [];
  const run = await scenario({
    singles: {
      before: ['readSource'],
      singles: {
        readSource: {
          answer(context) {
            seen.push(context);
            return {
              success: [{ 'echo-0001': { read: true } }],
              failure: [],
            };
          },
        },
      },
    },
    items: [echoItem(1)],
  });
  const { executionId } = await beginRun(run);
  assert.equal(
    run.database.stateOf(executionId).status,
    'queued',
    'begin starts no step',
  );
  const answer = await batchCall(run, executionId, 'readSource', 0, 0);
  assert.deepEqual(answer, {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 0,
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].batch, 0);
  assert.equal(seen[0].batchCount, 1);
  const step = run.database
    .stateOf(executionId)
    .steps.find((entry) => entry.name === 'readSource');
  assert.deepEqual(
    [step.status, step.batchCount, step.batchesDone],
    ['running', 1, 1],
    'the step finishes at finalize, and the one batch is done',
  );
  assert.deepEqual(
    run.database.stateOf(executionId).batches.get('readSource:0').itemCount,
    1,
  );
  const file = await run.store.readJson(
    batchResultsPath(run.jobId, executionId, 'readSource', 0),
    1_000_000,
  );
  assert.deepEqual(file, {
    success: [{ 'echo-0001': { read: true } }],
    failure: [],
  });
  // A higher attempt answers the recorded file: no handler call, no write.
  const writes = run.database.writes;
  assert.deepEqual(await batchCall(run, executionId, 'readSource', 0, 6), {
    outcome: 'done',
    successCount: 1,
    failureCount: 0,
  });
  assert.equal(seen.length, 1, 'the replay calls no handler');
  assert.equal(run.database.writes, writes, 'the replay writes no row');
  // The flow runs the before step before split; split starts the batched steps.
  assert.deepEqual(await splitRun(run, executionId), {
    batches: [0],
    tail: [],
    steps: ['updateApiData', 'updateEntityCache'],
    after: [],
  });
});

/**
 * Slice 9a scope items 1 and 2: `afterFor` selects the after steps of these options, and an after
 * step that the options leave out ends `skipped` at finalize. Its failure entry sets the code.
 */
test('S6: afterFor selects the after steps and an unselected step ends skipped', async () => {
  const ran = [];
  const singles = {
    after: ['aggregateDataset', 'writeSheet'],
    afterFor: (options) =>
      options['format'] === 'sheet'
        ? ['aggregateDataset', 'writeSheet']
        : ['aggregateDataset'],
    singles: {
      aggregateDataset: {
        answer() {
          ran.push('aggregateDataset');
          return {
            success: [{ 'export.csv': { rows: 1, columns: 2, sizeBytes: 32 } }],
            failure: [],
          };
        },
      },
      writeSheet: {
        answer() {
          ran.push('writeSheet');
          return {
            success: [],
            failure: [{ writeSheet: { error: 'drive-unavailable' } }],
          };
        },
      },
    },
  };
  const csv = await scenario({
    singles,
    options: { format: 'csv' },
    items: [echoItem(1)],
  });
  const csvRun = await beginRun(csv);
  assert.deepEqual(await splitRun(csv, csvRun.executionId), {
    batches: [0],
    steps: ['updateApiData', 'updateEntityCache'],
    tail: [],
    after: ['aggregateDataset'],
  });
  for (const step of ['updateApiData', 'updateEntityCache'])
    await batchCall(csv, csvRun.executionId, step, 0, 0);
  await batchCall(csv, csvRun.executionId, 'aggregateDataset', 0, 0);
  assert.deepEqual(await finalizeRun(csv, csvRun.executionId), {
    status: 'completed',
    successCount: 1,
    failureCount: 0,
  });
  const csvSteps = csv.database.stateOf(csvRun.executionId).steps;
  assert.deepEqual(
    csvSteps.map((entry) => [entry.name, entry.status]),
    [
      ['updateApiData', 'succeeded'],
      ['updateEntityCache', 'succeeded'],
      ['aggregateDataset', 'succeeded'],
      ['writeSheet', 'skipped'],
    ],
  );
  assert.deepEqual(ran, ['aggregateDataset']);

  // The sheet options run both after steps; the writeSheet failure sets the code.
  ran.length = 0;
  const sheet = await scenario({
    singles,
    options: { format: 'sheet' },
    items: [echoItem(1)],
  });
  const sheetRun = await beginRun(sheet);
  assert.deepEqual(await splitRun(sheet, sheetRun.executionId), {
    batches: [0],
    tail: [],
    steps: ['updateApiData', 'updateEntityCache'],
    after: ['aggregateDataset', 'writeSheet'],
  });
  for (const step of ['updateApiData', 'updateEntityCache'])
    await batchCall(sheet, sheetRun.executionId, step, 0, 0);
  await batchCall(sheet, sheetRun.executionId, 'aggregateDataset', 0, 0);
  await batchCall(sheet, sheetRun.executionId, 'writeSheet', 0, 0);
  assert.deepEqual(await finalizeRun(sheet, sheetRun.executionId), {
    status: 'failed',
    successCount: 1,
    failureCount: 0,
  });
  assert.deepEqual(ran, ['aggregateDataset', 'writeSheet']);
  assert.equal(
    sheet.database.stateOf(sheetRun.executionId).failure,
    'drive-unavailable',
    'the after-step code reaches the execution row',
  );
  const sheetFile = await sheet.store.readJson(
    resultsPath(sheet.jobId, sheetRun.executionId),
    JOB_RESULTS_MAX_BYTES,
  );
  assert.equal(sheetFile.status, 'failed');
  assert.deepEqual(
    sheetFile.failure,
    [],
    'results.json holds the data step arrays',
  );
});

/**
 * Slice 9a scope item 1, guard G6: a cancel request in the claim of a single step runs no handler
 * and writes an empty batchResults file. The step row ends cancelled and finalize ends the
 * execution cancelled with no results entry.
 */
test('S7: a cancelled single step answers zero counts and ends the execution cancelled', async () => {
  let called = false;
  const run = await scenario({
    singles: {
      after: ['aggregateDataset'],
      singles: {
        aggregateDataset: {
          answer() {
            called = true;
            return {
              success: [
                { 'export.csv': { rows: 1, columns: 2, sizeBytes: 32 } },
              ],
              failure: [],
            };
          },
        },
      },
    },
    items: [echoItem(1)],
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  for (const step of ['updateApiData', 'updateEntityCache'])
    await batchCall(run, executionId, step, 0, 0);
  run.database.cancel(executionId);
  assert.deepEqual(
    await batchCall(run, executionId, 'aggregateDataset', 0, 0),
    {
      outcome: 'cancelled',
      successCount: 0,
      failureCount: 0,
    },
  );
  assert.equal(called, false, 'the cancelled step runs no handler');
  assert.deepEqual(
    await run.store.readJson(
      batchResultsPath(run.jobId, executionId, 'aggregateDataset', 0),
      1_000_000,
    ),
    { success: [], failure: [] },
  );
  assert.deepEqual(await finalizeRun(run, executionId), {
    status: 'cancelled',
    successCount: 1,
    failureCount: 0,
  });
  const file = await run.store.readJson(
    resultsPath(run.jobId, executionId),
    JOB_RESULTS_MAX_BYTES,
  );
  assert.equal(file.status, 'cancelled');
  assert.equal(
    'outputs' in file,
    false,
    'a cancelled export writes no outputs',
  );
  const step = run.database
    .stateOf(executionId)
    .steps.find((entry) => entry.name === 'aggregateDataset');
  assert.equal(step.status, 'cancelled');
});

/**
 * Slice 9a scope item 2: a crash after the result write leaves `batchResults0.json` behind with the
 * step unfinished. The retried call answers that file and calls no handler (guard G3).
 */
test('S8: a crash after the result write finishes the single step from its file', async () => {
  let calls = 0;
  const run = await scenario({
    singles: {
      before: ['readSource'],
      singles: {
        readSource: {
          async answer(context, files) {
            calls += 1;
            await files.store.writeJson(
              batchResultsPath(
                context.jobId,
                context.executionId,
                context.step,
                0,
              ),
              { success: [{ 'echo-0001': { read: 'file' } }], failure: [] },
              1_000_000,
            );
            throw new Error('crash before the step finish');
          },
        },
      },
    },
    items: [echoItem(1)],
  });
  const { executionId } = await beginRun(run);
  await assert.rejects(
    batchCall(run, executionId, 'readSource', 0, 0),
    /job-step-unavailable/,
  );
  assert.equal(calls, 1);
  // The retry finds the file, finishes the step from it, and calls no handler.
  assert.deepEqual(await batchCall(run, executionId, 'readSource', 0, 1), {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 0,
  });
  assert.equal(calls, 1, 'the retry calls no handler');
  const step = run.database
    .stateOf(executionId)
    .steps.find((entry) => entry.name === 'readSource');
  assert.equal(step.batchesDone, 1);
  assert.deepEqual(
    await run.store.readJson(
      batchResultsPath(run.jobId, executionId, 'readSource', 0),
      1_000_000,
    ),
    { success: [{ 'echo-0001': { read: 'file' } }], failure: [] },
  );
});

/**
 * Review R4: a flow error after a successful aggregation keeps the outputs that the files hold,
 * and the after-step code survives a replay of the finalize call.
 */
test('R4: a failed finalize keeps the outputs and replays the after-step code', async () => {
  const run = await scenario({
    singles: {
      after: ['aggregateDataset', 'writeSheet'],
      singles: {
        aggregateDataset: {
          answer: () => ({
            success: [{ 'export.csv': { rows: 1, columns: 2, sizeBytes: 32 } }],
            failure: [],
          }),
        },
        writeSheet: {
          answer: () => ({
            success: [],
            failure: [{ writeSheet: { error: 'drive-unavailable' } }],
          }),
        },
      },
    },
    add: {
      outputs: () => ({
        exportPath: 'job/execution/export.csv',
        sizeBytes: 32,
        rows: 1,
        columns: 2,
        sheetUrl: null,
      }),
    },
    items: [echoItem(1)],
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  for (const step of ['updateApiData', 'updateEntityCache'])
    await batchCall(run, executionId, step, 0, 0);
  await batchCall(run, executionId, 'aggregateDataset', 0, 0);
  await batchCall(run, executionId, 'writeSheet', 0, 0);
  assert.deepEqual(await finalizeRun(run, executionId, true), {
    status: 'failed',
    successCount: 1,
    failureCount: 0,
  });
  const file = await run.store.readJson(
    resultsPath(run.jobId, executionId),
    JOB_RESULTS_MAX_BYTES,
  );
  assert.deepEqual(
    file.outputs,
    {
      exportPath: 'job/execution/export.csv',
      sizeBytes: 32,
      rows: 1,
      columns: 2,
      sheetUrl: null,
    },
    'the aggregation output survives the flow error',
  );
  assert.equal(file.failureCode, 'drive-unavailable');
  assert.equal(
    run.database.stateOf(executionId).failure,
    'drive-unavailable',
    'the after-step code reaches the execution row',
  );
  // A retried finalize answers the file and records the same code.
  assert.deepEqual(await finalizeRun(run, executionId, true), {
    status: 'failed',
    successCount: 1,
    failureCount: 0,
  });
  assert.equal(
    run.database.stateOf(executionId).failure,
    'drive-unavailable',
    'the replay keeps the after-step code of the file',
  );
});

/**
 * Review R5: the SQL finish of a cancelled single step can fail after the empty file is written.
 * The retry answers the cancelled outcome with zero counts, and finalize records cancelled.
 */
test('R5: a cancelled single step whose finish was lost stays cancelled on the retry', async () => {
  const run = await scenario({
    singles: {
      after: ['aggregateDataset'],
      singles: {
        aggregateDataset: {
          answer: () => ({
            success: [{ 'export.csv': { rows: 1, columns: 2, sizeBytes: 32 } }],
            failure: [],
          }),
        },
      },
    },
    items: [echoItem(1)],
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  for (const step of ['updateApiData', 'updateEntityCache'])
    await batchCall(run, executionId, step, 0, 0);
  run.database.cancel(executionId);
  run.database.failFinishOnce();
  await assert.rejects(
    batchCall(run, executionId, 'aggregateDataset', 0, 0),
    /job-step-unavailable/,
  );
  assert.equal(
    run.database.batchOf(executionId, 'aggregateDataset', 0).status,
    'running',
    'the lost finish leaves the batch running',
  );
  assert.deepEqual(
    await batchCall(run, executionId, 'aggregateDataset', 0, 1),
    {
      outcome: 'cancelled',
      successCount: 0,
      failureCount: 0,
    },
    'the retry keeps the cancelled outcome of the empty file',
  );
  assert.deepEqual(await finalizeRun(run, executionId), {
    status: 'cancelled',
    successCount: 1,
    failureCount: 0,
  });
  const step = run.database
    .stateOf(executionId)
    .steps.find((entry) => entry.name === 'aggregateDataset');
  assert.equal(step.status, 'cancelled');
});

/**
 * Follow-up P3 guard G2: the R5 rule keeps every single-step answer after finalize. An empty
 * single-step file under a cancel request still answers cancelled, and a data batch file keeps
 * its recorded outcome.
 */
test('G2: a cancelled single step replay after finalize stays cancelled', async () => {
  const run = await scenario({
    singles: {
      after: ['aggregateDataset'],
      singles: {
        aggregateDataset: {
          answer: () => ({
            success: [{ 'export.csv': { rows: 1, columns: 2, sizeBytes: 32 } }],
            failure: [],
          }),
        },
      },
    },
    items: [echoItem(1)],
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  for (const step of ['updateApiData', 'updateEntityCache'])
    await batchCall(run, executionId, step, 0, 0);
  run.database.cancel(executionId);
  await batchCall(run, executionId, 'aggregateDataset', 0, 0);
  assert.deepEqual(await finalizeRun(run, executionId), {
    status: 'cancelled',
    successCount: 1,
    failureCount: 0,
  });
  assert.deepEqual(
    await batchCall(run, executionId, 'aggregateDataset', 0, 1),
    {
      outcome: 'cancelled',
      successCount: 0,
      failureCount: 0,
    },
  );
  assert.deepEqual(await batchCall(run, executionId, 'updateApiData', 0, 1), {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 0,
  });
});

/**
 * Review R1: the export route persists one keyed object per kept device. This is the production
 * splitter reading that exact shape, and refusing the string array of the round-1 route.
 */
test('R1: the route item shape splits and a string array refuses', async () => {
  const run = await scenario({
    writeConfig: false,
    items: [],
    batchSize: 1,
    add: { dataKey: 'devices' },
  });
  await run.store.writeJson(
    `${run.jobId}/jobConfig.json`,
    {
      ...echoJobConfig({
        jobId: run.jobId,
        customerId: run.customerId,
        batchSize: 1,
        roundSize: 1,
        items: [],
        correlationId: run.correlationId,
      }),
      data: { devices: [{ d2: {} }, { d1: {} }] },
    },
    1_000_000,
  );
  const began = await beginRun(run);
  assert.deepEqual(await splitRun(run, began.executionId), {
    batches: [0, 1],
    steps: ['updateApiData', 'updateEntityCache'],
    tail: [],
    after: [],
  });

  const wrong = await scenario({
    writeConfig: false,
    items: [],
    batchSize: 1,
    add: { dataKey: 'devices' },
  });
  await wrong.store.writeJson(
    `${wrong.jobId}/jobConfig.json`,
    {
      ...echoJobConfig({
        jobId: wrong.jobId,
        customerId: wrong.customerId,
        batchSize: 1,
        roundSize: 1,
        items: [],
        correlationId: wrong.correlationId,
      }),
      data: { devices: ['d2', 'd1'] },
    },
    1_000_000,
  );
  const wrongBegan = await beginRun(wrong);
  assert.deepEqual(await refusal(splitRun(wrong, wrongBegan.executionId)), {
    statusCode: 409,
    code: 'job-config-mismatch',
  });
});

/**
 * The poll step of the frame (card 6b scope item 1): `split` names the poll step beside the
 * batched steps, one call covers every batch of the step, and the attempt rises with the round and
 * the retry. The fixture keeps the command rules out: `worker/src/device-job-types.test.mjs` holds
 * those.
 */
const POLL_TYPE = 'pollFixture';
const pollStamp = new Date('2026-12-12T10:00:00.000Z');

/** One poll type whose issue step answers `issued` entries and whose poll step runs a script. */
function pollFixture(script = {}) {
  const calls = { issue: [], poll: [] };
  const issueFailure = script.issueFailure ?? new Set();
  const definition = {
    type: POLL_TYPE,
    dataKey: 'items',
    itemActions: null,
    steps: ['issueCommands', 'pollCommands'],
    pollStep: 'pollCommands',
    resultStep: 'pollCommands',
    handlers: {
      issueCommands: {
        rounds(items) {
          return [items];
        },
        async sendRound(group) {
          const ids = group.map((item) => Object.keys(item)[0]);
          calls.issue.push(ids);
          return {
            success: [],
            failure: ids
              .filter((id) => issueFailure.has(id))
              .map((id) => ({ [id]: { error: 'invalid-response' } })),
            issued: ids
              .filter((id) => !issueFailure.has(id))
              .map((id) => ({
                [id]: {
                  commandId: `cmd-${id}`,
                  commandState: 'pending-delivery',
                  observedAt: pollStamp.toISOString(),
                  pollAfter: '2026-12-12T10:00:15.000Z',
                  pollDeadlineAt: '2026-12-19T10:00:00.000Z',
                  pollCount: 0,
                },
              })),
          };
        },
      },
      pollCommands: {
        input: 'issueCommands',
        async poll(state, context) {
          calls.poll.push({
            round: context.round,
            attempt: context.attempt,
            batch: context.batch,
            issued: (state.issued ?? []).map((entry) => Object.keys(entry)[0]),
          });
          const next = script.pollCommands?.(state, context) ?? state;
          return next;
        },
      },
    },
  };
  return { definition, calls };
}

/** Settle the first waiting item of one batch. */
function settleOne(state) {
  const [first, ...rest] = state.issued ?? [];
  if (!first) return state;
  const id = Object.keys(first)[0];
  return {
    success: [...state.success, { [id]: { commandState: 'executed' } }],
    failure: state.failure,
    ...(rest.length === 0 ? {} : { issued: rest }),
  };
}

/** Settle every waiting item of one batch. */
function settleAll(state) {
  return {
    success: [
      ...state.success,
      ...(state.issued ?? []).map((entry) => ({
        [Object.keys(entry)[0]]: { commandState: 'executed' },
      })),
    ],
    failure: state.failure,
  };
}

/** One job of the poll fixture over a jobConfig file of its own. */
async function pollScenario({ items, batchSize = 2, script = {} } = {}) {
  const fixture = pollFixture(script);
  const run = await scenario({
    items: items ?? [{ d1: {} }, { d2: {} }, { d3: {} }],
    batchSize,
    writeConfig: false,
    type: POLL_TYPE,
    definition: fixture.definition,
    types: new Map([[POLL_TYPE, fixture.definition]]),
    now: () => pollStamp,
  });
  await run.store.writeJson(
    `${run.jobId}/jobConfig.json`,
    {
      type: POLL_TYPE,
      createdBy: 'fixture',
      createdOn: pollStamp.toISOString(),
      options: {},
      data: { items: run.items },
      jobId: run.jobId,
      customerId: run.customerId,
      batchSize,
      correlationId: run.correlationId,
    },
    1_000_000,
  );
  return { ...run, calls: fixture.calls };
}

async function pollRun(run, executionId, round, attempt) {
  return await run.frame.run(
    { step: 'pollCommands', ...run.base, executionId, round, attempt },
    signal(),
  );
}

test('split answers pollStep beside the batched steps only', async () => {
  const run = await pollScenario();
  const { executionId } = await beginRun(run);
  assert.deepEqual(await splitRun(run, executionId), {
    batches: [0, 1],
    steps: ['issueCommands'],
    tail: [],
    after: [],
    pollStep: 'pollCommands',
  });
  // The batch flow starts the batched step only; the poll step starts with its first round.
  assert.deepEqual(
    run.database
      .stateOf(executionId)
      .steps.map((step) => [step.name, step.status]),
    [
      ['issueCommands', 'running'],
      ['pollCommands', 'pending'],
    ],
  );
  assert.equal(run.database.countOf('start_job_execution_step'), 1);
});

test('an issue batch counts its issued entries as successes of the step', async () => {
  const run = await pollScenario();
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  assert.deepEqual(await batchCall(run, executionId, 'issueCommands', 0, 0), {
    outcome: 'succeeded',
    successCount: 2,
    failureCount: 0,
  });
  const file = await run.store.readJson(
    batchResultsPath(run.jobId, executionId, 'issueCommands', 0),
    1_000_000,
  );
  assert.deepEqual(
    file.issued.map((entry) => Object.keys(entry)[0]),
    ['d1', 'd2'],
  );
  assert.equal(
    run.database.batchOf(executionId, 'issueCommands', 0).successCount,
    2,
  );
  // A repeat of the finished batch answers the recorded counts and sends nothing again.
  assert.deepEqual(await batchCall(run, executionId, 'issueCommands', 0, 0), {
    outcome: 'done',
    successCount: 2,
    failureCount: 0,
  });
  assert.equal(run.calls.issue.length, 1);
});

test('G5: the poll answer waits for the earliest pollAfter', async () => {
  const run = await pollScenario();
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'issueCommands', 0, 0);
  await batchCall(run, executionId, 'issueCommands', 1, 0);
  // The issue waits 15 s for its first poll.
  assert.deepEqual(await pollRun(run, executionId, 0, 0), {
    done: false,
    waitSeconds: 15,
  });
  // A pollAfter in the past answers the floor of 0, so the next round runs at once.
  const past = await pollScenario({
    script: {
      pollCommands: (state) => ({
        success: state.success,
        failure: state.failure,
        issued: (state.issued ?? []).map((entry) => ({
          [Object.keys(entry)[0]]: {
            ...entry[Object.keys(entry)[0]],
            pollAfter: '2026-12-12T09:59:00.000Z',
          },
        })),
      }),
    },
  });
  const second = await beginRun(past);
  await splitRun(past, second.executionId);
  await batchCall(past, second.executionId, 'issueCommands', 0, 0);
  await batchCall(past, second.executionId, 'issueCommands', 1, 0);
  assert.deepEqual(await pollRun(past, second.executionId, 0, 0), {
    done: false,
    waitSeconds: 0,
  });
});

test('G8: the poll claim attempt rises with each round and each retry', async () => {
  const run = await pollScenario({ script: { pollCommands: settleOne } });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'issueCommands', 0, 0);
  await batchCall(run, executionId, 'issueCommands', 1, 0);
  const attempts = () =>
    run.database.calls
      .filter(
        (call) =>
          call.name === 'claim_job_execution_batch' &&
          call.values[2] === 'pollCommands' &&
          // The round claim of the step is the one outside a publication transaction; the
          // publication re-claims inside its transaction (review round 1, R3).
          call.inTransaction === false,
      )
      .map((call) => call.values[4]);
  await pollRun(run, executionId, 0, 0);
  assert.deepEqual(attempts(), [0, 0]);
  await pollRun(run, executionId, 1, 2);
  // Round 1 with the second retry claims with 1*10+2. The finished batch answers done.
  assert.deepEqual(attempts().slice(2), [12, 12]);
  // A round below a stored attempt answers stale and holds the loop open for its 1-second wait.
  const stale = await pollScenario({
    script: { pollCommands: (state) => state },
  });
  const staleRun = await beginRun(stale);
  await splitRun(stale, staleRun.executionId);
  await batchCall(stale, staleRun.executionId, 'issueCommands', 0, 0);
  await batchCall(stale, staleRun.executionId, 'issueCommands', 1, 0);
  await pollRun(stale, staleRun.executionId, 2, 0);
  const answer = await pollRun(stale, staleRun.executionId, 0, 0);
  assert.equal(answer.done, false);
  assert.equal(answer.waitSeconds, 1);
});

test('G7: the execution waits for its devices and runs again before done', async () => {
  const run = await pollScenario({ script: { pollCommands: settleOne } });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'issueCommands', 0, 0);
  await batchCall(run, executionId, 'issueCommands', 1, 0);
  await pollRun(run, executionId, 0, 0);
  assert.equal(run.database.stateOf(executionId).status, 'awaiting-devices');
  const answer = await pollRun(run, executionId, 1, 0);
  assert.equal(answer.done, true);
  assert.equal(run.database.stateOf(executionId).status, 'running');
  // The final file of every poll batch carries no issued entry and records the row.
  for (const batch of [0, 1]) {
    const file = await run.store.readJson(
      batchResultsPath(run.jobId, executionId, 'pollCommands', batch),
      1_000_000,
    );
    assert.equal(file.issued, undefined);
  }
  assert.deepEqual(await finalizeRun(run, executionId), {
    status: 'completed',
    successCount: 3,
    failureCount: 0,
  });
});

test('a poll batch without an issued entry writes its final file and finishes', async () => {
  // d2 fails the issue step, so its batch holds no waiting item: the first poll round copies the
  // failure into the poll final file and finishes the batch (card 6b scope item 1).
  const run = await pollScenario({
    items: [{ d1: {} }, { d2: {} }, { d3: {} }],
    batchSize: 3,
    script: { issueFailure: new Set(['d2']) },
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  assert.deepEqual(await batchCall(run, executionId, 'issueCommands', 0, 0), {
    outcome: 'succeeded',
    successCount: 2,
    failureCount: 1,
  });
  assert.deepEqual(await pollRun(run, executionId, 0, 0), {
    done: false,
    waitSeconds: 15,
  });
  // The batch waits for d1 and d3, so its poll final file does not exist yet.
  assert.equal(
    await run.store.exists(
      batchResultsPath(run.jobId, executionId, 'pollCommands', 0),
    ),
    false,
  );
});

test('a poll round records a round file and a repeated call reads it', async () => {
  const run = await pollScenario({ script: { pollCommands: settleOne } });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'issueCommands', 0, 0);
  await batchCall(run, executionId, 'issueCommands', 1, 0);
  await pollRun(run, executionId, 0, 0);
  // Batch 0 settles one item of two and writes round 1; batch 1 settles its one item and finishes.
  assert.equal(
    await run.store.exists(
      batchResultsRoundPath(run.jobId, executionId, 'pollCommands', 0, 1),
    ),
    true,
  );
  assert.equal(
    await run.store.exists(
      batchResultsPath(run.jobId, executionId, 'pollCommands', 1),
    ),
    true,
  );
  // A repeated call of the same round reads the published round file and runs no second handler:
  // the file is the one progress file of the round (review round 2, R3).
  const calls = run.calls.poll.length;
  const files = await readdir(
    join(location, 'jobs', run.jobId, executionId, 'pollCommands'),
  );
  assert.deepEqual(await pollRun(run, executionId, 0, 0), {
    done: false,
    waitSeconds: 15,
  });
  assert.equal(run.calls.poll.length, calls);
  assert.deepEqual(
    await readdir(
      join(location, 'jobs', run.jobId, executionId, 'pollCommands'),
    ),
    files,
  );
  // A retry at a later attempt of the same round replays the file too.
  assert.deepEqual(await pollRun(run, executionId, 0, 1), {
    done: false,
    waitSeconds: 15,
  });
  assert.equal(run.calls.poll.length, calls);
});

test('a poll round records its counts on the open batch row, a repeated round sends the same counts, and a stale attempt writes nothing', async () => {
  const items = Array.from({ length: 20 }, (_, index) => ({
    [`d${index + 1}`]: {},
  }));
  const settleTwoOfTwenty = (state) => {
    const waiting = state.issued ?? [];
    if (waiting.length !== 20) return state;
    return {
      success: waiting.slice(0, 2).map((entry) => ({
        [Object.keys(entry)[0]]: { commandState: 'executed' },
      })),
      failure: [],
      issued: waiting.slice(2),
    };
  };
  const run = await pollScenario({
    items,
    batchSize: 20,
    script: { pollCommands: settleTwoOfTwenty },
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'issueCommands', 0, 0);
  const recorded = () =>
    run.database.calls.filter(
      (call) => call.name === 'record_job_execution_poll_round',
    );
  await pollRun(run, executionId, 0, 0);
  assert.deepEqual(
    recorded().map((call) => call.values),
    [[run.customerId, executionId, 'pollCommands', 0, 0, 2, 0, 0, 0, 0, 0]],
  );
  assert.ok(recorded()[0].inTransaction);
  assert.equal(
    run.database.batchOf(executionId, 'pollCommands', 0).successCount,
    2,
  );
  // The next round settles no new command and sends the same counts.
  await pollRun(run, executionId, 1, 0);
  assert.deepEqual(
    recorded().map((call) => call.values),
    [
      [run.customerId, executionId, 'pollCommands', 0, 0, 2, 0, 0, 0, 0, 0],
      [run.customerId, executionId, 'pollCommands', 0, 10, 2, 0, 0, 0, 0, 0],
    ],
  );
  assert.equal(
    run.database.batchOf(executionId, 'pollCommands', 0).successCount,
    2,
  );
  assert.equal(
    run.database.batchOf(executionId, 'pollCommands', 0).failureCount,
    0,
  );
  // A stale attempt sends no counts and writes no round file.
  const stale = await pollScenario({
    items,
    batchSize: 20,
    script: { pollCommands: settleTwoOfTwenty },
  });
  const staleRun = await beginRun(stale);
  await splitRun(stale, staleRun.executionId);
  await batchCall(stale, staleRun.executionId, 'issueCommands', 0, 0);
  await pollRun(stale, staleRun.executionId, 2, 0);
  const calls = stale.database.countOf('record_job_execution_poll_round');
  assert.equal(calls, 1);
  const answer = await pollRun(stale, staleRun.executionId, 0, 0);
  assert.equal(answer.done, false);
  assert.equal(
    stale.database.countOf('record_job_execution_poll_round'),
    calls,
  );
  assert.equal(
    await stale.store.exists(
      batchResultsRoundPath(
        stale.jobId,
        staleRun.executionId,
        'pollCommands',
        0,
        1,
      ),
    ),
    false,
  );
  assert.equal(
    stale.database.batchOf(staleRun.executionId, 'pollCommands', 0)
      .successCount,
    2,
  );
});

test('a failed poll round write leaves no file, and the retry writes it', async () => {
  const run = await pollScenario({ script: { pollCommands: settleOne } });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'issueCommands', 0, 0);
  await batchCall(run, executionId, 'issueCommands', 1, 0);
  const write = run.store.writeJson.bind(run.store);
  run.store.writeJson = async (path, value, max) => {
    if (path.includes('.round')) throw new Error('The store is down.');
    return write(path, value, max);
  };
  // A store failure stops the round with the 503 refusal and leaves no partial file.
  await assert.rejects(
    () => pollRun(run, executionId, 0, 0),
    (error) => {
      assert.equal(error.statusCode, 503);
      assert.equal(error.code, 'job-step-unavailable');
      return true;
    },
  );
  assert.equal(
    await run.store.exists(
      batchResultsRoundPath(run.jobId, executionId, 'pollCommands', 0, 1),
    ),
    false,
  );
  // A retry at the next attempt reads the input again and writes the round (a GET is safe).
  run.store.writeJson = write;
  await pollRun(run, executionId, 0, 1);
  assert.equal(
    await run.store.exists(
      batchResultsRoundPath(run.jobId, executionId, 'pollCommands', 0, 1),
    ),
    true,
  );
});

test('an at-least-once poll after the execution ended answers done and writes nothing', async () => {
  const run = await pollScenario({ script: { pollCommands: settleAll } });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'issueCommands', 0, 0);
  await batchCall(run, executionId, 'issueCommands', 1, 0);
  await pollRun(run, executionId, 0, 0);
  await finalizeRun(run, executionId);
  const changes = () =>
    run.database.calls.filter((call) =>
      [
        'start_job_execution_step',
        'claim_job_execution_batch',
        'finish_job_execution_batch',
        'set_job_execution_awaiting',
      ].includes(call.name),
    ).length;
  const calls = changes();
  const files = await readdir(
    join(location, 'jobs', run.jobId, executionId, 'pollCommands'),
  );
  assert.deepEqual(await pollRun(run, executionId, 9, 0), {
    done: true,
    waitSeconds: 0,
  });
  assert.equal(changes(), calls);
  assert.deepEqual(
    await readdir(
      join(location, 'jobs', run.jobId, executionId, 'pollCommands'),
    ),
    files,
  );
});

test('a retried poll after its step turned terminal answers done without a start', async () => {
  const run = await pollScenario({ script: { pollCommands: settleAll } });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'issueCommands', 0, 0);
  await batchCall(run, executionId, 'issueCommands', 1, 0);
  await pollRun(run, executionId, 0, 0);
  // A finalize that wrote the step rows and then failed its summary leaves a terminal step on a
  // running execution. The repeated poll answers done and starts no step.
  run.database
    .stateOf(executionId)
    .steps.find((step) => step.name === 'pollCommands').status = 'succeeded';
  const calls = run.database.countOf('start_job_execution_step');
  assert.deepEqual(await pollRun(run, executionId, 1, 0), {
    done: true,
    waitSeconds: 0,
  });
  assert.equal(run.database.countOf('start_job_execution_step'), calls);
});

/** The credential cipher of a frame test: it opens any envelope into an opaque handle. */
function credentialOf() {
  return {
    open() {
      return {};
    },
    close() {
      return undefined;
    },
  };
}

/** One `deviceCommand` job of the production family over a fake reader and the real frame. */
async function commandFrameScenario(reader, over = {}) {
  const jobId = randomUUID();
  const customerId = 'C0stepfixture01';
  const correlationId = randomUUID();
  const items = over.items ?? [{ 'dev-1': {} }, { 'dev-2': {} }];
  const batchSize = over.batchSize ?? items.length;
  const clock = { now: pollStamp };
  const definitions = deviceJobTypes({
    database: { query: (text, values) => run.database.query(text, values) },
    credential: credentialOf(),
    reader,
    publication: { publish: async () => undefined },
    now: () => clock.now,
  });
  const definition = definitions.find(
    (entry) => entry.type === 'deviceCommand',
  );
  const run = await scenario({
    jobId,
    customerId,
    items: [],
    batchSize,
    writeConfig: false,
    type: 'deviceCommand',
    definition,
    types: new Map([['deviceCommand', definition]]),
    now: () => clock.now,
  });
  await run.store.writeJson(
    `${jobId}/jobConfig.json`,
    {
      type: 'deviceCommand',
      createdBy: 'test',
      createdOn: pollStamp.toISOString(),
      options: { action: 'powerwash', roundSize: 2, ...(over.options ?? {}) },
      data: { devices: items },
      jobId,
      customerId,
      batchSize,
      correlationId,
    },
    1_000_000,
  );
  return { ...run, clock };
}

/** The accepted entry that the production issue step writes for one device (review R1). */
function acceptedEntry(commandId) {
  return {
    commandId,
    commandState: 'pending-delivery',
    observedAt: pollStamp.toISOString(),
    pollAfter: '2026-12-12T10:00:15.000Z',
    pollDeadlineAt: '2027-01-11T10:00:00.000Z',
    pollCount: 0,
  };
}

test('cancel before send: a command job cancelled before its first request sends nothing', async () => {
  const sent = [];
  const holder = {};
  const reader = {
    async issueDeviceCommands(credential, customer, commands, signal, options) {
      // The person cancels after the round claim and the token mint, before the request leaves.
      run.database.cancel(holder.executionId);
      await options.onSend(commands.map((command) => command.deviceId));
      sent.push(commands.map((command) => command.deviceId));
      return { succeeded: new Map(), failed: new Map() };
    },
  };
  const run = await commandFrameScenario(reader);
  const executionId = (await beginRun(run)).executionId;
  holder.executionId = executionId;
  await splitRun(run, executionId);
  assert.deepEqual(await batchCall(run, executionId, 'issueCommands', 0, 0), {
    outcome: 'cancelled',
    successCount: 0,
    failureCount: 2,
  });
  assert.deepEqual(sent, [], 'no command reached the Google client');
  const file = await run.store.readJson(
    batchResultsPath(run.jobId, executionId, 'issueCommands', 0),
    1_000_000,
  );
  assert.deepEqual(file.failure, [
    { 'dev-1': { error: 'cancelled' } },
    { 'dev-2': { error: 'cancelled' } },
  ]);
  assert.equal(file.issued, undefined);
});

test('cancel before send: a scheduled command run cancelled before its first request sends nothing', async () => {
  const sent = [];
  const holder = {};
  const reader = {
    async issueDeviceCommands(credential, customer, commands, signal, options) {
      run.database.cancel(holder.executionId);
      await options.onSend(commands.map((command) => command.deviceId));
      sent.push(commands.map((command) => command.deviceId));
      return { succeeded: new Map(), failed: new Map() };
    },
  };
  const run = await commandFrameScenario(reader);
  const begun = await run.frame.run(
    {
      step: 'begin',
      ...run.base,
      kestraExecutionId: `kestra-schedule-${run.jobId}`,
      trigger: 'schedule',
    },
    signal(),
  );
  const beginCall = run.database.calls.find(
    (entry) => entry.name === 'begin_job_execution',
  );
  assert.equal(beginCall.values[2], 'schedule');
  const executionId = begun.executionId;
  holder.executionId = executionId;
  await splitRun(run, executionId);
  assert.deepEqual(await batchCall(run, executionId, 'issueCommands', 0, 0), {
    outcome: 'cancelled',
    successCount: 0,
    failureCount: 2,
  });
  assert.deepEqual(sent, [], 'no scheduled command reached the Google client');
});

test('R1: a cancel recorded during journal preparation still sends no command', async () => {
  const google = fakeGoogle((part) => ({
    status: 200,
    body: { commandId: part.key === 'dev-1' ? '101' : '102' },
  }));
  const clock = testClock();
  class ProductionBatch extends GoogleBatchService {
    constructor() {
      super({ sleep: clock.sleep, now: clock.now, random: clock.random });
    }
    async execute(call) {
      return await super.execute({ ...call, getClient: google.getClient });
    }
  }
  const reader = new GoogleDeviceReader({ batch: new ProductionBatch() });
  const run = await commandFrameScenario(reader);
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  const write = run.store.writeJson.bind(run.store);
  let cancelledAtJournal = false;
  let claimInTransaction = null;
  run.store.writeJson = async (path, value, maximum) => {
    if (
      !cancelledAtJournal &&
      value !== null &&
      typeof value === 'object' &&
      Array.isArray(value.sent)
    ) {
      // The cancel request arrives while the worker writes the sent journal record, after the
      // first cancel read and before the operation-start record (review round 1, R1).
      cancelledAtJournal = true;
      const claim = run.database.calls
        .filter((call) => call.name === 'claim_job_execution_batch')
        .at(-1);
      claimInTransaction = claim?.inTransaction ?? null;
      run.database.cancel(executionId);
    }
    return await write(path, value, maximum);
  };
  assert.deepEqual(await batchCall(run, executionId, 'issueCommands', 0, 0), {
    outcome: 'cancelled',
    successCount: 0,
    failureCount: 2,
  });
  assert.equal(cancelledAtJournal, true, 'the journal write ran');
  assert.equal(
    claimInTransaction,
    true,
    'the cancel read keeps the claim transaction during journal preparation',
  );
  assert.equal(
    google.sent.length,
    0,
    'no Google batch request left the worker',
  );
  const admissions = run.database.calls.filter(
    (call) => call.name === 'begin_job_execution_send',
  );
  assert.equal(admissions.length, 1);
  assert.equal(admissions[0].inTransaction, true);
  assert.equal(
    run.database.batchOf(executionId, 'issueCommands', 0).sendCount,
    undefined,
  );
  const file = await run.store.readJson(
    batchResultsPath(run.jobId, executionId, 'issueCommands', 0),
    1_000_000,
  );
  assert.deepEqual(file.failure, [
    { 'dev-1': { error: 'cancelled' } },
    { 'dev-2': { error: 'cancelled' } },
  ]);
});

test('R1: a reader failure after an accepted command sends no second command', async () => {
  const calls = [];
  let fail = true;
  const reader = {
    async issueDeviceCommands(credential, customer, commands, signal, options) {
      calls.push(commands.map((command) => command.deviceId));
      // The batch service sends one request and answers its parts as they arrive.
      await options.onSend(commands.map((command) => command.deviceId));
      await options.onResponse({
        id: 'dev-1',
        outcome: {
          kind: 'success',
          page: { commandId: '101' },
          pageIndex: 0,
          hasNextPage: false,
        },
      });
      if (fail) {
        fail = false;
        throw new BatchServiceError(
          'malformed-response',
          'The second part is malformed.',
        );
      }
      return { succeeded: new Map(), failed: new Map() };
    },
  };
  const run = await commandFrameScenario(reader);
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await assert.rejects(
    () => batchCall(run, executionId, 'issueCommands', 0, 0),
    (error) => {
      assert.equal(error.statusCode, 503);
      assert.equal(error.code, 'job-step-unavailable');
      return true;
    },
  );
  // The frame writes the round file after the handler returns, so the failed call wrote none.
  assert.equal(
    await run.store.exists(
      batchResultsRoundPath(run.jobId, executionId, 'issueCommands', 0, 1),
    ),
    false,
  );
  // The repeated attempt takes its claim back. The journal holds the accepted answer and the
  // sent request, so no second command leaves and the uncertain item is recorded.
  assert.deepEqual(await batchCall(run, executionId, 'issueCommands', 0, 0), {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 1,
  });
  assert.deepEqual(calls, [['dev-1', 'dev-2']]);
  const file = await run.store.readJson(
    batchResultsPath(run.jobId, executionId, 'issueCommands', 0),
    1_000_000,
  );
  assert.deepEqual(file.issued, [{ 'dev-1': acceptedEntry('101') }]);
  assert.deepEqual(file.failure, [{ 'dev-2': { error: 'ambiguous' } }]);
});

test('R1: a failed round file write sends no second command', async () => {
  const calls = [];
  const reader = {
    async issueDeviceCommands(credential, customer, commands, signal, options) {
      calls.push(commands.map((command) => command.deviceId));
      const succeeded = new Map();
      for (const command of commands) {
        const commandId = command.deviceId === 'dev-1' ? '101' : '102';
        succeeded.set(command.deviceId, [{ commandId }]);
        await options.onResponse({
          id: command.deviceId,
          outcome: {
            kind: 'success',
            page: { commandId },
            pageIndex: 0,
            hasNextPage: false,
          },
        });
      }
      return { succeeded, failed: new Map() };
    },
  };
  const run = await commandFrameScenario(reader);
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  const write = run.store.writeJson.bind(run.store);
  let refused = false;
  run.store.writeJson = async (path, value, maximum) => {
    // The frame's round file fails after every send of the round answered.
    if (!refused && path.endsWith('issueCommands/batchResults0.round1.json')) {
      refused = true;
      throw new Error('The disk refused the round file.');
    }
    return write(path, value, maximum);
  };
  await assert.rejects(
    () => batchCall(run, executionId, 'issueCommands', 0, 0),
    (error) => {
      assert.equal(error.statusCode, 503);
      return true;
    },
  );
  assert.equal(refused, true);
  // The retry reads the journal and sends nothing: the accepted IDs stay 101 and 102.
  assert.deepEqual(await batchCall(run, executionId, 'issueCommands', 0, 0), {
    outcome: 'succeeded',
    successCount: 2,
    failureCount: 0,
  });
  assert.deepEqual(calls, [['dev-1', 'dev-2']]);
  const file = await run.store.readJson(
    batchResultsPath(run.jobId, executionId, 'issueCommands', 0),
    1_000_000,
  );
  assert.deepEqual(
    file.issued.map((entry) => Object.values(entry)[0].commandId),
    ['101', '102'],
  );
});

test('R1/R2: a cancel after a failed issue round keeps the accepted command and cancels the unsent one', async () => {
  const calls = [];
  let fail = true;
  const reader = {
    async issueDeviceCommands(credential, customer, commands, signal, options) {
      calls.push(commands.map((command) => command.deviceId));
      // The request carries one device; the transport fails after its answer.
      await options.onSend(['dev-1']);
      await options.onResponse({
        id: 'dev-1',
        outcome: {
          kind: 'success',
          page: { commandId: '101' },
          pageIndex: 0,
          hasNextPage: false,
        },
      });
      if (fail) {
        fail = false;
        throw new BatchServiceError(
          'malformed-response',
          'The transport stopped after the first part.',
        );
      }
      return { succeeded: new Map(), failed: new Map() };
    },
  };
  const run = await commandFrameScenario(reader);
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await assert.rejects(
    () => batchCall(run, executionId, 'issueCommands', 0, 0),
    (error) => {
      assert.equal(error.statusCode, 503);
      return true;
    },
  );
  // A person cancels the job while the failed attempt is released. The accepted command keeps
  // its answer and the unsent device becomes a cancelled failure, never a second command.
  run.database.stateOf(executionId).cancelRequested = true;
  assert.deepEqual(await batchCall(run, executionId, 'issueCommands', 0, 0), {
    outcome: 'cancelled',
    successCount: 1,
    failureCount: 1,
  });
  assert.deepEqual(calls, [['dev-1', 'dev-2']]);
  const file = await run.store.readJson(
    batchResultsPath(run.jobId, executionId, 'issueCommands', 0),
    1_000_000,
  );
  assert.deepEqual(file.issued, [{ 'dev-1': acceptedEntry('101') }]);
  assert.deepEqual(file.failure, [{ 'dev-2': { error: 'cancelled' } }]);
});

test('R2: the errors branch keeps confirmed outcomes and settles a waiting command interrupted', async () => {
  const observation = (commandId, over = {}) => ({
    commandId,
    state: 'PENDING',
    issuedAt: pollStamp.toISOString(),
    expiresAt: null,
    result: null,
    executedAt: null,
    errorMessage: null,
    ...over,
  });
  const reader = {
    async issueDeviceCommands(credential, customer, commands, signal, options) {
      const succeeded = new Map();
      for (const command of commands) {
        const commandId = command.deviceId === 'dev-1' ? '101' : '102';
        succeeded.set(command.deviceId, [{ commandId }]);
        await options.onResponse({
          id: command.deviceId,
          outcome: {
            kind: 'success',
            page: { commandId },
            pageIndex: 0,
            hasNextPage: false,
          },
        });
      }
      return { succeeded, failed: new Map() };
    },
    async deviceCommands(credential, customer, polls, signal, options) {
      // One command settles and one waits, as the last poll round leaves them.
      const executed = observation('101', {
        state: 'EXECUTED_BY_CLIENT',
        result: 'SUCCESS',
        executedAt: pollStamp.toISOString(),
      });
      const pending = observation('102');
      for (const [id, page] of [
        ['dev-1', executed],
        ['dev-2', pending],
      ])
        await options.onResponse({
          id,
          outcome: { kind: 'success', page, pageIndex: 0, hasNextPage: false },
        });
      return {
        succeeded: new Map([
          ['dev-1', [executed]],
          ['dev-2', [pending]],
        ]),
        failed: new Map(),
      };
    },
  };
  const run = await commandFrameScenario(reader);
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'issueCommands', 0, 0);
  // The first poll is due 15 s after the issue.
  run.clock.now = new Date('2026-12-12T10:00:16.000Z');
  const polled = await run.frame.run(
    { step: 'pollCommands', ...run.base, executionId, round: 0, attempt: 0 },
    signal(),
  );
  assert.equal(polled.done, false);
  // The errors branch ends the polls. The confirmed success stays and the waiting command keeps
  // its ID as an interrupted outcome, because Google holds it.
  const answer = await finalizeRun(run, executionId, true);
  assert.equal(answer.status, 'failed');
  const results = await run.store.readJson(
    resultsPath(run.jobId, executionId),
    1_000_000,
  );
  assert.deepEqual(
    results.success.map((entry) => Object.keys(entry)[0]),
    ['dev-1'],
  );
  const cancelled = results.failure.find(
    (entry) => entry['dev-2'] !== undefined,
  );
  assert.equal(cancelled['dev-2'].error, 'interrupted');
  assert.equal(cancelled['dev-2'].commandId, '102');
});

test('R2: a completed command poll finalizes both settled commands as successes', async () => {
  const reader = {
    async issueDeviceCommands(credential, customer, commands, signal, options) {
      const succeeded = new Map();
      for (const command of commands) {
        const commandId = command.deviceId === 'dev-1' ? '101' : '102';
        succeeded.set(command.deviceId, [{ commandId }]);
        await options.onResponse({
          id: command.deviceId,
          outcome: {
            kind: 'success',
            page: { commandId },
            pageIndex: 0,
            hasNextPage: false,
          },
        });
      }
      return { succeeded, failed: new Map() };
    },
    async deviceCommands(credential, customer, polls, signal, options) {
      const succeeded = new Map();
      for (const poll of polls) {
        const page = {
          commandId: poll.commandId,
          state: 'EXECUTED_BY_CLIENT',
          issuedAt: pollStamp.toISOString(),
          expiresAt: null,
          result: 'SUCCESS',
          executedAt: pollStamp.toISOString(),
          errorMessage: null,
        };
        succeeded.set(poll.deviceId, [page]);
        await options.onResponse({
          id: poll.deviceId,
          outcome: { kind: 'success', page, pageIndex: 0, hasNextPage: false },
        });
      }
      return { succeeded, failed: new Map() };
    },
  };
  const run = await commandFrameScenario(reader);
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'issueCommands', 0, 0);
  run.clock.now = new Date('2026-12-12T10:00:16.000Z');
  assert.deepEqual(
    await run.frame.run(
      { step: 'pollCommands', ...run.base, executionId, round: 0, attempt: 0 },
      signal(),
    ),
    { done: true, waitSeconds: 0 },
  );
  // The completed control keeps both successes and writes no failure.
  const answer = await finalizeRun(run, executionId);
  assert.equal(answer.status, 'completed');
  const results = await run.store.readJson(
    resultsPath(run.jobId, executionId),
    1_000_000,
  );
  assert.deepEqual(
    results.success.map((entry) => Object.keys(entry)[0]),
    ['dev-1', 'dev-2'],
  );
  assert.deepEqual(results.failure, []);
});

test('R2: the errors branch keeps an issue refusal and settles an un-polled command interrupted', async () => {
  const reader = {
    async issueDeviceCommands(credential, customer, commands, signal, options) {
      const succeeded = new Map([['dev-1', [{ commandId: '101' }]]]);
      const failed = new Map([
        [
          'dev-2',
          {
            kind: 'not-found',
            status: 404,
            reason: null,
            attempts: { quota: 0, transient: 0 },
          },
        ],
      ]);
      await options.onResponse({
        id: 'dev-1',
        outcome: {
          kind: 'success',
          page: { commandId: '101' },
          pageIndex: 0,
          hasNextPage: false,
        },
      });
      await options.onResponse({
        id: 'dev-2',
        outcome: { kind: 'failed', failure: failed.get('dev-2') },
      });
      return { succeeded, failed };
    },
  };
  const run = await commandFrameScenario(reader);
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'issueCommands', 0, 0);
  // The poll step never starts. The errors branch reads the issue result file: the refusal keeps
  // its Google code and the accepted command settles interrupted.
  await finalizeRun(run, executionId, true);
  const results = await run.store.readJson(
    resultsPath(run.jobId, executionId),
    1_000_000,
  );
  assert.deepEqual(results.success, []);
  const failures = results.failure.map((entry) => entry[Object.keys(entry)[0]]);
  const waiting = failures.find((entry) => entry.commandId === '101');
  const refused = failures.find((entry) => entry.googleStatus === 404);
  assert.equal(waiting.error, 'interrupted');
  assert.equal(refused.error, 'not-found');
});

test('R2: a cancel settles a waiting command interrupted, not cancelled', async () => {
  const reader = {
    async issueDeviceCommands(credential, customer, commands, signal, options) {
      const succeeded = new Map();
      for (const command of commands) {
        succeeded.set(command.deviceId, [{ commandId: '101' }]);
        await options.onResponse({
          id: command.deviceId,
          outcome: {
            kind: 'success',
            page: { commandId: '101' },
            pageIndex: 0,
            hasNextPage: false,
          },
        });
      }
      return { succeeded, failed: new Map() };
    },
    async deviceCommands(credential, customer, polls, signal) {
      return {
        succeeded: new Map(
          polls.map((poll) => [
            poll.deviceId,
            [
              {
                commandId: poll.commandId,
                state: 'PENDING',
                issuedAt: pollStamp.toISOString(),
                expiresAt: null,
                result: null,
                executedAt: null,
                errorMessage: null,
              },
            ],
          ]),
        ),
        failed: new Map(),
      };
    },
  };
  const run = await commandFrameScenario(reader);
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'issueCommands', 0, 0);
  // A cancel leaves the issued commands to their polls. The errors branch then ends the polls.
  run.database.stateOf(executionId).cancelRequested = true;
  run.clock.now = new Date('2026-12-12T10:00:16.000Z');
  await run.frame.run(
    { step: 'pollCommands', ...run.base, executionId, round: 0, attempt: 0 },
    signal(),
  );
  await finalizeRun(run, executionId, true);
  const results = await run.store.readJson(
    resultsPath(run.jobId, executionId),
    1_000_000,
  );
  assert.deepEqual(results.success, []);
  const failures = results.failure.map((entry) => entry[Object.keys(entry)[0]]);
  assert.deepEqual(
    failures.map((entry) => entry.error),
    ['interrupted', 'interrupted'],
  );
});

/**
 * Follow-up P3 guard G1: an issue batch file holds no success and no failure, only issued
 * commands, and the batch row counts those commands as successes. A replay after a cancelled
 * finalize answers the stored batch outcome and sends nothing again.
 */
test('G1: an issued-only issue batch replay after a cancel answers succeeded', async () => {
  const run = await pollScenario({ script: { pollCommands: settleAll } });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  assert.deepEqual(await batchCall(run, executionId, 'issueCommands', 0, 0), {
    outcome: 'succeeded',
    successCount: 2,
    failureCount: 0,
  });
  run.database.cancel(executionId);
  // Batch 1 was never sent, so the cancel settles its one item.
  assert.deepEqual(await batchCall(run, executionId, 'issueCommands', 1, 0), {
    outcome: 'cancelled',
    successCount: 0,
    failureCount: 1,
  });
  assert.deepEqual(await pollRun(run, executionId, 0, 0), {
    done: true,
    waitSeconds: 0,
  });
  assert.deepEqual(await finalizeRun(run, executionId), {
    status: 'cancelled',
    successCount: 2,
    failureCount: 1,
  });
  const row = run.database.batchOf(executionId, 'issueCommands', 0);
  assert.equal(row.status, 'succeeded');
  assert.equal(row.successCount, 2);
  const replay = await batchCall(run, executionId, 'issueCommands', 0, 0);
  assert.equal(replay.outcome, 'succeeded');
  assert.equal(run.calls.issue.length, 1, 'the replay sends nothing again');
});

test('R2: error finalization keeps a journal-only accepted command and marks a sent-unanswered item ambiguous', async () => {
  for (const cancelRequested of [false, true]) {
    const reader = {
      async issueDeviceCommands(
        credential,
        customer,
        commands,
        signal,
        options,
      ) {
        // Both requests leave; the first answers, then the next part is malformed.
        await options.onSend(commands.map((command) => command.deviceId));
        await options.onResponse({
          id: 'dev-1',
          outcome: {
            kind: 'success',
            page: { commandId: '101' },
            pageIndex: 0,
            hasNextPage: false,
          },
        });
        throw new BatchServiceError(
          'malformed-response',
          'The second part is malformed.',
        );
      },
    };
    const run = await commandFrameScenario(reader);
    const { executionId } = await beginRun(run);
    await splitRun(run, executionId);
    await assert.rejects(
      () => batchCall(run, executionId, 'issueCommands', 0, 0),
      (error) => {
        assert.equal(error.statusCode, 503);
        return true;
      },
    );
    // No canonical issue round exists; only the send/answer journal records the round.
    assert.equal(
      await run.store.exists(
        batchResultsRoundPath(run.jobId, executionId, 'issueCommands', 0, 1),
      ),
      false,
    );
    if (cancelRequested)
      run.database.stateOf(executionId).cancelRequested = true;
    await finalizeRun(run, executionId, true);
    const results = await run.store.readJson(
      resultsPath(run.jobId, executionId),
      1_000_000,
    );
    assert.deepEqual(results.success, []);
    const values = new Map(
      results.failure.map((entry) => [
        Object.keys(entry)[0],
        entry[Object.keys(entry)[0]],
      ]),
    );
    // The accepted command keeps its ID as interrupted. The sent-unanswered device is ambiguous,
    // not a cancelled item, because its request left the worker.
    assert.equal(values.get('dev-1').error, 'interrupted');
    assert.equal(values.get('dev-1').commandId, '101');
    assert.equal(values.get('dev-2').error, 'ambiguous');
  }
});

test('R2: error finalization merges every completed issue round and the journal', async () => {
  const devices = ['dev-1', 'dev-2', 'dev-3', 'dev-4', 'dev-5', 'dev-6'];
  for (const cancelRequested of [false, true]) {
    let calls = 0;
    const reader = {
      async issueDeviceCommands(
        credential,
        customer,
        commands,
        signal,
        options,
      ) {
        calls += 1;
        await options.onSend(commands.map((command) => command.deviceId));
        for (const command of commands) {
          const number = Number(command.deviceId.slice(4));
          // One definite refusal of the first round keeps its Google code through the merge.
          if (command.deviceId === 'dev-2') {
            await options.onResponse({
              id: command.deviceId,
              outcome: {
                kind: 'failed',
                failure: {
                  kind: 'not-found',
                  status: 404,
                  reason: null,
                  attempts: { quota: 0, transient: 0 },
                },
              },
            });
            continue;
          }
          await options.onResponse({
            id: command.deviceId,
            outcome: {
              kind: 'success',
              page: { commandId: String(100 + number) },
              pageIndex: 0,
              hasNextPage: false,
            },
          });
          // The third round stops after dev-5 answered and before it returns, so only the journal
          // records dev-5. The first two rounds wrote canonical round files.
          if (calls === 3 && command.deviceId === 'dev-5')
            throw new BatchServiceError(
              'malformed-response',
              'The transport stopped after the fifth part.',
            );
        }
        return { succeeded: new Map(), failed: new Map() };
      },
    };
    const run = await commandFrameScenario(reader, {
      items: devices.map((deviceId) => ({ [deviceId]: {} })),
    });
    const { executionId } = await beginRun(run);
    await splitRun(run, executionId);
    await assert.rejects(
      () => batchCall(run, executionId, 'issueCommands', 0, 0),
      (error) => {
        assert.equal(error.statusCode, 503);
        return true;
      },
    );
    for (const round of [1, 2])
      assert.equal(
        await run.store.exists(
          batchResultsRoundPath(
            run.jobId,
            executionId,
            'issueCommands',
            0,
            round,
          ),
        ),
        true,
      );
    assert.equal(
      await run.store.exists(
        batchResultsRoundPath(run.jobId, executionId, 'issueCommands', 0, 3),
      ),
      false,
    );
    if (cancelRequested)
      run.database.stateOf(executionId).cancelRequested = true;
    await finalizeRun(run, executionId, true);
    const results = await run.store.readJson(
      resultsPath(run.jobId, executionId),
      1_000_000,
    );
    assert.deepEqual(results.success, []);
    const values = new Map(
      results.failure.map((entry) => [
        Object.keys(entry)[0],
        entry[Object.keys(entry)[0]],
      ]),
    );
    // Every accepted command of every round and of the journal keeps its ID. The refusal of the
    // first round keeps its Google code.
    for (const device of ['dev-1', 'dev-3', 'dev-4', 'dev-5']) {
      const number = Number(device.slice(4));
      assert.equal(values.get(device).error, 'interrupted', device);
      assert.equal(values.get(device).commandId, String(100 + number), device);
    }
    assert.equal(values.get('dev-2').error, 'not-found');
    assert.equal(values.get('dev-2').googleStatus, 404);
    // The last device left without an answer: ambiguous, never a second command or a cancellation.
    assert.equal(values.get('dev-6').error, 'ambiguous');
  }
});

test('R3: a held poll handler refuses a duplicate and publishes no round', async () => {
  let release;
  let entered;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const run = await pollScenario({
    script: {
      pollCommands: async (state) => {
        entered();
        await gate;
        return settleOne(state);
      },
    },
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'issueCommands', 0, 0);
  await batchCall(run, executionId, 'issueCommands', 1, 0);
  // The owner holds its handler before it publishes any round file: a live duplicate must refuse.
  const owner = pollRun(run, executionId, 0, 0);
  await started;
  const batch = run.database.batchOf(executionId, 'pollCommands', 0);
  assert.equal(batch.status, 'running');
  assert.equal(batch.releasedAttempt, null);
  await assert.rejects(
    () => pollRun(run, executionId, 0, 0),
    (error) => {
      assert.equal(error.statusCode, 409);
      assert.equal(error.code, 'step-busy');
      return true;
    },
  );
  assert.equal(run.calls.poll.length, 1);
  assert.equal(batch.status, 'running');
  assert.equal(batch.releasedAttempt, null);
  release();
  const answer = await owner;
  assert.deepEqual(answer, { done: false, waitSeconds: 15 });
  // The owner polled both batches; the refused duplicate added no handler call.
  assert.equal(run.calls.poll.length, 2);
});

test('R3: a lost waiting answer replays its published round at the same attempt', async () => {
  const run = await pollScenario({
    items: [{ d1: {} }, { d2: {} }, { d3: {} }],
    batchSize: 3,
    script: { pollCommands: settleOne },
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'issueCommands', 0, 0);
  // The round settles d1 and leaves d2 and d3 waiting. Its answer is lost after the file landed.
  assert.deepEqual(await pollRun(run, executionId, 0, 0), {
    done: false,
    waitSeconds: 15,
  });
  const calls = run.calls.poll.length;
  // The exact body replay reads the published round, answers the same wait, and polls nothing.
  assert.deepEqual(await pollRun(run, executionId, 0, 0), {
    done: false,
    waitSeconds: 15,
  });
  assert.equal(run.calls.poll.length, calls);
  assert.equal(
    run.database.batchOf(executionId, 'pollCommands', 0).status,
    'running',
  );
  assert.equal(run.database.stateOf(executionId).status, 'awaiting-devices');
});

test('R3: a later-batch failure leaves the same-round retry able to finish', async () => {
  const run = await pollScenario({
    items: [{ d1: {} }, { d2: {} }, { d3: {} }, { d4: {} }],
    batchSize: 2,
    script: { pollCommands: settleOne },
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'issueCommands', 0, 0);
  await batchCall(run, executionId, 'issueCommands', 1, 0);
  // Batch 0 publishes its waiting round. The round-file write of batch 1 fails once.
  const write = run.store.writeJson.bind(run.store);
  let refused = false;
  run.store.writeJson = async (path, value, maximum) => {
    if (!refused && path.endsWith('pollCommands/batchResults1.round1.json')) {
      refused = true;
      throw new Error('The store is down.');
    }
    return write(path, value, maximum);
  };
  await assert.rejects(
    () => pollRun(run, executionId, 0, 0),
    (error) => {
      assert.equal(error.statusCode, 503);
      return true;
    },
  );
  assert.equal(
    await run.store.exists(
      batchResultsRoundPath(run.jobId, executionId, 'pollCommands', 0, 1),
    ),
    true,
  );
  const released = run.database.batchOf(executionId, 'pollCommands', 1);
  assert.equal(released.releasedAttempt, 0);
  // The identical retry replays batch 0 and runs the handler of batch 1 only.
  assert.deepEqual(await pollRun(run, executionId, 0, 0), {
    done: false,
    waitSeconds: 15,
  });
  assert.deepEqual(
    run.calls.poll.map((call) => call.batch),
    [0, 1, 1],
  );
  assert.equal(
    await run.store.exists(
      batchResultsRoundPath(run.jobId, executionId, 'pollCommands', 1, 1),
    ),
    true,
  );
});

/* --------------------------------------------------------------------------------------------- */
/* Card 9b: the F1 to F6 frame changes                                                            */
/* --------------------------------------------------------------------------------------------- */

/** The type key of the import-shaped fixture. No production source imports it. */
const FRAME_IMPORT_TYPE = 'deviceImportValidate';

/**
 * An import-shaped type of the F1 to F6 frame tests (card 9b scope item 2). It reads its items from
 * a `readSource` single step in place of jobConfig `data` (F1), sends only the picked items of
 * `selectStale` (F2), reads an earlier step through `context.result` (F3), names its own status
 * from its outputs (F6), and its `outputs` hold the `readSource` result (F5). No production source
 * imports it.
 */
function importFrameType(over = {}) {
  const seen = { sent: [], applied: [], read: [], validated: [] };
  const statuses = over.statuses ?? {};
  const single = (name, answer) => ({
    async run(context, files) {
      seen.read.push(name);
      return await answer(context, files);
    },
  });
  return {
    seen,
    definition: {
      type: FRAME_IMPORT_TYPE,
      dataKey: 'devices',
      itemActions: null,
      steps: [
        'selectStale',
        'fetchFromApi',
        'updateEntityCache',
        'validateRows',
      ],
      before: ['readSource'],
      resultStep: 'validateRows',
      splitItems: async (files) => {
        const file = await files.result('readSource', 0);
        const candidates =
          file?.success[0]?.['upload.csv']?.['candidates'] ?? [];
        return candidates.map((row) => ({ [row.deviceId]: { row: row.row } }));
      },
      handlers: {
        readSource: single(
          'readSource',
          over.readSource ??
            (() => ({
              success: [
                {
                  'upload.csv': {
                    candidates: [
                      { deviceId: 'dev-1', row: 2 },
                      { deviceId: 'dev-2', row: 3 },
                    ],
                  },
                },
              ],
              failure: [],
            })),
        ),
        selectStale: {
          rounds: (items) => (items.length === 0 ? [] : [items]),
          async sendRound(group) {
            const success = group.map((item) => {
              const id = Object.keys(item)[0];
              return { [id]: { stale: statuses[id] === true } };
            });
            return { success, failure: [] };
          },
        },
        fetchFromApi: {
          input: 'selectStale',
          pick: (value) => value['stale'] === true,
          rounds: (items) => (items.length === 0 ? [] : [items]),
          async sendRound(group) {
            const success = group.map((item) => {
              const id = Object.keys(item)[0];
              seen.sent.push(id);
              return { [id]: { currentValue: `google-${id}` } };
            });
            return { success, failure: [] };
          },
        },
        updateEntityCache: {
          input: 'fetchFromApi',
          async apply(success) {
            const applied = success.map((item) => {
              const id = Object.keys(item)[0];
              seen.applied.push(id);
              return { [id]: { cached: true } };
            });
            return { success: applied, failure: [] };
          },
        },
        validateRows: {
          rounds: (items) => (items.length === 0 ? [] : [items]),
          async sendRound(group, context) {
            // F3: the read failures of the earlier step of this batch.
            const read = await context.result('fetchFromApi');
            seen.validated.push(read === null ? null : read.success.length);
            const success = group.map((item) => {
              const id = Object.keys(item)[0];
              const proposes = over.proposes?.(id) ?? true;
              return { [id]: { row: item[id]['row'], proposes } };
            });
            return { success, failure: [] };
          },
        },
      },
      outputs: (context) => {
        const source = context.stepResults.get('readSource');
        const rows = context.stepResults.get('validateRows');
        return {
          counts: {
            rows: source?.success.length ?? 0,
            proposed: rows?.success.length ?? 0,
            rejected: rows?.failure.length ?? 0,
          },
          refusal: source?.failure.length
            ? (Object.values(source.failure[0])[0]?.['code'] ?? null)
            : null,
        };
      },
      status: (arrays, outputs) => {
        const counts = outputs['counts'] ?? {};
        return (counts['proposed'] ?? 0) === 0 && (counts['rejected'] ?? 0) > 0
          ? 'completed-with-errors'
          : 'completed';
      },
      ...(over.stepIndex === undefined ? {} : { stepIndex: over.stepIndex }),
    },
  };
}

/** An import-shaped run: the job row, its jobConfig with an empty item list, and the frame. */
async function importScenario(over = {}) {
  const jobId = randomUUID();
  const customerId = 'C0importfixture1';
  const correlationId = randomUUID();
  const batchSize = over.batchSize ?? 2;
  const fixture = over.type ?? importFrameType(over);
  const database = fakeDatabase([
    {
      jobId,
      customerId,
      type: FRAME_IMPORT_TYPE,
      batchSize,
    },
  ]);
  const store = await createJobFileStore({ location });
  const frame = new JobStepFrame({
    database,
    store,
    types: new Map([[FRAME_IMPORT_TYPE, fixture.definition]]),
  });
  await store.writeJson(
    `${jobId}/jobConfig.json`,
    {
      type: FRAME_IMPORT_TYPE,
      createdBy: 'import-fixture',
      createdOn: new Date().toISOString(),
      options: over.options ?? { mode: 'sync-changes' },
      data: { devices: [] },
      jobId,
      customerId,
      batchSize,
      correlationId,
    },
    1_000_000,
  );
  return {
    jobId,
    customerId,
    correlationId,
    fixture,
    database,
    store,
    frame,
    base: { customerId, jobId, correlationId },
  };
}

test('F1: splitItems supplies the items of a type whose jobConfig data is empty', async () => {
  const run = await importScenario();
  const { executionId } = await beginRun(run);
  // The single `before` step runs first and writes the file that `splitItems` reads.
  await batchCall(run, executionId, 'readSource', 0, 0);
  const answer = await splitRun(run, executionId);
  assert.deepEqual(answer.batches, [0]);
  assert.deepEqual(answer.steps, [
    'selectStale',
    'fetchFromApi',
    'updateEntityCache',
    'validateRows',
  ]);
  // The batch file of `selectStale`, the data step, holds the two candidate items in file order.
  const file = await run.store.readJson(
    batchPath(run.jobId, executionId, 'selectStale', 0),
    1_000_000,
  );
  assert.deepEqual(file, {
    batch: 0,
    devices: [{ 'dev-1': { row: 2 } }, { 'dev-2': { row: 3 } }],
  });
});

test('F1: splitItems refuses an item that is not one keyed object', async () => {
  const fixture = importFrameType();
  fixture.definition.splitItems = () => [
    { 'dev-1': { row: 2 }, 'dev-2': { row: 3 } },
  ];
  const run = await importScenario({ type: fixture });
  const { executionId } = await beginRun(run);
  await batchCall(run, executionId, 'readSource', 0, 0);
  assert.deepEqual(await refusal(splitRun(run, executionId)), {
    statusCode: 409,
    code: 'job-config-mismatch',
  });
});

test('F2: fetchFromApi sends the picked items of selectStale only', async () => {
  const run = await importScenario({
    statuses: { 'dev-1': true, 'dev-2': true },
  });
  const { executionId } = await beginRun(run);
  await batchCall(run, executionId, 'readSource', 0, 0);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'selectStale', 0, 0);
  await batchCall(run, executionId, 'fetchFromApi', 0, 0);
  // Both candidate rows are stale, so both are sent.
  assert.deepEqual(run.fixture.seen.sent, ['dev-1', 'dev-2']);
});

test('F2: a filtered step answers its picked items and succeeds', async () => {
  // Card 9b F2 sends only the picked items, so the step's answer covers fewer items than its batch
  // holds. The card's migration relaxes the batch count rule, and the frame keeps coverage of the
  // picked items (eng-lead ruling 2026-12-14).
  const run = await importScenario({ statuses: { 'dev-1': true } });
  const { executionId } = await beginRun(run);
  await batchCall(run, executionId, 'readSource', 0, 0);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'selectStale', 0, 0);
  // Two candidates in batch 0, one of them stale, so the answer holds one entry of two.
  assert.deepEqual(await batchCall(run, executionId, 'fetchFromApi', 0, 0), {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 0,
  });
  assert.deepEqual(run.fixture.seen.sent, ['dev-1']);
});

test('F2: a filtered step that answers more than its pick is refused', async () => {
  const fixture = importFrameType({ statuses: { 'dev-1': true } });
  // The pick sends dev-1 only, and the handler answers both candidates.
  fixture.definition.handlers.fetchFromApi.sendRound = async () => ({
    success: [
      { 'dev-1': { currentValue: 'google-dev-1' } },
      { 'dev-2': { currentValue: 'google-dev-2' } },
    ],
    failure: [],
  });
  const run = await importScenario({
    type: fixture,
    statuses: { 'dev-1': true },
  });
  const { executionId } = await beginRun(run);
  await batchCall(run, executionId, 'readSource', 0, 0);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'selectStale', 0, 0);
  assert.deepEqual(
    await refusal(batchCall(run, executionId, 'fetchFromApi', 0, 0)),
    { statusCode: 409, code: 'step-output-mismatch' },
  );
});

test('F2: an unfiltered step that answers fewer items than its batch is refused', async () => {
  const fixture = importFrameType();
  // `selectStale` has no input, so it must answer every batch item. It drops dev-2.
  fixture.definition.handlers.selectStale.sendRound = async () => ({
    success: [{ 'dev-1': { stale: false } }],
    failure: [],
  });
  const run = await importScenario({ type: fixture });
  const { executionId } = await beginRun(run);
  await batchCall(run, executionId, 'readSource', 0, 0);
  await splitRun(run, executionId);
  assert.deepEqual(
    await refusal(batchCall(run, executionId, 'selectStale', 0, 0)),
    { statusCode: 409, code: 'step-output-mismatch' },
  );
});

test('F2: an external step with an input and no file refuses step-input-missing', async () => {
  const run = await importScenario({ statuses: { 'dev-1': true } });
  const { executionId } = await beginRun(run);
  await batchCall(run, executionId, 'readSource', 0, 0);
  await splitRun(run, executionId);
  // `selectStale` never ran, so its batchResults file does not exist.
  assert.deepEqual(
    await refusal(batchCall(run, executionId, 'fetchFromApi', 0, 0)),
    {
      statusCode: 409,
      code: 'step-input-missing',
    },
  );
});

test('F3: context.result answers the batchResults of an earlier step of the batch', async () => {
  const run = await importScenario({
    statuses: { 'dev-1': true, 'dev-2': true },
  });
  const { executionId } = await beginRun(run);
  await batchCall(run, executionId, 'readSource', 0, 0);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'selectStale', 0, 0);
  await batchCall(run, executionId, 'fetchFromApi', 0, 0);
  await batchCall(run, executionId, 'updateEntityCache', 0, 0);
  await batchCall(run, executionId, 'validateRows', 0, 0);
  assert.deepEqual(run.fixture.seen.validated, [2]);
});

test('F7: finalize writes the step index of the result batches before results.json', async () => {
  const fixture = importFrameType({
    stepIndex: (context) => ({
      batches: (context.resultBatches ?? []).map(
        (batch) => batch.success.length,
      ),
    }),
  });
  const run = await importScenario({
    type: fixture,
    statuses: { 'dev-1': true, 'dev-2': true },
  });
  const { executionId } = await beginRun(run);
  await batchCall(run, executionId, 'readSource', 0, 0);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'selectStale', 0, 0);
  await batchCall(run, executionId, 'fetchFromApi', 0, 0);
  await batchCall(run, executionId, 'updateEntityCache', 0, 0);
  await batchCall(run, executionId, 'validateRows', 0, 0);
  const done = await finalizeRun(run, executionId);
  assert.equal(done.status, 'completed');
  assert.deepEqual(
    await run.store.readJson(
      stepIndexPath(run.jobId, executionId, 'validateRows'),
      1_000_000,
    ),
    { batches: [2] },
  );
});

test('F7: finalize keeps an existing step index file without failing', async () => {
  const fixture = importFrameType({
    stepIndex: () => ({ written: true }),
  });
  const run = await importScenario({
    type: fixture,
    statuses: { 'dev-1': true, 'dev-2': true },
  });
  const { executionId } = await beginRun(run);
  await batchCall(run, executionId, 'readSource', 0, 0);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'selectStale', 0, 0);
  await batchCall(run, executionId, 'fetchFromApi', 0, 0);
  await batchCall(run, executionId, 'updateEntityCache', 0, 0);
  await batchCall(run, executionId, 'validateRows', 0, 0);
  await run.store.writeJson(
    stepIndexPath(run.jobId, executionId, 'validateRows'),
    { kept: true },
    1_000_000,
  );
  const done = await finalizeRun(run, executionId);
  assert.equal(done.status, 'completed');
  assert.deepEqual(
    await run.store.readJson(
      stepIndexPath(run.jobId, executionId, 'validateRows'),
      1_000_000,
    ),
    { kept: true },
  );
});

test('F4: a refused before step writes no batch and ends the execution failed', async () => {
  const run = await importScenario({
    readSource: () => ({
      success: [],
      failure: [
        {
          'upload.csv': {
            error: 'header-refused',
            code: 'header-refused',
            text: 'The file holds no header row. Export the template and import it again.',
          },
        },
      ],
    }),
  });
  const { executionId } = await beginRun(run);
  // The refusal comes from the single `before` step, which runs before `split`. A single step
  // answers `succeeded` to the call either way, because the frame records its business answer in
  // the file and `finalize` reads it.
  assert.deepEqual(await batchCall(run, executionId, 'readSource', 0, 0), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 1,
  });
  const answer = await splitRun(run, executionId);
  assert.deepEqual(answer, { batches: [], steps: [], tail: [], after: [] });
  assert.equal(
    await run.store.exists(batchPath(run.jobId, executionId, 'selectStale', 0)),
    false,
  );
  const done = await finalizeRun(run, executionId);
  // The refusal code is not a job failure code, so the row records `interrupted` (F4).
  assert.equal(done.status, 'failed');
  const file = await run.store.readJson(
    resultsPath(run.jobId, executionId),
    1_000_000,
  );
  assert.equal(file.outputs.refusal, 'header-refused');
  assert.equal(file.failureCode, 'interrupted');
});

test('R3: a real parser refusal keeps its code and text through frame finalization', async () => {
  const definition = importJobType({
    database: {
      async query() {
        throw new Error('The parser refusal must not reach the database.');
      },
    },
    cipher: {
      open: () => {
        throw new Error('The parser refusal must not open a credential.');
      },
    },
    orgUnits: { readOrgUnitTree: async () => [] },
    reader: { deviceStates: async () => [] },
    cache: {
      setRecords: async () => undefined,
      remove: async () => undefined,
      increment: async () => undefined,
      publish: async () => undefined,
    },
  });
  const run = await importScenario({
    type: { definition },
    options: {
      mode: 'sync-changes',
      statusPermissions: [],
      source: { type: 'csv', name: 'upload.csv' },
    },
  });
  const writer = createCsvWriter();
  const text =
    writer.start() +
    writer.row(DEVICE_EDIT_TEMPLATE_COLUMNS.map((column) => column.header)) +
    'dev-a\n';
  await run.store.write(
    uploadPath(run.jobId),
    [Buffer.from(text, 'utf8')],
    1 << 20,
  );
  const { executionId } = await beginRun(run);
  await batchCall(run, executionId, 'readSource', 0, 0);
  const split = await splitRun(run, executionId);
  assert.deepEqual(split, { batches: [], steps: [], tail: [], after: [] });
  const done = await finalizeRun(run, executionId);
  assert.equal(done.status, 'failed');
  const file = await run.store.readJson(
    resultsPath(run.jobId, executionId),
    1_000_000,
  );
  assert.deepEqual(file.outputs.refusal, {
    code: 'ragged-record',
    text: deviceImportRefusalText('ragged-record'),
  });
});

test('F5: outputs hold the batchResults of the before step', async () => {
  const run = await importScenario({
    statuses: { 'dev-1': true, 'dev-2': true },
  });
  const { executionId } = await beginRun(run);
  await batchCall(run, executionId, 'readSource', 0, 0);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'selectStale', 0, 0);
  await batchCall(run, executionId, 'fetchFromApi', 0, 0);
  await batchCall(run, executionId, 'updateEntityCache', 0, 0);
  await batchCall(run, executionId, 'validateRows', 0, 0);
  const done = await finalizeRun(run, executionId);
  assert.equal(done.status, 'completed');
  const file = await run.store.readJson(
    resultsPath(run.jobId, executionId),
    1_000_000,
  );
  // One success entry of `readSource` reaches the outputs (F5).
  assert.equal(file.outputs.counts.rows, 1);
  assert.equal(file.outputs.counts.proposed, 2);
  assert.equal(file.outputs.refusal, null);
});

test('F6: the status hook answers completed-with-errors for a file whose rows all reject', async () => {
  const fixture = importFrameType({
    statuses: { 'dev-1': true, 'dev-2': true },
  });
  fixture.definition.handlers.validateRows.sendRound = async (group) => ({
    success: [],
    failure: group.map((item) => {
      const id = Object.keys(item)[0];
      return { [id]: { error: 'row-rejected' } };
    }),
  });
  const run = await importScenario({
    type: fixture,
    statuses: { 'dev-1': true, 'dev-2': true },
  });
  const { executionId } = await beginRun(run);
  await batchCall(run, executionId, 'readSource', 0, 0);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'selectStale', 0, 0);
  await batchCall(run, executionId, 'fetchFromApi', 0, 0);
  await batchCall(run, executionId, 'updateEntityCache', 0, 0);
  await batchCall(run, executionId, 'validateRows', 0, 0);
  // `results.json` is written before the summary. The card's migration lets a
  // completed-with-errors execution hold success 0 and a non-zero failure count (eng-lead ruling
  // 2026-12-14), so the summary records the hook's answer.
  const done = await finalizeRun(run, executionId);
  assert.equal(done.status, 'completed-with-errors');
  const file = await run.store.readJson(
    resultsPath(run.jobId, executionId),
    1_000_000,
  );
  // The hook names the status from the type counts: no row proposes and a row rejects.
  assert.equal(file.status, 'completed-with-errors');
  const execution = run.database.stateOf(executionId);
  assert.equal(execution.status, 'completed-with-errors');
  assert.equal(execution.successCount, 0);
  assert.equal(execution.failureCount, 2);
});

test('F6: a cancel keeps cancelled and the hook answers nothing', async () => {
  const run = await importScenario({
    statuses: { 'dev-1': true, 'dev-2': true },
  });
  const { executionId } = await beginRun(run);
  await batchCall(run, executionId, 'readSource', 0, 0);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'selectStale', 0, 0);
  run.database.stateOf(executionId).cancelRequested = true;
  await batchCall(run, executionId, 'fetchFromApi', 0, 0);
  // The type hook never answers for a cancelled execution, and the frame keeps the lead's status.
  const step = run.database
    .stateOf(executionId)
    .steps.find((entry) => entry.name === 'fetchFromApi');
  assert.equal(step.status, 'running');
});

test('begin passes the request trigger to cc.begin_job_execution, default start', async () => {
  const run = await scenario();
  await beginRun(run, 'kestra-trigger-default');
  const [call] = run.database.calls.filter(
    (entry) => entry.name === 'begin_job_execution',
  );
  assert.equal(call.values[2], 'start');

  const scheduled = await scenario();
  const answer = await scheduled.frame.run(
    {
      step: 'begin',
      ...scheduled.base,
      kestraExecutionId: 'kestra-trigger-schedule',
      trigger: 'schedule',
    },
    signal(),
  );
  assert.equal(answer.number, 1);
  const [scheduledCall] = scheduled.database.calls.filter(
    (entry) => entry.name === 'begin_job_execution',
  );
  assert.equal(scheduledCall.values[2], 'schedule');
});

test('Ruling 7: a refused begin writes failed results, records the summary, and runs no step', async () => {
  const run = await scenario();
  run.database.refuseBeginPermission();
  const kestraExecutionId = 'kestra-refused-1';
  const first = await beginRun(run, kestraExecutionId);
  assert.deepEqual(first, {
    executionId: first.executionId,
    number: 1,
    head: [],
    before: [],
  });
  assert.equal(run.database.countOf('start_job_execution_step'), 0);
  assert.equal(run.database.countOf('finalize_job_execution'), 1);
  const finalizeCall = run.database.calls.find(
    (entry) => entry.name === 'finalize_job_execution',
  );
  assert.deepEqual(finalizeCall.values, [
    run.customerId,
    first.executionId,
    'failed',
    0,
    run.items.length,
    'permission-changed',
    0,
    0,
    0,
    0,
  ]);
  const state = run.database.stateOf(first.executionId);
  assert.equal(state.status, 'failed');
  assert.equal(state.failure, 'permission-changed');
  assert.equal(state.failureCount, run.items.length);
  assert.deepEqual(run.spy.sent, []);
  assert.deepEqual(run.spy.applied, []);
  const file = await run.store.readJson(
    resultsPath(run.jobId, first.executionId),
    JOB_RESULTS_MAX_BYTES,
  );
  assert.equal(file.status, 'failed');
  assert.equal(file.failureCode, 'permission-changed');
  assert.deepEqual(file.success, []);
  assert.deepEqual(
    file.failure,
    run.ids.map((id) => ({ [id]: { error: 'permission-changed' } })),
  );
  const dataStep = run.definition.steps[0];
  assert.equal(
    await run.store.exists(
      batchPath(run.jobId, first.executionId, dataStep, 0),
    ),
    false,
  );

  const retry = await beginRun(run, kestraExecutionId);
  assert.deepEqual(retry, first);
  assert.equal(run.database.countOf('start_job_execution_step'), 0);
  assert.equal(run.database.countOf('finalize_job_execution'), 2);
  assert.deepEqual(
    await run.store.readJson(
      resultsPath(run.jobId, first.executionId),
      JOB_RESULTS_MAX_BYTES,
    ),
    file,
  );
});

test('Ruling 2: scheduleClaim calls cc.claim_job_schedule_run and maps the answer and refusal', async () => {
  const run = await scenario();
  const scheduleId = '11111111-1111-4111-8111-111111111111';
  let received;
  run.database.onClaim((values) => {
    received = values;
    return { run: false, reason: 'overlap' };
  });
  const claim = {
    step: 'scheduleClaim',
    customerId: run.customerId,
    jobId: run.jobId,
    scheduleId,
    kestraExecutionId: 'kestra-claim-1',
    dueAt: '2026-12-15T02:00:00-05:00',
  };
  assert.deepEqual(await run.frame.run(claim, new AbortController().signal), {
    run: false,
    reason: 'overlap',
  });
  assert.deepEqual(received, [
    run.customerId,
    run.jobId,
    scheduleId,
    'kestra-claim-1',
    '2026-12-15T02:00:00-05:00',
  ]);

  run.database.onClaim(() => ({ run: true }));
  assert.deepEqual(await run.frame.run(claim, new AbortController().signal), {
    run: true,
  });

  run.database.claimError('22023');
  assert.deepEqual(
    await refusal(run.frame.run(claim, new AbortController().signal)),
    {
      statusCode: 409,
      code: 'job-state-refused',
    },
  );
  run.database.claimError('22007');
  assert.deepEqual(
    await refusal(run.frame.run(claim, new AbortController().signal)),
    {
      statusCode: 400,
      code: 'invalid-payload',
    },
  );
  run.database.claimError(null);
});

test('Ruling 10: expireJobDetails calls cc.expire_job_details once and answers the count', async () => {
  const run = await scenario();
  run.database.setExpire(3);
  assert.deepEqual(
    await run.frame.run(
      { step: 'expireJobDetails' },
      new AbortController().signal,
    ),
    { removed: 3 },
  );
  assert.equal(run.database.countOf('expire_job_details'), 1);

  run.database.setExpire(0);
  assert.deepEqual(
    await run.frame.run(
      { step: 'expireJobDetails' },
      new AbortController().signal,
    ),
    { removed: 0 },
  );
  assert.equal(run.database.countOf('expire_job_details'), 2);

  run.database.fail('expire_job_details');
  assert.deepEqual(
    await refusal(
      run.frame.run({ step: 'expireJobDetails' }, new AbortController().signal),
    ),
    { statusCode: 503, code: 'job-step-unavailable' },
  );
});

test('Ruling 7: split of a terminal execution answers an empty plan and writes no file', async () => {
  const run = await scenario();
  const { executionId } = await beginRun(run);
  run.database.stateOf(executionId).status = 'failed';
  const batchesBefore = run.database.countOf('start_job_execution_step');
  assert.deepEqual(await splitRun(run, executionId), {
    batches: [],
    steps: [],
    tail: [],
    after: [],
  });
  assert.equal(run.database.countOf('start_job_execution_step'), batchesBefore);
  assert.equal(
    await run.store.exists(
      batchPath(run.jobId, executionId, run.definition.steps[0], 0),
    ),
    false,
  );
});

/** RFC 4122 version 5 over the DNS namespace: the derived ID of one follow-up job. */
function expectedFollowUpId(executionId, type) {
  const namespace = Buffer.from('6ba7b8109dad11d180b400c04fd430c8', 'hex');
  const bytes = createHash('sha1')
    .update(namespace)
    .update(`${executionId}:${type}`)
    .digest();
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

const FOLLOW_UP_ACTOR = '44444444-4444-4444-8444-444444444444';

/**
 * The echo scenario with the follow-up SQL of the frame: the requester origin read, the existing
 * row lookup, and `cc.create_full_sync_job`. A created job enters the jobs map, as the function
 * inserts the row in the database.
 */
async function followUpScenario({ followUps, failCreate = false } = {}) {
  const run = await scenario({
    items: [echoItem(1)],
    batchSize: 1,
    add: {
      followUps: followUps ?? (() => [{ type: 'deviceFullSync' }]),
    },
  });
  const calls = [];
  const originalQuery = run.database.query.bind(run.database);
  const createdOn = '2026-12-15T10:00:00.000Z';
  run.database.query = async (text, values = []) => {
    if (text.includes('JOIN cc.application_principals')) {
      calls.push({ kind: 'origin', values });
      return { rows: [{ actor: FOLLOW_UP_ACTOR, version: 2 }] };
    }
    if (text.includes('requested_by::text')) {
      calls.push({ kind: 'lookup', values });
      const row = run.database.jobs.get(values[0]);
      if (!row) return { rows: [] };
      return {
        rows: [
          {
            type: row.type,
            batchSize: row.batchSize,
            createdAt: row.createdAt ?? createdOn,
            requestedBy: row.requestedBy ?? FOLLOW_UP_ACTOR,
            correlationId: row.correlationId ?? run.correlationId,
          },
        ],
      };
    }
    if (/cc\.create_full_sync_job\(/.test(text)) {
      calls.push({ kind: 'create', fn: 'full', values: [...values] });
      if (failCreate)
        throw Object.assign(new Error('refused'), { code: '42501' });
      run.database.jobs.set(values[3], {
        jobId: values[3],
        customerId: values[2],
        type: values[4],
        batchSize: 25,
        createdAt: createdOn,
        requestedBy: FOLLOW_UP_ACTOR,
        correlationId: values[6],
      });
      return {
        rows: [
          {
            result: {
              jobId: values[3],
              displayId: 'REF-701',
              batchSize: 25,
              createdAt: createdOn,
            },
          },
        ],
      };
    }
    if (/cc\.create_job\(/.test(text)) {
      calls.push({ kind: 'create', fn: 'job', values: [...values] });
      throw new Error('a full sync follow-up uses create_full_sync_job');
    }
    return originalQuery(text, values);
  };
  return { ...run, followUpCalls: calls };
}

test('G6 and G7: the followUps hook creates one full sync job with a derived ID and a replay adds none', async () => {
  const hookContexts = [];
  const run = await followUpScenario({
    followUps: async (context) => {
      hookContexts.push(context);
      return [{ type: 'deviceFullSync' }];
    },
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'updateApiData', 0, 0);
  await batchCall(run, executionId, 'updateEntityCache', 0, 0);
  const first = await finalizeRun(run, executionId);
  assert.equal(first.status, 'completed');
  assert.equal(first.successCount, 1);
  const derived = expectedFollowUpId(executionId, 'deviceFullSync');
  assert.deepEqual(first.followUpJobIds, [derived]);
  const creates = run.followUpCalls.filter((call) => call.kind === 'create');
  assert.equal(creates.length, 1);
  assert.equal(creates[0].fn, 'full');
  assert.deepEqual(creates[0].values, [
    FOLLOW_UP_ACTOR,
    2,
    run.customerId,
    derived,
    'deviceFullSync',
    'job_execution',
    run.correlationId,
    null,
  ]);
  assert.equal(hookContexts.length, 1);
  assert.equal(hookContexts[0].status, 'completed');
  assert.equal(hookContexts[0].jobId, run.jobId);
  assert.equal(hookContexts[0].executionId, executionId);
  assert.equal(typeof hookContexts[0].store.exists, 'function');
  const config = await run.store.readJson(jobConfigPath(derived), 1_000_000);
  assert.deepEqual(config, {
    type: 'deviceFullSync',
    createdBy: FOLLOW_UP_ACTOR,
    createdOn: '2026-12-15T10:00:00.000Z',
    options: {},
    data: {},
    jobId: derived,
    customerId: run.customerId,
    batchSize: 25,
    correlationId: run.correlationId,
  });
  // The repeated finalize runs the hook and finds the existing row. No second job is created.
  const second = await finalizeRun(run, executionId);
  assert.deepEqual(second, first);
  assert.equal(
    run.followUpCalls.filter((call) => call.kind === 'create').length,
    1,
  );
  assert.equal(hookContexts.length, 2);
  assert.equal(run.database.jobs.has(derived), true);
});

test('a refused follow-up create creates nothing and keeps the finalize answer', async () => {
  const run = await followUpScenario({ failCreate: true });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'updateApiData', 0, 0);
  await batchCall(run, executionId, 'updateEntityCache', 0, 0);
  const answer = await finalizeRun(run, executionId);
  assert.equal(answer.status, 'completed');
  assert.deepEqual(answer.followUpJobIds, []);
  assert.equal(
    await run.store.exists(
      jobConfigPath(expectedFollowUpId(executionId, 'deviceFullSync')),
    ),
    false,
  );
});

test('a config write failure propagates from finalize and the retry repairs the follow-up configs (R2)', async () => {
  const run = await followUpScenario({
    followUps: () => [{ type: 'deviceFullSync' }, { type: 'userFullSync' }],
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'updateApiData', 0, 0);
  await batchCall(run, executionId, 'updateEntityCache', 0, 0);
  const deviceId = expectedFollowUpId(executionId, 'deviceFullSync');
  const userId = expectedFollowUpId(executionId, 'userFullSync');
  const originalWrite = run.store.writeJson.bind(run.store);
  let configFaults = 0;
  run.store.writeJson = async (path, value, cap) => {
    if (
      path.endsWith('/jobConfig.json') &&
      value &&
      value.type === 'deviceFullSync' &&
      configFaults++ === 0
    )
      throw Object.assign(new Error('one config storage failure'), {
        code: 'EIO',
      });
    return originalWrite(path, value, cap);
  };
  const firstError = await refusal(finalizeRun(run, executionId));
  assert.equal(firstError.statusCode, 503);
  // The parent's stored terminal result exists and stays unchanged across the retry.
  const resultsBefore = await run.store.readJson(
    resultsPath(run.jobId, executionId),
    1_000_000,
  );
  assert.equal(resultsBefore.status, 'completed');
  assert.equal(run.database.executions.get(executionId).status, 'completed');
  assert.equal(run.database.jobs.has(deviceId), true);
  assert.equal(await run.store.exists(jobConfigPath(deviceId)), false);
  const answer = await finalizeRun(run, executionId);
  assert.equal(answer.status, 'completed');
  assert.deepEqual(answer.followUpJobIds, [deviceId, userId]);
  assert.equal(await run.store.exists(jobConfigPath(deviceId)), true);
  assert.equal(await run.store.exists(jobConfigPath(userId)), true);
  const resultsAfter = await run.store.readJson(
    resultsPath(run.jobId, executionId),
    1_000_000,
  );
  assert.deepEqual(resultsAfter, resultsBefore);
  const creates = run.followUpCalls.filter((call) => call.kind === 'create');
  assert.equal(
    creates.filter((call) => call.values[4] === 'deviceFullSync').length,
    1,
  );
  assert.equal(
    creates.filter((call) => call.values[4] === 'userFullSync').length,
    1,
  );
});

test('a lost create answer reconciles by deterministic ID and verifies the config (R2)', async () => {
  const run = await followUpScenario({
    followUps: () => [{ type: 'deviceFullSync' }, { type: 'userFullSync' }],
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'updateApiData', 0, 0);
  await batchCall(run, executionId, 'updateEntityCache', 0, 0);
  const deviceId = expectedFollowUpId(executionId, 'deviceFullSync');
  const userId = expectedFollowUpId(executionId, 'userFullSync');
  const originalQuery = run.database.query.bind(run.database);
  let createFaults = 0;
  run.database.query = async (text, values = []) => {
    const answer = await originalQuery(text, values);
    if (
      /cc\.create_full_sync_job\(/.test(text) &&
      values[4] === 'deviceFullSync' &&
      createFaults++ === 0
    )
      throw Object.assign(new Error('accepted create answer lost'), {
        code: 'ECONNRESET',
      });
    return answer;
  };
  const answer = await finalizeRun(run, executionId);
  assert.equal(answer.status, 'completed');
  assert.deepEqual(answer.followUpJobIds, [deviceId, userId]);
  assert.equal(run.database.jobs.has(deviceId), true);
  assert.equal(await run.store.exists(jobConfigPath(deviceId)), true);
  assert.equal(await run.store.exists(jobConfigPath(userId)), true);
  const config = await run.store.readJson(jobConfigPath(deviceId), 1_000_000);
  assert.equal(config.type, 'deviceFullSync');
  assert.equal(config.jobId, deviceId);
  assert.equal(config.customerId, run.customerId);
});

test('a unique violation recovers only with an existing verified child row (R2)', async () => {
  const recovered = await followUpScenario();
  const { executionId } = await beginRun(recovered);
  await splitRun(recovered, executionId);
  await batchCall(recovered, executionId, 'updateApiData', 0, 0);
  await batchCall(recovered, executionId, 'updateEntityCache', 0, 0);
  const deviceId = expectedFollowUpId(executionId, 'deviceFullSync');
  const originalQuery = recovered.database.query.bind(recovered.database);
  let fault = 0;
  recovered.database.query = async (text, values = []) => {
    const answer = await originalQuery(text, values);
    if (/cc\.create_full_sync_job\(/.test(text) && fault++ === 0)
      throw Object.assign(new Error('duplicate'), { code: '23505' });
    return answer;
  };
  const answer = await finalizeRun(recovered, executionId);
  assert.deepEqual(answer.followUpJobIds, [deviceId]);
  assert.equal(await recovered.store.exists(jobConfigPath(deviceId)), true);

  const missing = await followUpScenario();
  const second = await beginRun(missing);
  await splitRun(missing, second.executionId);
  await batchCall(missing, second.executionId, 'updateApiData', 0, 0);
  await batchCall(missing, second.executionId, 'updateEntityCache', 0, 0);
  const before = missing.database.query.bind(missing.database);
  missing.database.query = async (text, values = []) => {
    if (/cc\.create_full_sync_job\(/.test(text))
      throw Object.assign(new Error('duplicate without row'), {
        code: '23505',
      });
    return before(text, values);
  };
  const refused = await refusal(finalizeRun(missing, second.executionId));
  assert.equal(refused.statusCode, 503);
});

test('a follow-up hook read failure propagates and a retry keeps the parent result (R2)', async () => {
  let fail = true;
  const run = await followUpScenario({
    followUps: async () => {
      if (fail)
        throw Object.assign(new Error('hook read failed'), { code: 'EIO' });
      return [];
    },
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'updateApiData', 0, 0);
  await batchCall(run, executionId, 'updateEntityCache', 0, 0);
  const refused = await refusal(finalizeRun(run, executionId));
  assert.equal(refused.statusCode, 503);
  const results = await run.store.readJson(
    resultsPath(run.jobId, executionId),
    1_000_000,
  );
  assert.equal(results.status, 'completed');
  fail = false;
  const answer = await finalizeRun(run, executionId);
  assert.equal(answer.status, 'completed');
  assert.deepEqual(answer.followUpJobIds, []);
  assert.equal(
    run.followUpCalls.filter((call) => call.kind === 'create').length,
    0,
  );
});

test('row and origin read failures propagate from finalize without dropping follow-ups (R2)', async () => {
  for (const selector of [
    'requested_by::text',
    'JOIN cc.application_principals',
  ]) {
    const run = await followUpScenario();
    const { executionId } = await beginRun(run);
    await splitRun(run, executionId);
    await batchCall(run, executionId, 'updateApiData', 0, 0);
    await batchCall(run, executionId, 'updateEntityCache', 0, 0);
    const derived = expectedFollowUpId(executionId, 'deviceFullSync');
    const originalQuery = run.database.query.bind(run.database);
    let faults = 0;
    run.database.query = async (text, values = []) => {
      if (text.includes(selector) && faults++ === 0)
        throw Object.assign(new Error('read failure'), { code: 'EIO' });
      return originalQuery(text, values);
    };
    const refused = await refusal(finalizeRun(run, executionId));
    assert.equal(refused.statusCode, 503, selector);
    const results = await run.store.readJson(
      resultsPath(run.jobId, executionId),
      1_000_000,
    );
    assert.equal(results.status, 'completed', selector);
    const answer = await finalizeRun(run, executionId);
    assert.equal(answer.status, 'completed', selector);
    assert.deepEqual(answer.followUpJobIds, [derived], selector);
    assert.equal(
      await run.store.exists(jobConfigPath(derived)),
      true,
      selector,
    );
  }
});

test('an existing-row config failure propagates and retry repairs and verifies it (R2)', async () => {
  const run = await followUpScenario();
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'updateApiData', 0, 0);
  await batchCall(run, executionId, 'updateEntityCache', 0, 0);
  const derived = expectedFollowUpId(executionId, 'deviceFullSync');
  run.database.jobs.set(derived, {
    jobId: derived,
    customerId: run.customerId,
    type: 'deviceFullSync',
    batchSize: 25,
    createdAt: '2026-12-15T10:00:00.000Z',
    requestedBy: FOLLOW_UP_ACTOR,
    correlationId: run.correlationId,
  });
  const originalWrite = run.store.writeJson.bind(run.store);
  let faults = 0;
  run.store.writeJson = async (path, value, cap) => {
    if (path === jobConfigPath(derived) && faults++ === 0)
      throw Object.assign(new Error('config write failure'), { code: 'EIO' });
    return originalWrite(path, value, cap);
  };
  const refused = await refusal(finalizeRun(run, executionId));
  assert.equal(refused.statusCode, 503);
  assert.equal(await run.store.exists(jobConfigPath(derived)), false);
  const answer = await finalizeRun(run, executionId);
  assert.deepEqual(answer.followUpJobIds, [derived]);
  assert.equal(await run.store.exists(jobConfigPath(derived)), true);
  assert.equal(
    run.followUpCalls.filter((call) => call.kind === 'create').length,
    0,
  );
});

test('a definitive running refusal reconciles a child that commits after the retry lookup (R2)', async () => {
  for (const type of ['deviceFullSync', 'userFullSync']) {
    const run = await followUpScenario({
      followUps: () => [{ type: 'deviceFullSync' }, { type: 'userFullSync' }],
    });
    const { executionId } = await beginRun(run);
    await splitRun(run, executionId);
    await batchCall(run, executionId, 'updateApiData', 0, 0);
    await batchCall(run, executionId, 'updateEntityCache', 0, 0);
    const deviceId = expectedFollowUpId(executionId, 'deviceFullSync');
    const userId = expectedFollowUpId(executionId, 'userFullSync');
    const originalQuery = run.database.query.bind(run.database);
    const createdOn = '2026-12-15T10:00:00.000Z';
    const runningDetail =
      type === 'deviceFullSync' ? 'device-sync-running' : 'user-sync-running';
    let targetCreates = 0;
    let originalRequest;
    run.database.query = async (text, values = []) => {
      if (/cc\.create_full_sync_job\(/.test(text) && values[4] === type) {
        targetCreates += 1;
        if (targetCreates === 1) {
          originalRequest = [...values];
          throw Object.assign(new Error('lost create answer'), {
            code: 'ECONNRESET',
          });
        }
        // The original create commits after this finalize's initial lookup, and the admission
        // wrapper then refuses the retry because that accepted child is already running.
        run.database.jobs.set(originalRequest[3], {
          jobId: originalRequest[3],
          customerId: originalRequest[2],
          type: originalRequest[4],
          batchSize: 25,
          createdAt: createdOn,
          requestedBy: FOLLOW_UP_ACTOR,
          correlationId: originalRequest[6],
        });
        throw Object.assign(new Error('already running'), {
          code: 'P0001',
          detail: runningDetail,
        });
      }
      return originalQuery(text, values);
    };
    const first = await refusal(finalizeRun(run, executionId));
    assert.equal(first.statusCode, 503, type);
    const resultsBefore = await run.store.readJson(
      resultsPath(run.jobId, executionId),
      1_000_000,
    );
    assert.equal(resultsBefore.status, 'completed', type);
    assert.equal(
      run.database.executions.get(executionId).status,
      'completed',
      type,
    );
    assert.equal(run.database.jobs.has(deviceId), type === 'userFullSync');
    assert.equal(run.database.jobs.has(userId), false);
    const second = await finalizeRun(run, executionId);
    assert.equal(second.status, 'completed', type);
    assert.deepEqual(second.followUpJobIds, [deviceId, userId], type);
    for (const childId of [deviceId, userId]) {
      const row = run.database.jobs.get(childId);
      assert.ok(row, `${type} accepted child ${childId} has a row`);
      const config = await run.store.readJson(
        jobConfigPath(childId),
        1_000_000,
      );
      assert.deepEqual(config, {
        type: row.type,
        createdBy: row.requestedBy,
        createdOn: row.createdAt,
        options: {},
        data: {},
        jobId: childId,
        customerId: run.customerId,
        batchSize: row.batchSize,
        correlationId: row.correlationId,
      });
    }
    assert.deepEqual(
      await run.store.readJson(resultsPath(run.jobId, executionId), 1_000_000),
      resultsBefore,
      type,
    );
    assert.equal(
      run.database.executions.get(executionId).status,
      'completed',
      type,
    );
  }
});

test('a definitive refusal with an unresolved reconciliation lookup propagates (R2)', async () => {
  const run = await followUpScenario();
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'updateApiData', 0, 0);
  await batchCall(run, executionId, 'updateEntityCache', 0, 0);
  const derived = expectedFollowUpId(executionId, 'deviceFullSync');
  const originalQuery = run.database.query.bind(run.database);
  let lookups = 0;
  run.database.query = async (text, values = []) => {
    if (/cc\.create_full_sync_job\(/.test(text))
      throw Object.assign(new Error('already running'), {
        code: 'P0001',
        detail: 'device-sync-running',
      });
    if (text.includes('requested_by::text')) {
      lookups += 1;
      if (lookups === 2)
        throw Object.assign(new Error('lookup failure'), { code: 'EIO' });
    }
    return originalQuery(text, values);
  };
  const refused = await refusal(finalizeRun(run, executionId));
  assert.equal(refused.statusCode, 503);
  const results = await run.store.readJson(
    resultsPath(run.jobId, executionId),
    1_000_000,
  );
  assert.equal(results.status, 'completed');
  assert.equal(run.database.executions.get(executionId).status, 'completed');
  assert.equal(run.database.jobs.has(derived), false);
});

test('a definitive refusal with an absent row still creates nothing (R2)', async () => {
  for (const detail of [
    'device-sync-running',
    'user-sync-running',
    'permission-changed',
  ]) {
    const run = await followUpScenario();
    const { executionId } = await beginRun(run);
    await splitRun(run, executionId);
    await batchCall(run, executionId, 'updateApiData', 0, 0);
    await batchCall(run, executionId, 'updateEntityCache', 0, 0);
    const derived = expectedFollowUpId(executionId, 'deviceFullSync');
    const originalQuery = run.database.query.bind(run.database);
    run.database.query = async (text, values = []) => {
      if (/cc\.create_full_sync_job\(/.test(text))
        throw Object.assign(new Error('refused'), { code: 'P0001', detail });
      return originalQuery(text, values);
    };
    const answer = await finalizeRun(run, executionId);
    assert.deepEqual(answer.followUpJobIds, [], detail);
    assert.equal(run.database.jobs.has(derived), false, detail);
    assert.equal(await run.store.exists(jobConfigPath(derived)), false, detail);
  }
});

test('a definitive refusal reconciliation config failure propagates and retry repairs it (R2)', async () => {
  const run = await followUpScenario();
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'updateApiData', 0, 0);
  await batchCall(run, executionId, 'updateEntityCache', 0, 0);
  const derived = expectedFollowUpId(executionId, 'deviceFullSync');
  const originalQuery = run.database.query.bind(run.database);
  let targetCreates = 0;
  const originalRequestValues = [];
  run.database.query = async (text, values = []) => {
    if (/cc\.create_full_sync_job\(/.test(text)) {
      targetCreates += 1;
      if (targetCreates === 1) {
        originalRequestValues.push(...values);
        run.database.jobs.set(values[3], {
          jobId: values[3],
          customerId: values[2],
          type: values[4],
          batchSize: 25,
          createdAt: '2026-12-15T10:00:00.000Z',
          requestedBy: FOLLOW_UP_ACTOR,
          correlationId: values[6],
        });
        throw Object.assign(new Error('already running'), {
          code: 'P0001',
          detail: 'device-sync-running',
        });
      }
    }
    return originalQuery(text, values);
  };
  const originalWrite = run.store.writeJson.bind(run.store);
  let configFaults = 0;
  run.store.writeJson = async (path, value, cap) => {
    if (path === jobConfigPath(derived) && configFaults++ === 0)
      throw Object.assign(new Error('config write failure'), { code: 'EIO' });
    return originalWrite(path, value, cap);
  };
  const refused = await refusal(finalizeRun(run, executionId));
  assert.equal(refused.statusCode, 503);
  assert.equal(originalRequestValues[3], derived);
  const resultsBefore = await run.store.readJson(
    resultsPath(run.jobId, executionId),
    1_000_000,
  );
  assert.equal(resultsBefore.status, 'completed');
  assert.equal(await run.store.exists(jobConfigPath(derived)), false);
  const answer = await finalizeRun(run, executionId);
  assert.deepEqual(answer.followUpJobIds, [derived]);
  assert.equal(await run.store.exists(jobConfigPath(derived)), true);
  assert.deepEqual(
    await run.store.readJson(resultsPath(run.jobId, executionId), 1_000_000),
    resultsBefore,
  );
});

test('a type without a followUps hook answers no followUpJobIds key', async () => {
  const run = await scenario({ items: [echoItem(1)], batchSize: 1 });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'updateApiData', 0, 0);
  await batchCall(run, executionId, 'updateEntityCache', 0, 0);
  const answer = await finalizeRun(run, executionId);
  assert.equal(answer.status, 'completed');
  assert.equal('followUpJobIds' in answer, false);
});

test('G8: the errors branch of finalize names no follow-up and calls no hook', async () => {
  let hookCalls = 0;
  const run = await followUpScenario({
    followUps: () => {
      hookCalls += 1;
      return [{ type: 'deviceFullSync' }];
    },
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  const answer = await finalizeRun(run, executionId, true);
  assert.deepEqual(answer.followUpJobIds, []);
  assert.equal(hookCalls, 0);
  assert.equal(
    run.followUpCalls.filter((call) => call.kind === 'create').length,
    0,
  );
});

test('a type with an empty steps list plans no batch and runs its head and tail steps', async () => {
  const jobId = randomUUID();
  const correlationId = randomUUID();
  const store = await createJobFileStore({ location });
  const database = listDatabase({ jobId, customerId: CUSTOMER });
  const definition = {
    type: TYPE,
    dataKey: 'orgUnits',
    itemActions: null,
    head: ['listFromApi'],
    steps: [],
    tail: ['aggregateDataset', 'updateEntityCacheAggregate'],
    resultStep: 'aggregateDataset',
    appliedStep: 'updateEntityCacheAggregate',
    handlers: {
      listFromApi: {
        async read() {
          return {
            success: [
              {
                'id:01': {
                  orgUnitPath: '/',
                  name: 'District',
                  parentOrgUnitId: null,
                },
              },
            ],
            failure: [],
            next: null,
          };
        },
        async summary() {
          return { success: [], failure: [] };
        },
      },
      aggregateDataset: {
        async run() {
          return {
            success: [
              {
                'id:01': {
                  orgUnitPath: '/',
                  name: 'District',
                  parentOrgUnitId: null,
                },
              },
            ],
            failure: [],
          };
        },
      },
      updateEntityCacheAggregate: {
        input: 'aggregateDataset',
        async apply(success) {
          return { success, failure: [] };
        },
      },
    },
    failureCode: () => null,
  };
  const frame = new JobStepFrame({
    database,
    store,
    types: new Map([[TYPE, definition]]),
  });
  await store.writeJson(
    jobConfigPath(jobId),
    {
      type: TYPE,
      createdBy: 'fixture',
      createdOn: new Date().toISOString(),
      options: {},
      data: { orgUnits: [] },
      jobId,
      customerId: CUSTOMER,
      batchSize: 2,
      correlationId,
    },
    1_000_000,
  );
  const base = { customerId: CUSTOMER, jobId, correlationId };
  const begun = await frame.run(
    {
      step: 'begin',
      ...base,
      kestraExecutionId: `kestra-${randomUUID()}`,
    },
    signal(),
  );
  assert.deepEqual(begun.head, ['listFromApi']);
  assert.deepEqual(
    await frame.run(
      {
        step: 'listFromApi',
        ...base,
        executionId: begun.executionId,
        attempt: 0,
      },
      signal(),
    ),
    { outcome: 'succeeded' },
  );
  const split = await frame.run(
    { step: 'split', ...base, executionId: begun.executionId },
    signal(),
  );
  assert.deepEqual(split.batches, []);
  assert.deepEqual(split.steps, []);
  assert.deepEqual(split.tail, [
    'aggregateDataset',
    'updateEntityCacheAggregate',
  ]);
  assert.deepEqual(split.after, []);
  for (const step of ['aggregateDataset', 'updateEntityCacheAggregate'])
    assert.deepEqual(
      await frame.run(
        { step, ...base, executionId: begun.executionId, attempt: 0 },
        signal(),
      ),
      { outcome: 'succeeded' },
    );
  const finalized = await frame.run(
    { step: 'finalize', ...base, executionId: begun.executionId },
    signal(),
  );
  assert.deepEqual(finalized, {
    status: 'completed',
    successCount: 1,
    failureCount: 0,
  });
  const results = await store.readJson(
    resultsPath(jobId, begun.executionId),
    1_000_000,
  );
  assert.deepEqual(results.success, [
    {
      'id:01': {
        orgUnitPath: '/',
        name: 'District',
        parentOrgUnitId: null,
      },
    },
  ]);
});

test('an EntityCacheError refusal names its safe Redis cause in the log', async () => {
  const run = await scenario({ batchSize: 2 });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'updateApiData', 0, 0);
  const faultKey = 'cc:entity:user:C0123456:fault-1';
  const faultValue = 'value-marker-7373';
  run.definition.handlers.updateEntityCache.apply = async () => {
    throw new EntityCacheError(
      new Error(`ERR synthetic-fault key=${faultKey} value=${faultValue}`),
      [faultKey, faultValue],
    );
  };
  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    assert.deepEqual(
      await refusal(batchCall(run, executionId, 'updateEntityCache', 0, 0)),
      { statusCode: 503, code: 'job-step-unavailable' },
    );
  } finally {
    console.log = original;
  }
  const line = lines.find(
    (entry) =>
      entry.includes('job-step step=updateEntityCache') &&
      entry.includes('refused status=503 error=job-step-unavailable'),
  );
  assert.ok(line, 'the refusal wrote no log line');
  assert.match(
    line,
    /cause=Error: ERR synthetic-fault key=\[redacted\] value=\[redacted\]/,
  );
  assert.ok(!line.includes(faultKey));
  assert.ok(!line.includes(faultValue));
});

/** The parsed rows of each `cc.record_entity_jobs` call of one fake database. */
function indexPages(database) {
  return database.calls
    .filter((call) => call.name === 'record_entity_jobs')
    .map((call) => JSON.parse(call.values[2]));
}

/** The parsed rows of every `cc.record_entity_jobs` call of one fake database. */
function indexRows(database) {
  return indexPages(database).flat();
}

/** A frame scenario for one named type around the echo steps. */
async function typedScenario(type, over = {}) {
  const types = new Map();
  const run = await scenario({
    ...over,
    type,
    types,
    writeConfig: false,
  });
  types.set(type, { ...run.definition, type });
  const batchSize = over.batchSize ?? 2;
  const roundSize = over.roundSize ?? 2;
  await run.store.writeJson(
    jobConfigPath(run.jobId),
    {
      type,
      createdBy: 'echo-fixture',
      createdOn: new Date().toISOString(),
      options: { roundSize },
      data: { [ECHO_DATA_KEY]: run.items },
      jobId: run.jobId,
      customerId: run.customerId,
      batchSize,
      correlationId: run.correlationId,
    },
    1_000_000,
  );
  return run;
}

/** The production category job type with unused stub dependencies. */
function categoryDefinition() {
  return userSchemaJobTypes({
    database: { query: async () => ({ rows: [] }) },
    credential: {
      open() {
        throw new Error('unused credential');
      },
    },
    writer: {},
    reader: {},
    cache: {},
  })[0];
}

/** One category create job with the canonical verify batch file planted. */
async function categoryCreateScenario(resultEntry) {
  const schemaName = 'examplecategory';
  const schemaId = 'schema-123';
  const items = [{ [schemaName]: { before: null } }];
  const batchSize = 1;
  const run = await scenario({
    items,
    batchSize,
    writeConfig: false,
    type: 'userSchemaChange',
    types: new Map(),
  });
  run.types.set('userSchemaChange', categoryDefinition());
  await run.store.writeJson(
    jobConfigPath(run.jobId),
    {
      type: 'userSchemaChange',
      createdBy: 'fixture',
      createdOn: new Date().toISOString(),
      options: {
        action: 'create-category',
        schemaName,
        schemaId: null,
        baseEtag: null,
        body: null,
        changes: [],
      },
      data: { categories: items },
      jobId: run.jobId,
      customerId: run.customerId,
      batchSize,
      correlationId: run.correlationId,
    },
    1_000_000,
  );
  const begun = await beginRun(run);
  const executionId = begun.executionId;
  await splitRun(run, executionId);
  // The batches are complete for the frame rules; the canonical verify file holds the entry.
  for (const step of run.database.stateOf(executionId).steps) {
    step.status = 'succeeded';
    step.batchesDone = step.batchCount;
  }
  await run.store.writeJson(
    batchResultsPath(run.jobId, executionId, 'updateApiData', 0),
    { success: [], failure: [] },
    1_000_000,
  );
  await run.store.writeJson(
    batchResultsPath(run.jobId, executionId, 'verifyApiData', 0),
    resultEntry,
    1_000_000,
  );
  return { run, executionId, schemaName, schemaId };
}

test('entity index: the seven write types mark the index and CAT derives its identity', () => {
  const dependencies = {
    database: { query: async () => ({ rows: [] }) },
    credential: {
      open() {
        throw new Error('unused credential');
      },
    },
    reader: {},
    writer: {},
    publication: {},
    cache: {},
  };
  const indexed = [
    ...deviceJobTypes(dependencies),
    importApplyJobType(dependencies),
    ...userAccountJobTypes(dependencies),
    ...userAttributeJobTypes(dependencies),
    ...userSchemaJobTypes(dependencies),
  ];
  assert.deepEqual(indexed.map((definition) => definition.type).sort(), [
    'deviceCommand',
    'deviceImportApply',
    'deviceStatus',
    'deviceUpdate',
    'userAccountAction',
    'userAttributeUpdate',
    'userSchemaChange',
  ]);
  for (const definition of indexed)
    assert.ok(definition.entityIndex, definition.type);
  assert.equal(importJobType(dependencies).entityIndex, undefined);

  const cat = indexed.find(
    (definition) => definition.type === 'userSchemaChange',
  );
  assert.equal(typeof cat.entityIndex.entityId, 'function');
  const schemaName = 'newcategory';
  const schemaId = 'schema-123';
  const derive = (entry, itemKey, outcome, action) =>
    cat.entityIndex.entityId(entry, {
      itemKey,
      outcome,
      options: { action, schemaName, schemaId },
    });
  const schema = { schemaId, schemaName };
  assert.equal(
    derive(
      { [schemaName]: { outcome: 'succeeded', schema } },
      schemaName,
      'succeeded',
      'create-category',
    ),
    schemaId,
  );
  assert.equal(
    derive(
      { [schemaName]: { error: 'unknown', outcome: 'unknown', schema } },
      schemaName,
      'failed',
      'create-category',
    ),
    null,
  );
  assert.equal(
    derive(
      { [schemaName]: { error: 'name-in-use', outcome: 'failed' } },
      schemaName,
      'failed',
      'create-category',
    ),
    null,
  );
  assert.equal(
    derive(
      { [schemaId]: { outcome: 'succeeded', schema } },
      schemaId,
      'succeeded',
      'edit-category',
    ),
    schemaId,
  );
  assert.equal(
    derive(
      { [schemaId]: { error: 'quota', outcome: 'failed' } },
      schemaId,
      'failed',
      'edit-category',
    ),
    schemaId,
  );
  assert.equal(
    derive(
      { [schemaId]: { outcome: 'succeeded', schema: null } },
      schemaId,
      'succeeded',
      'delete-category',
    ),
    schemaId,
  );
  assert.equal(
    derive(
      { [schemaId]: { error: 'not-found', outcome: 'failed' } },
      schemaId,
      'failed',
      'delete-category',
    ),
    schemaId,
  );
});

test('audit index: a refused begin writes one failed row per item before the finalize call', async () => {
  const run = await scenario({ add: { entityIndex: {} } });
  run.database.refuseBeginPermission();
  const answer = await beginRun(run, 'kestra-index-refused');
  const names = run.database.calls.map((call) => call.name);
  const indexAt = names.indexOf('record_entity_jobs');
  const finalizeAt = names.indexOf('finalize_job_execution');
  assert.ok(indexAt >= 0, 'a refused begin writes no index page');
  assert.ok(indexAt < finalizeAt, 'the index page precedes the summary');
  assert.equal(
    finalizeAt,
    indexAt + 1,
    'the index page sits right before the summary',
  );
  const pages = indexPages(run.database);
  assert.equal(pages.length, 1);
  assert.deepEqual(
    pages[0],
    run.ids.map((id) => ({
      itemKey: id,
      entityId: id,
      outcome: 'failed',
      batch: null,
    })),
  );
  assert.equal(run.database.stateOf(answer.executionId).status, 'failed');
});

test('audit index: the ordinary path keeps the result batch and null for a merged and an extra entry', async () => {
  const run = await scenario({
    items: [echoItem(1), echoItem(2), echoItem(3)],
    batchSize: 2,
    add: {
      tail: ['updateEntityCacheAggregate'],
      appliedStep: 'updateEntityCacheAggregate',
      entityIndex: {},
    },
    singles: {
      singles: {
        updateEntityCacheAggregate: {
          answer: () => ({ success: [], failure: [] }),
        },
      },
    },
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  for (const batch of [0, 1]) {
    await batchCall(run, executionId, 'updateApiData', batch, 0);
    await batchCall(run, executionId, 'updateEntityCache', batch, 0);
  }
  await run.store.writeJson(
    batchResultsPath(run.jobId, executionId, 'updateEntityCacheAggregate', 0),
    {
      success: [
        { [run.ids[0]]: { applied: true } },
        { 'extra-0001': { applied: true } },
      ],
      failure: [],
    },
    1_000_000,
  );
  const step = run.database
    .stateOf(executionId)
    .steps.find((entry) => entry.name === 'updateEntityCacheAggregate');
  step.status = 'succeeded';
  assert.deepEqual(await finalizeRun(run, executionId), {
    status: 'completed',
    successCount: 4,
    failureCount: 0,
  });
  const names = run.database.calls.map((call) => call.name);
  const finalizeAt = names.indexOf('finalize_job_execution');
  assert.equal(names[finalizeAt - 1], 'record_entity_jobs');
  const pages = indexPages(run.database);
  assert.equal(pages.length, 1);
  const rows = new Map(pages[0].map((row) => [row.itemKey, row]));
  assert.deepEqual(rows.get(run.ids[0]), {
    itemKey: run.ids[0],
    entityId: run.ids[0],
    outcome: 'succeeded',
    batch: null,
  });
  assert.deepEqual(rows.get(run.ids[1]), {
    itemKey: run.ids[1],
    entityId: run.ids[1],
    outcome: 'succeeded',
    batch: 0,
  });
  assert.deepEqual(rows.get(run.ids[2]), {
    itemKey: run.ids[2],
    entityId: run.ids[2],
    outcome: 'succeeded',
    batch: 1,
  });
  assert.deepEqual(rows.get('extra-0001'), {
    itemKey: 'extra-0001',
    entityId: 'extra-0001',
    outcome: 'succeeded',
    batch: null,
  });
});

test('audit index: the errors branch writes null batch values', async () => {
  const run = await scenario({
    items: [echoItem(1), echoItem(2)],
    batchSize: 1,
    add: { entityIndex: {} },
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  for (const batch of [0, 1])
    await batchCall(run, executionId, 'updateApiData', batch, 0);
  const answer = await finalizeRun(run, executionId, true);
  assert.equal(answer.status, 'failed');
  assert.deepEqual(
    indexRows(run.database).map((row) => [row.itemKey, row.outcome, row.batch]),
    [
      [run.ids[0], 'succeeded', null],
      [run.ids[1], 'succeeded', null],
    ],
  );
});

test('audit index: a lost write indexes the winner entries, not its candidate arrays', async () => {
  const run = await scenario({
    items: [echoItem(1), echoItem(2, { fail: 'quota' })],
    batchSize: 2,
    roundSize: 2,
    add: { entityIndex: {} },
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'updateApiData', 0, 0);
  await batchCall(run, executionId, 'updateEntityCache', 0, 0);
  const path = resultsPath(run.jobId, executionId);
  const winner = {
    jobId: run.jobId,
    executionId,
    status: 'failed',
    startedAt: null,
    finishedAt: new Date().toISOString(),
    success: [],
    failure: [{ [run.ids[0]]: { error: 'quota' } }],
    failureCode: 'quota',
  };
  let raced = false;
  const racing = Object.create(run.store);
  racing.writeJson = async (target, value, max) => {
    if (target === path && !raced) {
      raced = true;
      await run.store.writeJson(target, winner, max);
    }
    return await run.store.writeJson(target, value, max);
  };
  const frame = new JobStepFrame({
    database: run.database,
    store: racing,
    types: run.types,
  });
  const answer = await frame.run(
    { step: 'finalize', ...run.base, executionId },
    signal(),
  );
  assert.equal(raced, true);
  assert.deepEqual(answer, {
    status: 'failed',
    successCount: 0,
    failureCount: 1,
  });
  assert.deepEqual(indexRows(run.database), [
    {
      itemKey: run.ids[0],
      entityId: run.ids[0],
      outcome: 'failed',
      batch: null,
    },
  ]);
});

test('audit index: a replay of a final execution writes the same entries with null batches', async () => {
  const run = await scenario({
    items: [echoItem(1), echoItem(2), echoItem(3)],
    batchSize: 2,
    add: { entityIndex: {} },
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  for (const batch of [0, 1]) {
    await batchCall(run, executionId, 'updateApiData', batch, 0);
    await batchCall(run, executionId, 'updateEntityCache', batch, 0);
  }
  await finalizeRun(run, executionId);
  const first = indexPages(run.database);
  assert.equal(first.length, 1);
  assert.deepEqual(
    first[0].map((row) => row.batch),
    [0, 0, 1],
  );
  await finalizeRun(run, executionId);
  const pages = indexPages(run.database);
  assert.equal(pages.length, 2, 'the replay calls the writer');
  assert.deepEqual(
    pages[1],
    first[0].map((row) => ({ ...row, batch: null })),
  );
});

test('audit index: 2,500 entries make three pages', async () => {
  const items = Array.from({ length: 2500 }, (_, index) => echoItem(index + 1));
  const run = await scenario({
    items,
    batchSize: 2500,
    add: { entityIndex: {} },
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'updateApiData', 0, 0);
  await batchCall(run, executionId, 'updateEntityCache', 0, 0);
  assert.equal((await finalizeRun(run, executionId)).status, 'completed');
  const pages = indexPages(run.database);
  assert.deepEqual(
    pages.map((page) => page.length),
    [1000, 1000, 500],
  );
  assert.equal(pages.flat().length, 2500);
});

test('audit index: a sync, export, or import validation type makes no writer call', async () => {
  const indexed = await scenario({
    items: [echoItem(1)],
    batchSize: 1,
    add: { entityIndex: {} },
  });
  const control = await beginRun(indexed);
  await splitRun(indexed, control.executionId);
  await batchCall(indexed, control.executionId, 'updateApiData', 0, 0);
  await batchCall(indexed, control.executionId, 'updateEntityCache', 0, 0);
  assert.equal(
    (await finalizeRun(indexed, control.executionId)).status,
    'completed',
  );
  assert.equal(
    indexed.database.countOf('record_entity_jobs'),
    1,
    'the indexed control calls the writer',
  );
  for (const type of ['deviceSync', 'deviceExport', 'deviceImportValidate']) {
    const run = await typedScenario(type, { batchSize: 2 });
    const { executionId } = await beginRun(run);
    await splitRun(run, executionId);
    for (const batch of [0, 1]) {
      await batchCall(run, executionId, 'updateApiData', batch, 0);
      await batchCall(run, executionId, 'updateEntityCache', batch, 0);
    }
    assert.equal(
      (await finalizeRun(run, executionId)).status,
      'completed',
      type,
    );
    assert.equal(run.database.countOf('record_entity_jobs'), 0, type);
  }
});

test('audit index: a category create success holds its schemaId', async () => {
  const schemaName = 'examplecategory';
  const schemaId = 'schema-123';
  const { run, executionId } = await categoryCreateScenario({
    success: [
      {
        [schemaName]: {
          outcome: 'succeeded',
          schema: {
            schemaId,
            schemaName,
            displayName: 'Example category',
            etag: 'etag-1',
            fields: [],
          },
          observedAt: new Date().toISOString(),
        },
      },
    ],
    failure: [],
  });
  assert.equal((await finalizeRun(run, executionId)).status, 'completed');
  assert.deepEqual(indexRows(run.database), [
    {
      itemKey: schemaName,
      entityId: schemaId,
      outcome: 'succeeded',
      batch: 0,
    },
  ]);
});

test('audit index: a failed category create holds a null entityId and its schemaName key', async () => {
  const schemaName = 'examplecategory';
  const { run, executionId } = await categoryCreateScenario({
    success: [],
    failure: [
      {
        [schemaName]: {
          error: 'name-in-use',
          outcome: 'failed',
          observedAt: new Date().toISOString(),
        },
      },
    ],
  });
  assert.equal((await finalizeRun(run, executionId)).status, 'failed');
  assert.deepEqual(indexRows(run.database), [
    {
      itemKey: schemaName,
      entityId: null,
      outcome: 'failed',
      batch: 0,
    },
  ]);
});

test('audit index: an unknown category create holds a null entityId and the outcome unknown', async () => {
  const schemaName = 'examplecategory';
  const { run, executionId } = await categoryCreateScenario({
    success: [],
    failure: [{ [schemaName]: { error: 'unknown', outcome: 'unknown' } }],
  });
  assert.equal((await finalizeRun(run, executionId)).status, 'needs-review');
  assert.deepEqual(indexRows(run.database), [
    { itemKey: schemaName, entityId: null, outcome: 'unknown', batch: 0 },
  ]);
});

/**
 * The failure codes of twenty items, with null for a success. Each outcome has its own number of
 * items, so no count can stand in for another one: 5 succeeded, 5 failed, 1 skipped, 2 cancelled,
 * 3 unknown, and 4 expired.
 */
const countedCodes = [
  ...Array(5).fill(null),
  ...Array(5).fill('quota'),
  'skipped',
  ...Array(2).fill('cancelled'),
  ...Array(3).fill('unknown'),
  ...Array(4).fill('expired'),
];

test('result counts: each finish, each finalize, and a replay carry the four counts of the canonical file for a type without a scope check', async () => {
  const run = await scenario({
    items: countedCodes.map((fail, index) =>
      echoItem(index + 1, fail === null ? {} : { fail }),
    ),
    batchSize: 20,
    roundSize: 20,
    add: { entityIndex: {} },
  });
  assert.equal(run.definition.itemActions, null, 'no scope check');
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  for (const step of ['updateApiData', 'updateEntityCache'])
    await batchCall(run, executionId, step, 0, 0);
  // The values: success, failure, skipped, paths, cancelled, unknown, and expired.
  assert.deepEqual(
    finishValuesOf(run).map((values) => values.slice(6)),
    Array(2).fill([5, 15, 1, null, 2, 3, 4]),
  );
  run.database.cancel(executionId);
  await finalizeRun(run, executionId);
  await finalizeRun(run, executionId);
  const [first, replay, ...others] = finalizeValuesOf(run);
  assert.deepEqual(others, []);
  // The values: status, success, failure, code, skipped, cancelled, unknown, and expired.
  assert.deepEqual(first.slice(2, 5), ['cancelled', 5, 15]);
  assert.deepEqual(first.slice(6), [1, 2, 3, 4]);
  assert.deepEqual(replay, first, 'a replay sends the same counts');
  // The index names the outcome of each code. Every other code is a failed item.
  assert.deepEqual(
    indexPages(run.database)[0].map((row) => row.outcome),
    countedCodes.map((code) =>
      code === null ? 'succeeded' : code === 'quota' ? 'failed' : code,
    ),
  );
});

test('result counts: an open poll round carries its skipped item and its expired commands, and a replayed round sends the same counts', async () => {
  const codes = ['skipped', 'expired', 'expired', 'quota'];
  const run = await pollScenario({
    items: Array.from({ length: 8 }, (_, index) => ({ [`d${index + 1}`]: {} })),
    batchSize: 8,
    script: {
      pollCommands: (state) => {
        const waiting = state.issued ?? [];
        if (waiting.length < 8) return settleAll(state);
        const [done, ...rest] = waiting.map((entry) => Object.keys(entry)[0]);
        return {
          success: [{ [done]: { commandState: 'executed' } }],
          failure: codes.map((error, index) => ({ [rest[index]]: { error } })),
          issued: waiting.slice(5),
        };
      },
    },
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'issueCommands', 0, 0);
  assert.equal((await pollRun(run, executionId, 0, 0)).done, false);
  assert.equal((await pollRun(run, executionId, 0, 1)).done, false);
  // The values: success, failure, skipped, cancelled, unknown, and expired.
  assert.deepEqual(
    run.database.calls
      .filter((call) => call.name === 'record_job_execution_poll_round')
      .map((call) => call.values.slice(5)),
    Array(2).fill([1, 4, 1, 0, 0, 2]),
  );
  // The last round finishes the batch with the counts of the final file.
  assert.equal((await pollRun(run, executionId, 1, 0)).done, true);
  assert.deepEqual(finishValuesOf(run).at(-1).slice(6), [
    4,
    4,
    1,
    null,
    0,
    0,
    2,
  ]);
});

test('result counts: a refused start carries the counts of the canonical file', async () => {
  const run = await scenario({ items: [echoItem(1), echoItem(2)] });
  run.database.refuseBeginPermission();
  await beginRun(run);
  // The values: status, success, failure, code, skipped, cancelled, unknown, and expired.
  assert.deepEqual(finalizeValuesOf(run)[0].slice(2), [
    'failed',
    0,
    2,
    'permission-changed',
    0,
    0,
    0,
    0,
  ]);
  // Another writer wins the file race here, so its file supplies the counts.
  const lost = await scenario({ items: [echoItem(1), echoItem(2)] });
  lost.database.refuseBeginPermission();
  const racing = Object.create(lost.store);
  racing.writeJson = async (target, value, max) => {
    const failure = countedCodes
      .slice(10)
      .map((error, index) => ({ [`item-${index}`]: { error } }));
    await lost.store.writeJson(target, { ...value, failure }, max);
    return await lost.store.writeJson(target, value, max);
  };
  const frame = new JobStepFrame({
    database: lost.database,
    store: racing,
    types: lost.types,
  });
  await frame.run(
    { step: 'begin', ...lost.base, kestraExecutionId: 'kestra-lost-start' },
    signal(),
  );
  assert.deepEqual(finalizeValuesOf(lost)[0].slice(2), [
    'failed',
    0,
    10,
    'permission-changed',
    1,
    2,
    3,
    4,
  ]);
});

/** One scoped device job on the frame for the OU access S2-B3 tests. */
async function scopedDeviceScenario(over = {}) {
  const type = over.type ?? 'deviceUpdate';
  const jobId = randomUUID();
  const customerId = 'C0stepfixture01';
  const correlationId = randomUUID();
  const batchSize = over.batchSize ?? 10;
  const action =
    over.action ?? (type === 'deviceUpdate' ? 'annotated-location' : 'disable');
  const items =
    over.items ??
    (type === 'deviceUpdate'
      ? [
          { 'dev-1': { notes: { before: null, requested: 'New note' } } },
          { 'dev-2': { notes: { before: null, requested: 'Second note' } } },
        ]
      : [
          { 'dev-1': { status: { before: 'ACTIVE' } } },
          { 'dev-2': { status: { before: 'ACTIVE' } } },
        ]);
  const options =
    type === 'deviceUpdate'
      ? {
          action,
          actionVersion: 1,
          changes: [{ field: 'notes', mode: 'set', value: 'New note' }],
          roundSize: over.roundSize ?? 250,
        }
      : {
          action,
          deprovisionReason: null,
          roundSize: over.roundSize ?? 250,
        };
  const reader = over.readerDirect ?? deviceReaderOf(over.reader);
  const dependencies = {
    database: null,
    credential: {
      open: () => ({ subject: 'admin@example.org', accessToken: 'token' }),
    },
    reader,
    publication: {
      remove: async () => undefined,
      increment: async () => undefined,
      publish: async () => undefined,
    },
    now: () => new Date('2026-12-12T10:00:00.000Z'),
    sleep: over.sleep ?? (async () => true),
  };
  const definitions = deviceJobTypes(dependencies);
  const run = await scenario({
    jobId,
    type,
    items,
    batchSize,
    config: {
      type,
      createdBy: 'device-fixture',
      createdOn: '2026-12-12T09:59:00.000Z',
      options,
      data: {
        devices: items,
        ...(over.recorded === undefined ? {} : { recorded: over.recorded }),
      },
      jobId,
      customerId,
      batchSize,
      correlationId,
    },
    types: new Map(definitions.map((entry) => [entry.type, entry])),
    now: () => new Date('2026-12-12T10:00:00.000Z'),
  });
  dependencies.database = run.database;
  return { ...run, reader };
}

/** A screen answer over the item IDs of one call (OU access S2-B3 tests). */
function screenOf({ outside = [], paths = {} } = {}) {
  const outsideSet = new Set(outside);
  return (items) =>
    items.map((item) => ({
      itemId: item.id,
      currentPath:
        item.entity === null ? null : (paths[item.id] ?? `/Schools/${item.id}`),
      outside: outsideSet.has(item.id),
    }));
}

const finishValuesOf = (run) =>
  run.database.calls
    .filter((call) => call.name === 'finish_job_execution_batch')
    .map((call) => call.values);
const finalizeValuesOf = (run) =>
  run.database.calls
    .filter((call) => call.name === 'finalize_job_execution')
    .map((call) => call.values);
const deviceItemsOf = (ids) =>
  ids.map((id) => ({
    [id]: { notes: { before: null, requested: 'New note' } },
  }));

test('OU scope: an outside round gets no send gate call and no provider call; inside items go out once', async () => {
  const items = deviceItemsOf(['dev-1', 'dev-2']);
  const run = await scopedDeviceScenario({
    items,
    batchSize: 2,
    roundSize: 1,
    recorded: {
      'dev-1': { orgUnitPath: '/Schools/North', serialNumber: 'SN-1' },
      'dev-2': { orgUnitPath: '/Schools/North', serialNumber: 'SN-2' },
    },
  });
  const screenHistory = [];
  run.database.onScreen((items) => {
    screenHistory.push(run.database.calls.map((call) => call.name));
    return screenOf({ outside: ['dev-1'] })(items);
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  const answer = await batchCall(run, executionId, 'updateApiData', 0, 0);
  assert.equal(answer.successCount, 1);
  assert.equal(answer.failureCount, 1);
  assert.equal(
    screenHistory[0].includes('read_job_execution'),
    true,
    'the check follows the cancel probe',
  );
  assert.equal(
    screenHistory[0].includes('begin_job_execution_send'),
    false,
    'the check precedes the send gate',
  );
  assert.equal(
    run.database.screenCalls.every((call) => call.inTransaction === false),
    true,
    'each check runs outside the claim transaction',
  );
  assert.deepEqual(run.reader.sent, [['dev-2']]);
  assert.equal(
    run.database.countOf('begin_job_execution_send'),
    1,
    'only the inside round passes a send gate',
  );
  // The two round checks carry one item each, and the finish path call the sent item only.
  assert.deepEqual(
    run.database.screenCalls.map((call) => call.items.map((item) => item.id)),
    [['dev-1'], ['dev-2'], ['dev-2']],
  );
  assert.deepEqual(run.database.screenCalls[0].items[0], {
    id: 'dev-1',
    entity: 'device',
    actions: ['devices:bulk-actions', 'devices:write'],
    path: '/Schools/North',
  });
  const file = await run.store.readJson(
    batchResultsPath(run.jobId, executionId, 'updateApiData', 0),
    1_000_000,
  );
  assert.deepEqual(file.failure, [
    { 'dev-1': { error: 'skipped', reason: 'permission-changed' } },
  ]);
});

test('OU scope: access narrows between rounds and the later outside round skips with permission-changed', async () => {
  const items = deviceItemsOf(['dev-1', 'dev-2']);
  const run = await scopedDeviceScenario({
    items,
    batchSize: 2,
    roundSize: 1,
  });
  let checks = 0;
  run.database.onScreen((screenItems) => {
    checks += 1;
    const outside = checks === 2;
    return screenItems.map((item) => ({
      itemId: item.id,
      currentPath: '/Schools/North',
      outside,
    }));
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  const answer = await batchCall(run, executionId, 'updateApiData', 0, 0);
  assert.equal(answer.successCount, 1);
  assert.equal(answer.failureCount, 1);
  assert.deepEqual(run.reader.sent, [['dev-1']]);
  const roundOne = await run.store.readJson(
    batchResultsRoundPath(run.jobId, executionId, 'updateApiData', 0, 1),
    1_000_000,
  );
  assert.equal(Object.keys(roundOne.success[0])[0], 'dev-1');
  const file = await run.store.readJson(
    batchResultsPath(run.jobId, executionId, 'updateApiData', 0),
    1_000_000,
  );
  assert.equal(file.success.length, 1);
  assert.deepEqual(file.failure, [
    { 'dev-2': { error: 'skipped', reason: 'permission-changed' } },
  ]);
});

test('OU scope: a check fault, a missing row, and an invalid row each send nothing, and the retry finishes', async () => {
  const cases = [
    {
      name: 'fault',
      screen: () => {
        throw new Error('screen unavailable');
      },
      expected: { statusCode: 503, code: 'job-step-unavailable' },
    },
    {
      name: 'missing row',
      screen: () => [],
      expected: { statusCode: 409, code: 'step-output-mismatch' },
    },
    {
      name: 'invalid row',
      screen: (items) =>
        items.map((item) => ({
          itemId: item.id,
          currentPath: 7,
          outside: false,
        })),
      expected: { statusCode: 409, code: 'step-output-mismatch' },
    },
  ];
  for (const one of cases) {
    const run = await scopedDeviceScenario({
      items: deviceItemsOf(['dev-1']),
      batchSize: 1,
    });
    run.database.onScreen(one.screen);
    const { executionId } = await beginRun(run);
    await splitRun(run, executionId);
    assert.deepEqual(
      await refusal(batchCall(run, executionId, 'updateApiData', 0, 0)),
      one.expected,
      one.name,
    );
    assert.deepEqual(run.reader.sent, [], `${one.name}: no provider call`);
    assert.equal(
      run.database.countOf('begin_job_execution_send'),
      0,
      `${one.name}: no send gate call`,
    );
    run.database.onScreen(screenOf());
    const answer = await batchCall(run, executionId, 'updateApiData', 0, 0);
    assert.equal(answer.successCount, 1, `${one.name}: retry finishes`);
    assert.deepEqual(run.reader.sent, [['dev-1']], one.name);
  }
});

test('OU scope: a takeover after a partial sent round settles answers, unknown, and skipped items without a write', async () => {
  const items = deviceItemsOf(['dev-1', 'dev-2', 'dev-3']);
  const run = await scopedDeviceScenario({
    items,
    batchSize: 3,
    roundSize: 3,
  });
  const providerCalls = [];
  run.reader.patchDevices = async (
    credential,
    customer,
    writes,
    signal,
    options,
  ) => {
    const sent = writes.slice(0, 2).map((write) => write.deviceId);
    providerCalls.push(sent);
    await options?.onSend?.(sent);
    const first = writes[0];
    const page = deviceOf({ deviceId: first.deviceId, ...first.fields });
    await options?.onResponse?.({
      id: first.deviceId,
      request: { id: first.deviceId },
      attempts: { quota: 0, transient: 0 },
      status: 200,
      outcome: { kind: 'success', page },
    });
    throw new Error('the worker stopped before the round answered');
  };
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  run.database.onScreen(screenOf());
  assert.deepEqual(
    await refusal(batchCall(run, executionId, 'updateApiData', 0, 0)),
    { statusCode: 503, code: 'job-step-unavailable' },
  );
  assert.equal(providerCalls.length, 1);
  run.database.onScreen(screenOf({ outside: ['dev-1', 'dev-2', 'dev-3'] }));
  const takeover = await batchCall(run, executionId, 'updateApiData', 0, 1);
  assert.equal(takeover.successCount, 1);
  assert.equal(takeover.failureCount, 2);
  assert.equal(providerCalls.length, 1, 'the takeover sends no write');
  const file = await run.store.readJson(
    batchResultsPath(run.jobId, executionId, 'updateApiData', 0),
    1_000_000,
  );
  assert.equal(Object.keys(file.success[0])[0], 'dev-1');
  assert.deepEqual(file.failure[0], {
    'dev-2': { error: 'unknown', googleStatus: null, googleReason: null },
  });
  assert.deepEqual(file.failure[1], {
    'dev-3': { error: 'skipped', reason: 'permission-changed' },
  });
});

test('OU scope: a takeover after a passed send gate marks no skip, and a held pre-gate owner sends nothing', async () => {
  // Case 1: the owner passed its send gate (journal held the send) and a takeover finds it outside.
  {
    const run = await scopedDeviceScenario({
      items: deviceItemsOf(['dev-1']),
      batchSize: 1,
    });
    let reached;
    const started = new Promise((resolve) => (reached = resolve));
    let release;
    const held = new Promise((resolve) => (release = resolve));
    let providerCalls = 0;
    run.reader.patchDevices = async (
      credential,
      customer,
      writes,
      signal,
      options,
    ) => {
      providerCalls += 1;
      await options?.onSend?.(writes.map((write) => write.deviceId));
      reached();
      await held;
      return { succeeded: new Map(), failed: new Map() };
    };
    const { executionId } = await beginRun(run);
    await splitRun(run, executionId);
    run.database.onScreen(screenOf());
    const owner = batchCall(run, executionId, 'updateApiData', 0, 0);
    await started;
    assert.equal(providerCalls, 1);
    run.database.onScreen(screenOf({ outside: ['dev-1'] }));
    const takeover = await batchCall(run, executionId, 'updateApiData', 0, 1);
    assert.equal(takeover.successCount, 0);
    assert.equal(takeover.failureCount, 1);
    assert.equal(providerCalls, 1, 'the takeover sends no provider call');
    const file = await run.store.readJson(
      batchResultsPath(run.jobId, executionId, 'updateApiData', 0),
      1_000_000,
    );
    assert.equal(file.failure[0]['dev-1'].error, 'unknown');
    assert.notEqual(file.failure[0]['dev-1'].error, 'skipped');
    release();
    assert.deepEqual(await refusal(owner), {
      statusCode: 409,
      code: 'job-file-conflict',
    });
  }
  // Case 2: the held owner has not passed its send gate; the takeover skips the item; the owner
  // sends nothing after the takeover.
  {
    const run = await scopedDeviceScenario({
      items: deviceItemsOf(['dev-1']),
      batchSize: 1,
    });
    let reached;
    const started = new Promise((resolve) => (reached = resolve));
    let release;
    const held = new Promise((resolve) => (release = resolve));
    let providerCalls = 0;
    run.reader.patchDevices = async (
      credential,
      customer,
      writes,
      signal,
      options,
    ) => {
      providerCalls += 1;
      reached();
      await held;
      await options?.onSend?.(writes.map((write) => write.deviceId));
      return { succeeded: new Map(), failed: new Map() };
    };
    const { executionId } = await beginRun(run);
    await splitRun(run, executionId);
    run.database.onScreen(screenOf());
    const owner = batchCall(run, executionId, 'updateApiData', 0, 0);
    await started;
    run.database.onScreen(screenOf({ outside: ['dev-1'] }));
    const takeover = await batchCall(run, executionId, 'updateApiData', 0, 1);
    assert.equal(takeover.successCount, 0);
    assert.equal(takeover.failureCount, 1);
    assert.equal(providerCalls, 1, 'the takeover sends no provider call');
    const file = await run.store.readJson(
      batchResultsPath(run.jobId, executionId, 'updateApiData', 0),
      1_000_000,
    );
    assert.deepEqual(file.failure, [
      { 'dev-1': { error: 'skipped', reason: 'permission-changed' } },
    ]);
    assert.deepEqual(run.reader.sent, []);
    release();
    assert.deepEqual(await refusal(owner), {
      statusCode: 409,
      code: 'step-busy',
    });
    assert.deepEqual(run.reader.sent, [], 'the released owner sends nothing');
    assert.equal(providerCalls, 1);
  }
});

test('OU scope: the success, failure, and skip counts are exact for a mixed batch and a batch that only skips', async () => {
  // A mixed batch: one success, one rejection that ran, and one outside item that skipped.
  const mixed = await scopedDeviceScenario({
    items: deviceItemsOf(['dev-1', 'dev-2', 'dev-3']),
    batchSize: 3,
    reader: { rejected: ['dev-3'] },
  });
  mixed.database.onScreen(screenOf({ outside: ['dev-2'] }));
  const mixedBegun = await beginRun(mixed);
  await splitRun(mixed, mixedBegun.executionId);
  assert.equal(
    (await batchCall(mixed, mixedBegun.executionId, 'updateApiData', 0, 0))
      .successCount,
    1,
  );
  assert.deepEqual(finishValuesOf(mixed).at(-1).slice(6, 9), [1, 2, 1]);
  assert.deepEqual(finishValuesOf(mixed).at(-1)[9], [
    '/Schools/dev-1',
    '/Schools/dev-3',
  ]);
  await batchCall(mixed, mixedBegun.executionId, 'verifyApiData', 0, 0);
  await batchCall(mixed, mixedBegun.executionId, 'updateEntityCache', 0, 0);
  await finalizeRun(mixed, mixedBegun.executionId);
  assert.deepEqual(finalizeValuesOf(mixed).at(-1).slice(2), [
    'completed-with-errors',
    1,
    2,
    'request-failed',
    1,
    0,
    0,
    0,
  ]);

  // A batch that only skips: two failures, two skips, no sent path, no provider call.
  const skipped = await scopedDeviceScenario({
    items: deviceItemsOf(['dev-1', 'dev-2']),
    batchSize: 2,
  });
  skipped.database.onScreen(screenOf({ outside: ['dev-1', 'dev-2'] }));
  const skippedBegun = await beginRun(skipped);
  await splitRun(skipped, skippedBegun.executionId);
  await batchCall(skipped, skippedBegun.executionId, 'updateApiData', 0, 0);
  assert.deepEqual(finishValuesOf(skipped).at(-1).slice(6, 10), [0, 2, 2, []]);
  assert.deepEqual(skipped.reader.sent, []);
  await batchCall(skipped, skippedBegun.executionId, 'verifyApiData', 0, 0);
  await batchCall(skipped, skippedBegun.executionId, 'updateEntityCache', 0, 0);
  await finalizeRun(skipped, skippedBegun.executionId);
  assert.deepEqual(finalizeValuesOf(skipped).at(-1).slice(2), [
    'failed',
    0,
    2,
    'permission-changed',
    2,
    0,
    0,
    0,
  ]);
});

test('OU scope: a three-step type passes each step skip count and the final execution counts each skip once', async () => {
  const run = await scopedDeviceScenario({
    items: deviceItemsOf(['dev-1', 'dev-2']),
    batchSize: 2,
  });
  run.database.onScreen(screenOf({ outside: ['dev-2'] }));
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  const dataStep = await batchCall(run, executionId, 'updateApiData', 0, 0);
  assert.deepEqual([dataStep.successCount, dataStep.failureCount], [1, 1]);
  assert.deepEqual(finishValuesOf(run).at(-1).slice(6, 10), [
    1,
    1,
    1,
    ['/Schools/dev-1'],
  ]);
  await batchCall(run, executionId, 'verifyApiData', 0, 0);
  assert.deepEqual(finishValuesOf(run).at(-1).slice(6, 9), [1, 1, 1]);
  await batchCall(run, executionId, 'updateEntityCache', 0, 0);
  assert.deepEqual(finishValuesOf(run).at(-1).slice(6, 9), [1, 1, 1]);
  await finalizeRun(run, executionId);
  assert.deepEqual(finalizeValuesOf(run).at(-1).slice(2), [
    'completed-with-errors',
    1,
    1,
    'permission-changed',
    1,
    0,
    0,
    0,
  ]);
});

test('OU scope: the finish call holds the current paths of the sent items only', async () => {
  const run = await scopedDeviceScenario({
    items: deviceItemsOf(['dev-1', 'dev-2', 'dev-3']),
    batchSize: 3,
    reader: { rejected: ['dev-3'] },
    recorded: {
      'dev-1': { orgUnitPath: '/Schools/Recorded/North', serialNumber: 'SN-1' },
      'dev-2': { orgUnitPath: '/Schools/Recorded/South', serialNumber: 'SN-2' },
    },
  });
  run.database.onScreen(
    screenOf({
      outside: ['dev-2'],
      paths: {
        'dev-1': '/Schools/North',
        'dev-2': '/Schools/South',
        'dev-3': '/Schools/East',
      },
    }),
  );
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  await batchCall(run, executionId, 'updateApiData', 0, 0);
  assert.deepEqual(finishValuesOf(run).at(-1)[9], [
    '/Schools/North',
    '/Schools/East',
  ]);
  const roundScreen = run.database.screenCalls[0].items;
  assert.deepEqual(roundScreen[0], {
    id: 'dev-1',
    entity: 'device',
    actions: ['devices:bulk-actions', 'devices:write'],
    path: '/Schools/Recorded/North',
  });
  assert.equal(roundScreen[1].path, '/Schools/Recorded/South');
  assert.equal('path' in roundScreen[2], false);
  const finishScreen = run.database.screenCalls.at(-1).items;
  assert.deepEqual(
    finishScreen.map((item) => item.id),
    ['dev-1', 'dev-3'],
  );
});

test('OU scope: a moved device with an own __proto__ ID keeps its recorded path and sends once', async () => {
  // Review round 2 F1: the projected recorded dictionary keeps an own `__proto__` key.
  const ids = [
    'dev-1',
    'dev-2',
    'dev-3',
    '__proto__',
    'constructor',
    'dev-out',
  ];
  const items = ids.map((id) => ({
    [id]: {
      orgUnitPath: {
        before: '/Units/One',
        requested: id === 'dev-out' ? '/Units/Denied' : '/Units/Two',
      },
    },
  }));
  const recorded = Object.fromEntries(
    ids.map((id) => [id, { orgUnitPath: '/Units/One', serialNumber: 'SN-1' }]),
  );
  const run = await scopedDeviceScenario({ items, batchSize: 3, recorded });
  const granted = new Set(['/Units/One', '/Units/Two']);
  const current = new Map(
    ids.map((id) => [id, id === 'dev-out' ? '/Units/Denied' : '/Units/Two']),
  );
  run.database.onScreen((screenItems) =>
    screenItems.map((item) => {
      const currentPath = current.get(item.id) ?? '/Units/One';
      return {
        itemId: item.id,
        currentPath,
        outside: !(
          typeof item.path === 'string' &&
          granted.has(item.path) &&
          (item.destination === undefined || granted.has(item.destination)) &&
          granted.has(currentPath)
        ),
      };
    }),
  );
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  assert.deepEqual(await batchCall(run, executionId, 'updateApiData', 1, 0), {
    outcome: 'succeeded',
    successCount: 2,
    failureCount: 1,
  });
  assert.deepEqual(run.reader.sent, [['__proto__', 'constructor']]);
  const actions = ['devices:bulk-actions', 'devices:write'];
  assert.deepEqual(run.database.screenCalls[0].items, [
    {
      id: '__proto__',
      entity: 'device',
      actions,
      path: '/Units/One',
      destination: '/Units/Two',
    },
    {
      id: 'constructor',
      entity: 'device',
      actions,
      path: '/Units/One',
      destination: '/Units/Two',
    },
    {
      id: 'dev-out',
      entity: 'device',
      actions,
      path: '/Units/One',
      destination: '/Units/Denied',
    },
  ]);
  assert.deepEqual(
    run.database.screenCalls.at(-1).items.map((item) => item.id),
    ['__proto__', 'constructor'],
  );
  const file = await run.store.readJson(
    batchResultsPath(run.jobId, executionId, 'updateApiData', 1),
    1_000_000,
  );
  assert.deepEqual(file.success.map((entry) => Object.keys(entry)[0]).sort(), [
    '__proto__',
    'constructor',
  ]);
  assert.deepEqual(file.failure, [
    { 'dev-out': { error: 'skipped', reason: 'permission-changed' } },
  ]);
});

test('OU scope: a resume from a round file and a resume from a final file read the paths of the sent items', async () => {
  // Resume from a round file: round 1 is on disk and round 2 sends in this call.
  {
    const run = await scopedDeviceScenario({
      items: deviceItemsOf(['dev-1', 'dev-2']),
      batchSize: 2,
      roundSize: 1,
    });
    run.database.onScreen(
      screenOf({
        paths: {
          'dev-1': '/Schools/North',
          'dev-2': '/Schools/South',
        },
      }),
    );
    const { executionId } = await beginRun(run);
    await splitRun(run, executionId);
    await run.database.query(
      'SELECT cc.claim_job_execution_batch($1,$2,$3,$4,$5) AS result',
      [run.customerId, executionId, 'updateApiData', 0, 0],
    );
    await run.store.writeJson(
      batchResultsRoundPath(run.jobId, executionId, 'updateApiData', 0, 1),
      {
        success: [
          {
            'dev-1': {
              notes: 'New note',
              observedAt: '2026-12-12T10:00:00.000Z',
            },
          },
        ],
        failure: [],
      },
      1_000_000,
    );
    const answer = await batchCall(run, executionId, 'updateApiData', 0, 1);
    assert.equal(answer.successCount, 2);
    assert.deepEqual(run.reader.sent, [['dev-2']]);
    assert.deepEqual(finishValuesOf(run).at(-1)[9], [
      '/Schools/North',
      '/Schools/South',
    ]);
    assert.deepEqual(
      run.database.screenCalls.at(-1).items.map((item) => item.id),
      ['dev-1', 'dev-2'],
    );
  }
  // Resume from a final file: the sent item is dev-1. The skipped dev-2 and the protected dev-3 add
  // no path, because neither one left the worker.
  {
    const run = await scopedDeviceScenario({
      items: deviceItemsOf(['dev-1', 'dev-2', 'dev-3']),
      batchSize: 3,
    });
    run.database.onScreen(
      screenOf({
        paths: {
          'dev-1': '/Schools/North',
          'dev-2': '/Schools/South',
          'dev-3': '/Schools/East',
        },
      }),
    );
    const { executionId } = await beginRun(run);
    await splitRun(run, executionId);
    await run.database.query(
      'SELECT cc.claim_job_execution_batch($1,$2,$3,$4,$5) AS result',
      [run.customerId, executionId, 'updateApiData', 0, 0],
    );
    await run.store.writeJson(
      batchResultsPath(run.jobId, executionId, 'updateApiData', 0),
      {
        success: [
          {
            'dev-1': {
              notes: 'New note',
              observedAt: '2026-12-12T10:00:00.000Z',
            },
          },
        ],
        failure: [
          { 'dev-2': { error: 'skipped', reason: 'permission-changed' } },
          { 'dev-3': { error: 'account-protected', outcome: 'failed' } },
        ],
      },
      1_000_000,
    );
    const answer = await batchCall(run, executionId, 'updateApiData', 0, 1);
    assert.equal(answer.successCount, 1);
    assert.equal(answer.failureCount, 2);
    assert.deepEqual(run.reader.sent, []);
    assert.deepEqual(finishValuesOf(run).at(-1)[9], ['/Schools/North']);
    assert.deepEqual(
      run.database.screenCalls.map((call) => call.items.map((item) => item.id)),
      [['dev-1']],
    );
  }
});

test('OU scope: a cancel request wins over the scope check and the items end cancelled', async () => {
  const run = await scopedDeviceScenario({
    items: deviceItemsOf(['dev-1']),
    batchSize: 1,
  });
  run.database.onScreen(() => {
    throw new Error('the screen must not run for a cancelled execution');
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  run.database.cancel(executionId);
  const answer = await batchCall(run, executionId, 'updateApiData', 0, 0);
  assert.deepEqual(answer, {
    outcome: 'cancelled',
    successCount: 0,
    failureCount: 1,
  });
  assert.equal(run.database.screenCalls.length, 0);
  assert.deepEqual(run.reader.sent, []);
  const file = await run.store.readJson(
    batchResultsPath(run.jobId, executionId, 'updateApiData', 0),
    1_000_000,
  );
  assert.deepEqual(file.failure, [{ 'dev-1': { error: 'cancelled' } }]);
});

test('OU scope: a repeated row refuses the batch and the retry finishes', async () => {
  const run = await scopedDeviceScenario({
    items: deviceItemsOf(['dev-1', 'dev-2']),
    batchSize: 2,
  });
  run.database.onScreen((items) => [
    { itemId: items[0].id, currentPath: '/Schools/North', outside: false },
    { itemId: items[0].id, currentPath: '/Schools/North', outside: false },
  ]);
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  assert.deepEqual(
    await refusal(batchCall(run, executionId, 'updateApiData', 0, 0)),
    { statusCode: 409, code: 'step-output-mismatch' },
  );
  assert.deepEqual(run.reader.sent, []);
  assert.equal(run.database.countOf('begin_job_execution_send'), 0);
  run.database.onScreen(screenOf());
  const answer = await batchCall(run, executionId, 'updateApiData', 0, 0);
  assert.equal(answer.successCount, 2);
  assert.deepEqual(run.reader.sent, [['dev-1', 'dev-2']]);
});

test('OU scope: a round loop test spreads the echo type with its own item actions', async () => {
  const run = await scenario({
    items: [echoItem(1), echoItem(2)],
    batchSize: 2,
    add: {
      itemActions: (item) => ({
        entity: 'device',
        actions: ['devices:read'],
        ...(Object.hasOwn(item, 'echo-0001')
          ? { destination: '/Schools/North' }
          : {}),
      }),
    },
  });
  run.database.onScreen(screenOf({ outside: ['echo-0002'] }));
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  const answer = await batchCall(run, executionId, 'updateApiData', 0, 0);
  assert.deepEqual(
    [answer.outcome, answer.successCount, answer.failureCount],
    ['succeeded', 1, 1],
  );
  assert.deepEqual(run.spy.sent, ['echo-0001']);
  assert.deepEqual(run.database.screenCalls[0].items, [
    {
      id: 'echo-0001',
      entity: 'device',
      actions: ['devices:read'],
      destination: '/Schools/North',
    },
    { id: 'echo-0002', entity: 'device', actions: ['devices:read'] },
  ]);
});

/*
 * Users S4-W3: a sent user change never reads Failed without proof. `updateApiData` of one user
 * write batch fails in each repeat, and the errors branch merges the records that the batch left.
 * Each test runs the production job type and Google writer of both user write families.
 */

/**
 * Nine users in rounds of four. Round 1 completes. The requests of round 2 leave, and its file
 * never lands. Round 3 never starts. The double answers the parts in reverse, so the refused
 * journal record of `silent` comes after the other answers of its round.
 */
const stoppedUsers = [
  ...['done', 'refused', 'lost', 'outside'],
  ...['silent', 'answered', 'denied', 'bare'],
  'waiting',
];
/** The outcome of each stopped user: `succeeded`, or the code of its failure entry. */
const stoppedOutcomes = {
  done: 'unknown',
  refused: 'permission-denied',
  lost: 'unknown',
  outside: 'skipped',
  silent: 'unknown',
  answered: 'unknown',
  denied: 'permission-denied',
  bare: 'unknown',
  waiting: 'interrupted',
};

/** Start one user write job. Google stores the change of `lost`, and its answer never arrives. */
async function userWrite(family, userIds, options, start = {}) {
  const directory = accountDirectory({ fakeGoogle, testClock }, userIds, {
    answer: (part, serve) => {
      if (['refused', 'denied'].includes(part.key))
        return googleError(403, 'forbidden');
      const reply = serve();
      return part.key === 'lost' && part.method === 'PATCH' ? null : reply;
    },
  });
  const run = await startAccountRun(location, {
    family,
    action: 'suspend',
    userIds,
    directory,
    options,
    ...start,
  });
  run.state.outside.add('outside');
  return run;
}

/** Run `updateApiData` as Kestra does: three times, and each call fails after its requests left. */
async function stoppedWrite(
  family,
  userIds = stoppedUsers,
  roundSize = 4,
  start = {},
) {
  const run = await userWrite(family, userIds, { roundSize }, start);
  run.refuseWrites(
    (path, value) =>
      path.endsWith('/updateApiData/batchResults0.round2.json') ||
      value.answer?.deviceId === 'silent',
  );
  for (let repeat = 0; repeat < 3; repeat += 1)
    await assert.rejects(run.step('updateApiData'), {
      message: 'job-step-unavailable',
    });
  return run;
}

/** One round file or journal record of the batch. The journal follows the three round slots. */
const slotPath = (run, slot) =>
  batchResultsRoundPath(run.jobId, run.executionId, 'updateApiData', 0, slot);
const slotOf = (run, slot) => run.store.readJson(slotPath(run, slot), 1e6);
/** The journal slot that holds the answer of one user. */
async function answerSlot(run, userId) {
  for (let slot = 4; ; slot += 1)
    if ((await slotOf(run, slot)).answer?.deviceId === userId) return slot;
}
/** The journal slot that holds the send of one user. */
async function sendSlot(run, userId) {
  for (let slot = 4; ; slot += 1)
    if ((await slotOf(run, slot)).sent?.includes(userId)) return slot;
}
/** Replace one job file. A job file is read-only, so the old one goes first. */
async function replaceFile(path, value) {
  const target = join(location, 'jobs', path);
  await rm(target, { force: true });
  await writeFile(
    target,
    typeof value === 'string' ? value : JSON.stringify(value),
  );
}
/** The entry of each user in results.json. */
async function mergedOf(run) {
  const { success, failure } = await run.results();
  return Object.assign({}, ...success, ...failure);
}
/** The outcome of each user in results.json, in the form of `stoppedOutcomes`. */
async function outcomesOf(run) {
  const { success, failure } = await run.results();
  return Object.fromEntries([
    ...success.map((entry) => [Object.keys(entry)[0], 'succeeded']),
    ...failure.map((entry) => [
      Object.keys(entry)[0],
      Object.values(entry)[0].error,
    ]),
  ]);
}
const lostAnswer = {
  error: 'unknown',
  outcome: 'unknown',
  fallback: 'network-failure',
};
/** The rows of the audit index. */
const indexOf = (run) =>
  run.database
    .valuesOf('record_entity_jobs')
    .flatMap(([, , rows]) => JSON.parse(rows));
/** What the change report reads for each index row: its outcome, and if a new value is missing. */
async function reportOf(run) {
  const time = new Date().toISOString();
  const report = await changeReportJobTypes()[1].handlers[
    'readEntityChanges'
  ].sendRound(
    indexOf(run).map(({ itemKey, outcome, batch }, row) => ({
      [row]: {
        jobId: run.jobId,
        executionId: run.executionId,
        displayId: 'UAC-001',
        type: run.definition.type,
        itemKey,
        batch,
        outcome,
        recordedAt: time,
        begunAt: time,
        actorId: null,
      },
    })),
    { store: run.store },
  );
  return report.success.map((entry, row) => [
    entry[row].outcome,
    Object.values(entry[row].after).some(
      ({ state }) => state === 'unavailable',
    ),
  ]);
}

test('S4-W3: an answer that proves its change stays Succeeded on the errors branch', async () => {
  // The answer of Google proves this one field action (Users S4-W4).
  const run = await stoppedWrite(
    'account',
    ['done', 'refused', 'answered', 'denied', 'waiting'],
    2,
    { action: 'require-password-change' },
  );
  const [{ done }] = (await slotOf(run, 1)).success;
  const { answer } = await slotOf(run, await answerSlot(run, 'answered'));
  assert.deepEqual(await run.finalize({ failed: true }), {
    status: 'failed',
    successCount: 2,
    failureCount: 3,
  });
  const merged = await mergedOf(run);
  // One success comes from its round file, and the other one from its journal record.
  assert.deepEqual(merged.done, done);
  assert.deepEqual(merged.answered, answer.value);
  for (const { outcome, observed } of [merged.done, merged.answered])
    assert.deepEqual(
      [outcome, observed],
      ['succeeded', { changePasswordAtNextLogin: true }],
    );
});

for (const family of ['account', 'value']) {
  test(`S4-W4 ${family}: the errors branch leaves each user with a 2xx answer Unknown`, async () => {
    const run = await stoppedWrite(family);
    const { success, failure } = await slotOf(run, 1);
    assert.deepEqual(success, []);
    const { answer } = await slotOf(run, await answerSlot(run, 'answered'));
    await run.finalize({ failed: true });
    const { done, answered, bare } = await mergedOf(run);
    assert.deepEqual(done, Object.assign({}, ...failure).done);
    assert.deepEqual(answered, answer.value);
    for (const entry of [done, answered, bare])
      assert.deepEqual(untimed(entry), {
        outcome: 'unknown',
        error: 'unknown',
        fallback: 'invalid-response',
        googleStatus: 200,
      });
  });

  test(`S4-W4 ${family}: a cancel before the read-back keeps the read-back of its batch, and a batch that did not send reads Cancelled`, async () => {
    const run = await userWrite(
      family,
      ['done', 'lost', 'waiting'],
      {},
      { job: { jobId: randomUUID(), customerId: 'C0123456', batchSize: 2 } },
    );
    await run.step('updateApiData');
    run.database.execution.cancelRequested = true;
    await run.step('updateApiData', { batch: 1 });
    await run.readBack();
    assert.deepEqual(run.sleeps, [40_000], 'the cancel shortens no wait');
    assert.deepEqual(await run.finalize(), {
      status: 'cancelled',
      successCount: 2,
      failureCount: 1,
    });
    assert.deepEqual(await outcomesOf(run), {
      done: 'succeeded',
      lost: 'succeeded',
      waiting: 'cancelled',
    });
    const { done, lost } = await mergedOf(run);
    assert.deepEqual(
      [done.verifiedBy, lost.verifiedBy],
      ['read-back', 'read-back'],
    );
    // The value job repeats a lost request inside one call, so this names each user once.
    for (const parts of [run.directory.patches(), run.directory.reads()])
      assert.deepEqual(
        [...new Set(parts.map((part) => part.key))],
        ['done', 'lost'],
      );
    assert.deepEqual(run.events[1].event.ids, ['done', 'lost']);
  });

  test(`S4-W3 ${family}: a definite failure and a skip of a completed round keep their entries`, async () => {
    const run = await stoppedWrite(family);
    const round = Object.assign({}, ...(await slotOf(run, 1)).failure);
    await run.finalize({ failed: true });
    const { refused, outside } = await mergedOf(run);
    assert.deepEqual(refused, round.refused);
    assert.equal(refused.error, 'permission-denied');
    assert.deepEqual(outside, {
      error: 'skipped',
      reason: 'permission-changed',
    });
  });

  test(`S4-W3 ${family}: an unknown of a completed round and a send without an answer are Unknown`, async () => {
    const run = await stoppedWrite(family);
    const round = Object.assign({}, ...(await slotOf(run, 1)).failure);
    assert.equal(round.lost.error, 'unknown');
    const summary = await run.finalize({ failed: true });
    assert.equal(summary.status, 'needs-review');
    const { lost, silent } = await mergedOf(run);
    assert.deepEqual(lost, round.lost, 'the recorded evidence stays');
    assert.deepEqual(silent, lostAnswer);
    // Google can hold both changes, so neither user reads that Google refused.
    const textOf =
      family === 'account' ? userAccountFailureText : userAttributeFailureText;
    assert.deepEqual(
      [lost, silent].map(({ fallback }) => textOf(fallback)),
      Array(2).fill('The network failed before Google answered.'),
    );
  });

  test(`S4-W3 ${family}: a user without an answer reads network-failure, and each other Unknown user keeps its code`, async () => {
    /** One part failure for each user, and the code that the user keeps. */
    const parts = {
      lost: ['transient', 0, 'ECONNRESET', 'network-failure'],
      missing: ['transient', 0, 'missing-part', 'network-failure'],
      stopped: ['aborted', 0, null, 'network-failure'],
      fault: ['transient', 503, 'backendError', 'provider-unavailable'],
      // An Unknown user names no refusal of Google (Users S4-W5).
      refused: ['rejected', 409, 'conflict', 'invalid-response'],
      // No token means that no HTTP answer exists either, and the token code names the cause.
      token: [
        'auth',
        0,
        'delegation-not-authorized',
        'delegation-not-authorized',
      ],
    };
    const failed = new Map(
      Object.entries(parts).map(([userId, [kind, status, reason]]) => [
        userId,
        // After a repeat, even a refusal proves nothing about the first request.
        {
          kind,
          status,
          reason,
          attempts: { quota: 0, transient: 1 },
          body: null,
        },
      ]),
    );
    const write = async () => ({ succeeded: new Map(), failed });
    const read = async () => ({ values: new Map(), missing: [], failed });
    const run = await startAccountRun(location, {
      family,
      action: 'suspend',
      userIds: Object.keys(parts),
      directory: {
        writer: {
          writeAccounts: write,
          writeValues: write,
          accountReads: read,
          valueReads: read,
        },
      },
    });
    // The write answer gives the code, and each read-back keeps it.
    for (const [step, drive] of [
      ['updateApiData', () => run.step('updateApiData')],
      ['verifyApiData', () => run.readBack()],
    ]) {
      await drive();
      const entries = await run.entries(step);
      assert.deepEqual(
        Object.fromEntries(
          Object.entries(entries).map(([userId, entry]) => [
            userId,
            [entry.error, entry.fallback, entry.googleStatus],
          ]),
        ),
        Object.fromEntries(
          Object.entries(parts).map(([userId, [, status, , code]]) => [
            userId,
            ['unknown', code, status === 0 ? undefined : status],
          ]),
        ),
        step,
      );
    }
  });

  test(`S4-W3 ${family}: a cancel request before a repeat leaves network-failure for a user without an answer`, async () => {
    const userIds = ['lost', 'busy'];
    const directory = accountDirectory({ fakeGoogle, testClock }, userIds, {
      answer: (part, serve) => {
        // The cancel request lands while the only request of each user is on its way.
        run.database.execution.cancelRequested = true;
        if (part.key === 'busy') return googleError(429, 'rateLimitExceeded');
        serve();
        return null;
      },
    });
    const run = await startAccountRun(location, {
      family,
      action: 'suspend',
      userIds,
      directory,
    });
    await run.step('updateApiData');
    await run.finalize({ failed: true });
    assert.equal(directory.patches().length, 2, 'no repeat left');
    const { lost, busy } = await mergedOf(run);
    assert.deepEqual(
      [lost, busy].map(({ error, fallback }) => [error, fallback]),
      [
        ['unknown', 'network-failure'],
        // Google answered this user. An Unknown user names no refusal of Google (Users S4-W5).
        ['unknown', 'invalid-response'],
      ],
    );
  });

  test(`S4-W3 ${family}: a journal answer without its round file gives its outcome, and Unknown without a proof`, async () => {
    const run = await stoppedWrite(family);
    const recorded = {};
    for (const userId of ['answered', 'denied', 'bare'])
      recorded[userId] = await slotOf(run, await answerSlot(run, userId));
    // The record of `bare` names a success and holds no observed state.
    const { round, answer } = recorded.bare;
    await replaceFile(slotPath(run, await answerSlot(run, 'bare')), {
      round,
      answer: { ...answer, value: { outcome: 'succeeded' } },
    });
    await run.finalize({ failed: true });
    const { answered, denied, bare } = await mergedOf(run);
    assert.deepEqual(answered, recorded.answered.answer.value);
    assert.equal(answered.fallback, 'invalid-response');
    assert.deepEqual(denied, recorded.denied.answer.value);
    assert.equal(denied.error, 'permission-denied');
    assert.deepEqual(bare, lostAnswer);
  });

  test(`S4-W3 ${family}: a user without a send is interrupted, and cancelled under a cancel request`, async () => {
    for (const [cancelRequested, error] of [
      [false, 'interrupted'],
      [true, 'cancelled'],
    ]) {
      // Only the first of two rounds completed.
      const first = await userWrite(family, ['done', 'waiting'], {
        roundSize: 1,
      });
      // The second round stops before its gate.
      first.state.connection = () => {
        if (first.directory.patches().length === 0)
          return {
            outcome: 'ready',
            generation: 7,
            credentialId: randomUUID(),
            envelope: {},
          };
        throw new Error('the database is not available');
      };
      await assert.rejects(first.step('updateApiData'));
      // The same user in a batch that also holds an Unknown user.
      const mixed = await stoppedWrite(family);
      for (const run of [first, mixed]) {
        run.database.execution.cancelRequested = cancelRequested;
        const { status } = await run.finalize({ failed: true });
        assert.equal(status, 'needs-review');
        const { done, waiting } = await mergedOf(run);
        assert.equal(done.outcome, 'unknown');
        assert.deepEqual(waiting, { error });
        assert.equal(
          run.directory.patches().some((part) => part.key === 'waiting'),
          false,
        );
      }
    }
  });

  test(`S4-W3 ${family}: the audit index, the counts, the change report, and the status follow the merged entries`, async () => {
    const run = await stoppedWrite(family);
    assert.deepEqual(await run.finalize({ failed: true }), {
      status: 'needs-review',
      successCount: 0,
      failureCount: 9,
    });
    assert.deepEqual(await outcomesOf(run), stoppedOutcomes);
    assert.equal((await run.results()).status, 'needs-review');
    const [, , ...summary] = run.database.valuesOf('finalize_job_execution')[0];
    // The last four values: one skipped, no cancelled, five unknown, and no expired user.
    assert.deepEqual(summary, [
      'needs-review',
      0,
      9,
      'request-failed',
      1,
      0,
      5,
      0,
    ]);
    const index = indexOf(run);
    // The index keeps an outcome that is not a failure. Every other code is a failed user.
    assert.deepEqual(
      Object.fromEntries(index.map((row) => [row.entityId, row.outcome])),
      Object.fromEntries(
        Object.entries(stoppedOutcomes).map(([userId, outcome]) => [
          userId,
          ['succeeded', 'unknown', 'skipped'].includes(outcome)
            ? outcome
            : 'failed',
        ]),
      ),
    );
    // The change report reads the merged entry of each index row.
    assert.deepEqual(
      await reportOf(run),
      index.map(({ outcome }) => [outcome, true]),
    );
  });

  test(`S4-W3 ${family}: a batch without an Unknown user stays Failed`, async () => {
    const run = await stoppedWrite(family, ['refused', 'denied', 'waiting'], 1);
    assert.deepEqual(await run.finalize({ failed: true }), {
      status: 'failed',
      successCount: 0,
      failureCount: 3,
    });
  });

  test(`S4-W3 ${family}: a batch with its final write file takes the entries of that file`, async () => {
    const run = await userWrite(family, stoppedUsers.slice(0, 4));
    await run.step('updateApiData');
    const entries = await run.entries('updateApiData');
    // The round file holds the same entries, so only the final file can answer here.
    await replaceFile(slotPath(run, 1), '{');
    assert.deepEqual(await run.finalize({ failed: true }), {
      status: 'needs-review',
      successCount: 0,
      failureCount: 4,
    });
    assert.deepEqual(await mergedOf(run), entries);
  });

  test(`S4-W3 ${family}: each batch takes its own records`, async () => {
    // Batch 0 has its read-back file, batch 1 stops in its second round, and batch 2 never starts.
    const run = await userWrite(
      family,
      ['done', 'lost', 'answered', 'silent', 'waiting'],
      { roundSize: 1 },
      { job: { jobId: randomUUID(), customerId: 'C0123456', batchSize: 2 } },
    );
    await run.step('updateApiData');
    run.refuseWrites(
      (path, value) =>
        path.endsWith('/batchResults1.round2.json') ||
        value.answer?.deviceId === 'silent',
    );
    await assert.rejects(run.step('updateApiData', { batch: 1 }));
    // Each poll round settles batch 0 and then stops at batch 1, which has no write file.
    await assert.rejects(run.round(0), { message: 'step-input-missing' });
    run.directory.clock.time += 40_000;
    await assert.rejects(run.round(1), { message: 'step-input-missing' });
    assert.deepEqual(await run.finalize({ failed: true }), {
      status: 'needs-review',
      successCount: 2,
      failureCount: 3,
    });
    // Only the read-back file of batch 0 proves a success.
    assert.deepEqual(await outcomesOf(run), {
      done: 'succeeded',
      lost: 'succeeded',
      answered: 'unknown',
      silent: 'unknown',
      waiting: 'interrupted',
    });
    assert.equal((await mergedOf(run)).lost.verifiedBy, 'read-back');
    assert.deepEqual(
      await reportOf(run),
      indexOf(run).map(({ outcome }) => [outcome, outcome !== 'succeeded']),
    );
  });

  test(`S4-W3 ${family}: a repeated finalize gives the same file and reaches neither Google nor the cache`, async () => {
    const run = await stoppedWrite(family);
    const requests = () => [
      run.directory.tokens(),
      run.directory.patches().length,
      run.directory.reads().length,
    ];
    const before = requests();
    const path = join(
      location,
      'jobs',
      resultsPath(run.jobId, run.executionId),
    );
    // The first call writes the file, and the database refuses its summary.
    const { query } = run.database;
    run.database.query = async (text, values) => {
      if (!text.includes('cc.finalize_job_execution'))
        return await query(text, values);
      run.database.query = query;
      throw new Error('the database is not available');
    };
    await assert.rejects(run.finalize({ failed: true }));
    const bytes = await readFile(path, 'utf8');
    for (let repeat = 0; repeat < 2; repeat += 1) {
      assert.deepEqual(await run.finalize({ failed: true }), {
        status: 'needs-review',
        successCount: 0,
        failureCount: 9,
      });
      assert.equal(await readFile(path, 'utf8'), bytes);
    }
    assert.equal(run.database.execution.status, 'needs-review');
    assert.deepEqual(requests(), before);
    assert.deepEqual(run.events, []);
    assert.equal(
      run.database.calls.some(({ name }) => name.startsWith('apply_')),
      false,
    );
  });

  test(`S4-W3 ${family}: an unreadable or a foreign record is Unknown, never Succeeded or Failed`, async () => {
    /** Change the round 1 entry of `outside`, the one user without a journal record. */
    const roundEntry = (kind, entry) => async (run) => {
      const { success, failure } = await slotOf(run, 1);
      const arrays = {
        success,
        failure: failure.filter((item) => item.outside === undefined),
      };
      arrays[kind].push({ outside: entry });
      await replaceFile(slotPath(run, 1), arrays);
    };
    /**
     * Replace the journal record that holds the answer of one user. The default user has a recorded
     * refusal, so a case fails when that record still counts.
     */
    const answerRecord =
      (change, userId = 'denied') =>
      async (run) => {
        const slot = await answerSlot(run, userId);
        await replaceFile(
          slotPath(run, slot),
          typeof change === 'function'
            ? change(await slotOf(run, slot))
            : change,
        );
      };
    const answerValue = (value) =>
      answerRecord(({ round, answer }) => ({
        round,
        answer: { ...answer, value },
      }));
    /** Write more records behind the last one of the journal. */
    const append = async (run, ...records) => {
      let slot = 4;
      while (await run.store.exists(slotPath(run, slot))) slot += 1;
      for (const [index, record] of records.entries())
        await replaceFile(slotPath(run, slot + index), record);
    };
    const resend = { round: 1, attempt: 2, sent: ['denied'] };
    const proven = { outcome: 'succeeded', observed: {} };
    const cases = [
      [
        'a round file that is no JSON',
        (run) => replaceFile(slotPath(run, 1), '{'),
        ['outside'],
      ],
      [
        'a round file of other users',
        (run) =>
          replaceFile(slotPath(run, 1), {
            success: [{ stranger: proven }, { waiting: proven }],
            failure: [],
          }),
        ['outside'],
      ],
      ...[
        ['success', { outcome: 'succeeded' }],
        ['success', { observed: {} }],
        ['success', { outcome: 'succeeded', observed: {}, error: 'unknown' }],
        ['failure', { outcome: 'failed', error: 'no-such-code' }],
        ['failure', { outcome: 'unknown', error: 'request-failed' }],
      ].map(([kind, entry]) => [
        `a round ${kind} without a proof: ${JSON.stringify(entry)}`,
        roundEntry(kind, entry),
        ['outside'],
      ]),
      // A record without a readable name can name each user of the batch. The records behind it
      // still count.
      [
        'a journal record that is no JSON',
        answerRecord('{', 'bare'),
        ['bare', 'waiting'],
      ],
      [
        'a journal record of another shape',
        answerRecord({ round: 1 }),
        ['denied', 'waiting'],
      ],
      // A foreign record stands in the place of the send of `silent`, so that send is lost.
      ...[
        { round: 1, sent: ['stranger'] },
        { round: 1, sent: ['silent', 'stranger'] },
        { round: 1, sent: [] },
        { round: 0, sent: ['silent'] },
        { round: 3, sent: ['silent'] },
        { round: 1, answer: { deviceId: 'stranger', value: {} } },
      ].map((record) => [
        `a foreign journal record: ${JSON.stringify(record)}`,
        async (run) =>
          replaceFile(slotPath(run, await sendSlot(run, 'silent')), record),
        ['waiting'],
      ]),
      [
        'a journal answer with a foreign code',
        answerValue({ outcome: 'failed', error: 'no-such-code' }),
        ['denied'],
      ],
      [
        'a journal answer of a user that never left',
        answerValue({ error: 'skipped', reason: 'permission-changed' }),
        ['denied'],
      ],
      [
        'a journal answer that reads interrupted behind a send',
        answerValue({ error: 'interrupted' }),
        ['denied'],
      ],
      [
        'a journal answer in the round of other users',
        answerRecord(({ answer }) => ({
          round: 0,
          answer: { ...answer, deviceId: 'waiting' },
        })),
        ['denied', 'waiting'],
      ],
      [
        'an answer that is older than the last send',
        (run) => append(run, resend),
        ['denied'],
      ],
      [
        'a late answer of an older attempt than the last send',
        async (run) =>
          append(
            run,
            resend,
            await slotOf(run, await answerSlot(run, 'denied')),
          ),
        ['denied'],
      ],
      [
        'a folder in the place of a journal record',
        async (run) => {
          const path = join(
            location,
            'jobs',
            slotPath(run, await answerSlot(run, 'denied')),
          );
          await rm(path);
          await mkdir(path);
        },
        ['denied', 'waiting'],
      ],
      [
        'round and journal records that nobody can open',
        (run) => {
          for (const name of ['readJson', 'exists']) {
            const call = run.store[name];
            run.store[name] = async (path, ...rest) => {
              if (!path.includes('/updateApiData/batchResults0.round'))
                return await call(path, ...rest);
              throw Object.assign(new Error('refused'), { code: 'EACCES' });
            };
          }
        },
        stoppedUsers,
      ],
      [
        'a final file that is no JSON',
        (run) =>
          replaceFile(
            batchResultsPath(run.jobId, run.executionId, 'updateApiData', 0),
            '{',
          ),
        ['waiting'],
      ],
    ];
    for (const [name, damage, unknown] of cases) {
      const run = await stoppedWrite(family);
      await damage(run);
      const { status } = await run.finalize({ failed: true });
      assert.equal(status, 'needs-review', name);
      assert.deepEqual(
        await outcomesOf(run),
        {
          ...stoppedOutcomes,
          ...Object.fromEntries(unknown.map((userId) => [userId, 'unknown'])),
        },
        name,
      );
    }
  });

  test(`S4-W3 ${family}: a read fault that can pass ends no job, and the repeat reads the record`, async () => {
    const run = await stoppedWrite(family);
    const { readJson } = run.store;
    run.store.readJson = async (path, maximum) => {
      if (path !== slotPath(run, 1)) return await readJson(path, maximum);
      run.store.readJson = readJson;
      throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
    };
    await assert.rejects(run.finalize({ failed: true }), {
      message: 'job-step-unavailable',
    });
    await run.finalize({ failed: true });
    assert.deepEqual(await outcomesOf(run), stoppedOutcomes);
  });

  test(`S4-W3 ${family}: a batch call that still runs sends nothing after finalize reads its records`, async () => {
    const run = await userWrite(family, ['first', 'second'], { roundSize: 1 });
    let arrive;
    const arrived = new Promise((resolve) => (arrive = resolve));
    let release;
    const released = new Promise((resolve) => (release = resolve));
    // The errors branch waits for no sibling batch. This call stops before its second round.
    const { query } = run.database;
    let screens = 0;
    run.database.query = async (text, values) => {
      if (text.includes('screen_job_batch_scope') && (screens += 1) === 2) {
        arrive();
        await released;
      }
      return await query(text, values);
    };
    const call = run.step('updateApiData').catch(({ message }) => message);
    await arrived;
    // It goes on after finalize read its records and before results.json lands.
    const { writeJson } = run.store;
    run.store.writeJson = async (path, value, maximum) => {
      if (path === resultsPath(run.jobId, run.executionId)) {
        release();
        await call;
      }
      return await writeJson(path, value, maximum);
    };
    await run.finalize({ failed: true });
    assert.deepEqual(await outcomesOf(run), {
      first: 'unknown',
      second: 'interrupted',
    });
    assert.deepEqual(
      run.directory.patches().map((part) => part.key),
      ['first'],
      'a user that reads interrupted got no request',
    );
    assert.equal(await call, 'step-busy');
  });

  test(`S4-W3 ${family}: a job that stops before its first request still ends`, async () => {
    const options = await userWrite(family, ['done'], { roundSize: 0 });
    await assert.rejects(options.step('updateApiData'));
    // The step of this job never runs, so the database refuses each claim.
    const split = await userWrite(family, ['done'], {}, { split: false });
    for (const run of [options, split]) {
      assert.equal((await run.finalize({ failed: true })).status, 'failed');
      assert.deepEqual(await outcomesOf(run), { done: 'interrupted' });
    }
  });

  test(`S4-W3 ${family}: a batch of one round that stops after its request left reads Unknown`, async () => {
    const run = await userWrite(family, ['done', 'silent'], { roundSize: 250 });
    // The journal holds the send alone: no answer record, no round file, and no final file lands.
    run.refuseWrites(
      (path, value) =>
        /\/batchResults0(\.round1)?\.json$/.test(path) ||
        value.answer !== undefined,
    );
    for (let repeat = 0; repeat < 3; repeat += 1)
      await assert.rejects(run.step('updateApiData'), {
        message: 'job-step-unavailable',
      });
    const summary = await run.finalize({ failed: true });
    assert.equal(summary.status, 'needs-review');
    assert.deepEqual(await mergedOf(run), {
      done: lostAnswer,
      silent: lostAnswer,
    });
  });

  test(`S4-W3 ${family}: a finalize that cannot end the sends of a batch ends no job`, async () => {
    const run = await stoppedWrite(family);
    const { query } = run.database;
    run.database.query = async (text, values) => {
      if (
        !text.includes('claim_job_execution_batch') ||
        values[4] !== 2_147_483_647
      )
        return await query(text, values);
      run.database.query = query;
      throw Object.assign(new Error('connection lost'), { code: '08006' });
    };
    await assert.rejects(run.finalize({ failed: true }), {
      message: 'job-step-unavailable',
    });
    assert.equal(
      await run.store.exists(resultsPath(run.jobId, run.executionId)),
      false,
    );
    await run.finalize({ failed: true });
    assert.deepEqual(await outcomesOf(run), stoppedOutcomes);
  });
}

/*
 * Users S4-W5: the wait and the read-back of a user write job run in the poll loop of the job flow.
 * Each test covers both families, and each batch holds one user unless the test names another size.
 */

const writeFamilies = ['account', 'value'];

/** Start one job and send each batch. A read shows the change of a user from its second on. */
async function sentWrite(family, showsAt, { batchSize = 1 } = {}) {
  const userIds = Object.keys(showsAt);
  const run = await startAccountRun(location, {
    family,
    action: 'suspend',
    userIds,
    directory: accountDirectory({ fakeGoogle, testClock }, userIds, {
      shows: (userId, second) => (second < showsAt[userId] ? 'old' : undefined),
    }),
    job: { jobId: randomUUID(), customerId: 'C0123456', batchSize },
  });
  for (let batch = 0; batch * batchSize < userIds.length; batch += 1)
    await run.step('updateApiData', { batch });
  return run;
}
const readUsers = (run) => run.directory.reads().map((part) => part.key);
/** Record the users of each cache write. `refuse(ids)` true makes the write fail. */
function cacheWrites(run, refuse = () => false) {
  const written = [];
  run.state.cacheAnswer = (ids) => {
    if (refuse(ids)) throw new Error('The cache is not available.');
    written.push(...ids);
    return { applied: ids.length, changed: ids };
  };
  return written;
}
const roundLost = { message: 'job-step-unavailable' };
/** Run `act` before the next call of one database function. */
function beforeCall({ database }, name, act) {
  const { query } = database;
  database.query = async (text, values) => {
    if (text.includes(`cc.${name}(`)) {
      database.query = query;
      await act();
    }
    return await query(text, values);
  };
}

test('S4-W5: split of a user write job answers the send step alone', async () => {
  for (const family of writeFamilies) {
    const run = await startAccountRun(location, {
      family,
      action: 'suspend',
      userIds: ['u1', 'u2'],
      directory: accountDirectory({ fakeGoogle, testClock }, ['u1', 'u2']),
      job: { jobId: randomUUID(), customerId: 'C0123456', batchSize: 1 },
    });
    assert.deepEqual(run.plan, {
      batches: [0, 1],
      steps: ['updateApiData'],
      tail: [],
      after: [],
      pollStep: 'verifyApiData',
    });
    // The row of the cache step starts here too. The first poll starts the row of the read-back.
    const started = () =>
      run.database
        .valuesOf('start_job_execution_step')
        .map(([, , step, counts]) => [step, counts]);
    assert.deepEqual(started(), [
      ['updateApiData', [1, 1]],
      ['updateEntityCache', [1, 1]],
    ]);
    for (const batch of [0, 1]) await run.step('updateApiData', { batch });
    await run.round(0);
    assert.deepEqual(started()[2], ['verifyApiData', [1, 1]]);
  }
});

test('S4-W5: a waiting user write job never awaits devices', async () => {
  for (const family of writeFamilies) {
    const run = await sentWrite(family, { u1: 61 });
    for (const [round, waitSeconds] of [40, 20, 30].entries()) {
      assert.deepEqual(await run.round(round), { done: false, waitSeconds });
      assert.equal(run.database.execution.status, 'running');
      run.directory.clock.time += waitSeconds * 1000;
    }
    assert.deepEqual(await run.round(3), { done: true, waitSeconds: 0 });
    assert.deepEqual(run.database.valuesOf('set_job_execution_awaiting'), []);
    assert.equal((await run.finalize()).status, 'completed');
  }
});

test('S4-W5: the cache write follows the final read-back file of its batch', async () => {
  for (const family of writeFamilies) {
    const run = await sentWrite(family, { quick: 1, slow: 47, never: 91 });
    const written = cacheWrites(run);
    const { writeJson } = run.store;
    const order = [];
    run.store.writeJson = async (path, value, maximum) => {
      const [, step, batch] =
        /\/([A-Za-z]+)\/batchResults(\d)\.json$/.exec(path) ?? [];
      if (step !== undefined) order.push([step, batch, [...written]]);
      return await writeJson(path, value, maximum);
    };
    const { clock } = run.directory;
    assert.deepEqual(await run.round(0), { done: false, waitSeconds: 40 });
    assert.deepEqual(order, []);
    clock.time += 40_000;
    assert.deepEqual(await run.round(1), { done: false, waitSeconds: 20 });
    const quick = [
      ['verifyApiData', '0', []],
      ['updateEntityCache', '0', ['quick']],
    ];
    assert.deepEqual(order, quick);
    clock.time += 20_000;
    await run.round(2);
    const slow = [
      ['verifyApiData', '1', ['quick']],
      ['updateEntityCache', '1', ['quick', 'slow']],
    ];
    assert.deepEqual(order, [...quick, ...slow]);
    clock.time += 30_000;
    // The cache function gets no user without a match, and its step still ends for that batch.
    assert.deepEqual(await run.round(3), { done: true, waitSeconds: 0 });
    assert.deepEqual(order.slice(4), [
      ['verifyApiData', '2', ['quick', 'slow']],
      ['updateEntityCache', '2', ['quick', 'slow']],
    ]);
    assert.deepEqual(await run.finalize(), {
      status: 'needs-review',
      successCount: 2,
      failureCount: 1,
    });
  }
});

test('S4-W5: a lost cache write repeats, and the loop goes on until it lands', async () => {
  const done = { done: true, waitSeconds: 0 };
  const read = async (family, showsAt) => {
    const run = await sentWrite(family, showsAt);
    await run.round(0);
    run.directory.clock.time += 40_000;
    return run;
  };
  for (const family of writeFamilies) {
    // The write of the second batch of three fails twice, and Kestra repeats the round.
    const lost = await read(family, { u1: 1, u2: 1, u3: 1 });
    let faults = 2;
    const written = cacheWrites(
      lost,
      (ids) => ids.includes('u2') && (faults -= 1) >= 0,
    );
    for (let repeat = 0; repeat < 2; repeat += 1) {
      await assert.rejects(lost.round(1), roundLost);
      assert.deepEqual(written, ['u1']);
    }
    assert.deepEqual(await lost.round(1), done);
    assert.deepEqual(written, ['u1', 'u2', 'u3']);
    assert.deepEqual(readUsers(lost), ['u1', 'u2', 'u3'], 'no second read');
    assert.equal((await lost.finalize()).status, 'completed');

    // The poll step ended before the write landed, so the round polls nothing.
    const ended = await read(family, { u1: 1 });
    faults = 1;
    const late = cacheWrites(ended, () => (faults -= 1) >= 0);
    await assert.rejects(ended.round(1), roundLost);
    ended.database.execution.steps.find(
      ({ name }) => name === 'verifyApiData',
    ).status = 'succeeded';
    assert.deepEqual(await ended.round(1), done);
    assert.deepEqual(late, ['u1']);

    // The final file landed and its finish call was lost.
    const unfinished = await read(family, { u1: 1 });
    const kept = cacheWrites(unfinished);
    beforeCall(unfinished, 'finish_job_execution_batch', () => {
      throw new Error('The database is not available.');
    });
    await assert.rejects(unfinished.round(1), roundLost);
    assert.deepEqual(kept, []);
    assert.deepEqual(await unfinished.round(1), done);
    assert.deepEqual(kept, ['u1']);

    // Another call of this round ends the batch meanwhile, and its cache write is lost.
    const doubled = await read(family, { u1: 1 });
    faults = 1;
    const once = cacheWrites(doubled, () => (faults -= 1) >= 0);
    let full = true;
    doubled.refuseWrites(
      (path) => full && path.endsWith('/verifyApiData/batchResults0.json'),
    );
    await assert.rejects(doubled.round(1), roundLost);
    full = false;
    beforeCall(doubled, 'record_job_execution_poll_round', () =>
      assert.rejects(doubled.round(1), roundLost),
    );
    assert.deepEqual(await doubled.round(1), done);
    assert.deepEqual(once, ['u1']);

    // A higher attempt owns the write, so this round cannot say that it landed.
    const owned = await read(family, { u1: 1 });
    const own = cacheWrites(owned);
    await owned.database.query('SELECT cc.claim_job_execution_batch($1)', [
      ...['C0123456', owned.executionId, 'updateEntityCache', 0, 15],
    ]);
    assert.deepEqual(await owned.round(1), { done: false, waitSeconds: 1 });
    assert.deepEqual(own, []);
    assert.deepEqual(await owned.round(2), done);
    assert.deepEqual(own, ['u1']);
  }
});

test('S4-W5: a long read-back round stops after 10 minutes and the next round goes on', async () => {
  for (const family of writeFamilies) {
    const run = await sentWrite(family, { u1: 1, u2: 1, u3: 1 });
    await run.round(0);
    const { clock, writer } = run.directory;
    clock.time += 40_000;
    // Each read call takes five minutes.
    for (const name of ['accountReads', 'valueReads']) {
      const read = writer[name].bind(writer);
      writer[name] = async (...values) => {
        clock.time += 300_000;
        return await read(...values);
      };
    }
    assert.deepEqual(await run.round(1), { done: false, waitSeconds: 0 });
    assert.deepEqual(readUsers(run), ['u1', 'u2']);
    assert.deepEqual(await run.round(2), { done: true, waitSeconds: 0 });
    assert.deepEqual(readUsers(run), ['u1', 'u2', 'u3']);
    assert.equal((await run.finalize()).successCount, 3);
  }
});

/** Run the rounds at seconds 0, 40, and 60. `slow` waits for its third read. */
async function openReadBack(family) {
  const showsAt = { quick: 1, middle: 47, slow: 80 };
  const run = await sentWrite(family, showsAt, { batchSize: 3 });
  for (const [round, waitSeconds] of [40, 20, 30].entries()) {
    assert.deepEqual(await run.round(round), { done: false, waitSeconds });
    run.directory.clock.time += waitSeconds * 1000;
  }
  return run;
}
const pollPath = (run, round) =>
  batchResultsRoundPath(run.jobId, run.executionId, 'verifyApiData', 0, round);

test('S4-W5: a match of the newest round file stays Succeeded on the errors branch', async () => {
  for (const family of writeFamilies) {
    const run = await openReadBack(family);
    const newest = await run.store.readJson(pollPath(run, 3), 1e6);
    assert.deepEqual(await run.finalize({ failed: true }), {
      status: 'needs-review',
      successCount: 2,
      failureCount: 1,
    });
    const { success } = await run.results();
    assert.deepEqual(success, newest.success);
    assert.deepEqual(
      success.map((entry) => {
        const [[userId, { outcome, verifiedBy }]] = Object.entries(entry);
        return [userId, outcome, verifiedBy];
      }),
      [
        ['quick', 'succeeded', 'read-back'],
        ['middle', 'succeeded', 'read-back'],
      ],
    );
    // Without a readable newest file, the file before it still proves its own match.
    const damaged = await openReadBack(family);
    await replaceFile(pollPath(damaged, 3), '{');
    await damaged.finalize({ failed: true });
    assert.deepEqual(await outcomesOf(damaged), {
      quick: 'succeeded',
      middle: 'unknown',
      slow: 'unknown',
    });
  }
});

test('S4-W5: an open read-back is Unknown on the errors branch', async () => {
  for (const family of writeFamilies) {
    // The first job stops after its second read, and the other one before its first round.
    for (const [run, open] of [
      [await openReadBack(family), ['slow']],
      [await sentWrite(family, { u1: 1, u2: 1 }), ['u1', 'u2']],
    ]) {
      const sent = await run.entries('updateApiData');
      const { status } = await run.finalize({ failed: true });
      assert.equal(status, 'needs-review');
      const merged = await mergedOf(run);
      for (const userId of open) {
        assert.equal(merged[userId].error, 'unknown', userId);
        // No wait of a round reaches results.json.
        for (const field of ['pollAfter', 'pollCount'])
          assert.equal(Object.hasOwn(merged[userId], field), false, field);
      }
      assert.deepEqual(merged[open[0]], sent[open[0]]);
    }
  }
});

test('S4-W5: a cancel during the wait keeps the read-back of each sent user', async () => {
  for (const family of writeFamilies) {
    const run = await sentWrite(family, { quick: 1, slow: 61, never: 91 });
    run.state.duringWait = () => {
      run.database.execution.cancelRequested = true;
    };
    await run.readBack();
    assert.deepEqual(
      run.sleeps,
      [40_000, 20_000, 30_000],
      'no wait ends early',
    );
    await run.finalize();
    assert.deepEqual(await outcomesOf(run), {
      quick: 'succeeded',
      slow: 'succeeded',
      never: 'unknown',
    });
    assert.deepEqual(run.directory.passes(), {
      40: ['never', 'quick', 'slow'],
      60: ['never', 'slow'],
      90: ['never', 'slow'],
    });
    assert.equal(run.directory.patches().length, 3);
  }
});

/*
 * A lost batch or a stopped job never hides an outcome that Google can prove. The errors branch of
 * the job flow polls before its `finalize`. Each batch holds one user unless the test names another
 * size.
 */

/** Refuse each call of a job function that `refuses(name, values)` names. */
function refuseCalls({ database }, refuses) {
  const { query } = database;
  database.query = async (text, values = []) => {
    if (refuses(/cc\.([a-z_]+)\(/.exec(text)?.[1], values))
      throw new Error('The database is not available.');
    return await query(text, values);
  };
}
/** True for a call of `name` for one batch of one step. */
const callOf = (name, step, batch) => (called, values) =>
  called === name && values[2] === step && values[3] === batch;
/** Refuse the result files, or each record behind the send, of one send batch. */
const refuseRecords = (run, batch, refuses) =>
  run.refuseWrites(
    (path, value) =>
      path.includes(`/updateApiData/batchResults${batch}.`) && refuses(value),
  );
/** The places where a batch fails in each of its three attempts. */
const losses = {
  'before its send': (run, batch) => {
    const claims = callOf('claim_job_execution_batch', 'updateApiData', batch);
    refuseCalls(run, (name, values) => claims(name, values) && values[4] < 3);
  },
  'after its send without an answer': (run, batch) =>
    refuseRecords(run, batch, ({ sent }) => sent === undefined),
  'after its answer': (run, batch) =>
    refuseRecords(run, batch, ({ success }) => success !== undefined),
  'at the row of its final file': (run, batch) =>
    refuseCalls(
      run,
      callOf('finish_job_execution_batch', 'updateApiData', batch),
    ),
};
/** The seconds after the send at which a read shows each change. */
const lostShowsAt = { u0: 1, u1: 47, u2: 61, u3: 1 };

/**
 * Send four batches as Kestra does. Two of them run together, and Kestra starts no later batch after
 * a lost one. The errors branch starts 15 seconds after the last send.
 */
async function lostWrite(family, lost, lose) {
  const userIds = Object.keys(lostShowsAt);
  const run = await startAccountRun(location, {
    family,
    action: 'suspend',
    userIds,
    directory: accountDirectory({ fakeGoogle, testClock }, userIds, {
      shows: (userId, second) =>
        second < lostShowsAt[userId] ? 'old' : undefined,
    }),
    job: { jobId: randomUUID(), customerId: 'C0123456', batchSize: 1 },
  });
  for (const batch of lost) lose(run, batch);
  for (let batch = 0; batch < 4 && batch <= lost[0] + 1; batch += 1)
    if (lost.includes(batch))
      for (const attempt of [0, 1, 2])
        await assert.rejects(
          run.step('updateApiData', { batch, attempt }),
          roundLost,
        );
    else await run.step('updateApiData', { batch });
  run.directory.clock.time += 15_000;
  return run;
}
const writeUsers = (run) => run.directory.patches().map((part) => part.key);
/** What one ended run shows: its summary, its outcomes, its requests, and its reads. */
const endOf = async (run) => ({
  summary: await run.endFailed(),
  outcomes: await outcomesOf(run),
  writes: writeUsers(run),
  passes: run.directory.passes(),
});

test('user-write-outcomes: the sent users of a lost batch get their reads', async () => {
  for (const family of writeFamilies)
    for (const [place, lose] of Object.entries(losses))
      for (const lost of [[0], [1], [2], [3], [0, 1], [1, 2], [2, 3]]) {
        const name = `${family}: batch ${lost} ${place}`;
        const run = await lostWrite(family, lost, lose);
        const written = cacheWrites(run);
        const unsent = (batch) =>
          batch > lost[0] + 1 ||
          (place === 'before its send' && lost.includes(batch));
        const left = [0, 1, 2, 3].filter((batch) => !unsent(batch));
        const { summary, outcomes, writes, passes } = await endOf(run);
        assert.deepEqual(
          outcomes,
          Object.fromEntries(
            [0, 1, 2, 3].map((batch) => [
              `u${batch}`,
              unsent(batch) ? 'interrupted' : 'succeeded',
            ]),
          ),
          name,
        );
        assert.deepEqual(
          summary,
          {
            status: 'failed',
            successCount: left.length,
            failureCount: 4 - left.length,
            faults: 0,
          },
          name,
        );
        const users = left.map((batch) => `u${batch}`);
        assert.deepEqual(writes.toSorted(), users, `${name}: one write each`);
        assert.deepEqual(written.toSorted(), users, `${name}: the cache`);
        // A batch without an answer time counts from the round that takes its records.
        const late = place === 'after its send without an answer';
        for (const [second, ids] of Object.entries(passes))
          for (const id of ids)
            assert.ok(
              second >= (late && lost.includes(Number(id[1])) ? 55 : 40),
              `${name}: ${id} got a read at second ${second}`,
            );
      }
});

test('user-write-outcomes: a user that never left stays interrupted after the read-back', async () => {
  for (const family of writeFamilies)
    for (const [cancelRequested, waiting] of [
      [false, 'interrupted'],
      [true, 'cancelled'],
    ]) {
      // The batch stops in its second round of three. Its records name each user but `waiting`.
      const run = await stoppedWrite(family);
      const sent = writeUsers(run);
      run.database.execution.cancelRequested = cancelRequested;
      assert.deepEqual(await run.endFailed(), {
        status: 'failed',
        successCount: 5,
        failureCount: 4,
        faults: 0,
      });
      assert.deepEqual(
        await outcomesOf(run),
        {
          ...Object.fromEntries(
            Object.entries(stoppedOutcomes).map(([userId, outcome]) => [
              userId,
              outcome === 'unknown' ? 'succeeded' : outcome,
            ]),
          ),
          waiting,
        },
        family,
      );
      assert.deepEqual(run.sleeps, [40_000], 'a cancel ends no wait early');
      assert.deepEqual(writeUsers(run), sent, 'no second request');
      assert.equal(readUsers(run).includes('waiting'), false);
    }
});

test('user-write-outcomes: a user that never left adds no path to its job', async () => {
  /** The paths that each finish call of one step and batch adds, from one call on. */
  const addedPaths = (run, from = 0) => {
    const added = {};
    for (const values of finishValuesOf(run).slice(from))
      added[values[2]] = { ...added[values[2]], [values[3]]: values[9] };
    return added;
  };
  for (const family of writeFamilies) {
    // The batch of `u1` is lost before its request, and the batch of `u3` never starts.
    const run = await lostWrite(family, [1], losses['before its send']);
    assert.deepEqual(writeUsers(run), ['u0', 'u2'], family);
    // Three users move now. Only the request of `u0` left before its move.
    for (const userId of ['u0', 'u1', 'u3'])
      run.state.paths.set(userId, `/Schools/New/${userId}`);
    const sends = finishValuesOf(run).length;
    await run.endFailed();
    const paths = { 0: ['/Schools/New/u0'], 1: [], 2: ['/Schools/u2'], 3: [] };
    assert.deepEqual(
      addedPaths(run, sends),
      { verifyApiData: paths, updateEntityCache: paths },
      family,
    );

    // One batch stops in its second round of three. `waiting` never left, and `outside` is skipped.
    const mixed = await stoppedWrite(family);
    await mixed.endFailed();
    const left = stoppedUsers
      .filter((userId) => writeUsers(mixed).includes(userId))
      .map((userId) => `/Schools/${userId}`);
    assert.equal(left.length, stoppedUsers.length - 2);
    assert.deepEqual(
      addedPaths(mixed),
      { verifyApiData: { 0: left }, updateEntityCache: { 0: left } },
      family,
    );
  }
});

test('user-write-outcomes: a batch call that still runs sends nothing after the first poll of the errors branch', async () => {
  for (const family of writeFamilies) {
    const run = await userWrite(family, ['first', 'second'], { roundSize: 1 });
    const arrived = Promise.withResolvers();
    const released = Promise.withResolvers();
    // The errors branch waits for no sibling batch. This call stops before its second round.
    const { query } = run.database;
    let screens = 0;
    run.database.query = async (text, values) => {
      if (text.includes('screen_job_batch_scope') && (screens += 1) === 2) {
        arrived.resolve();
        await released.promise;
      }
      return await query(text, values);
    };
    const call = run.step('updateApiData').catch(({ message }) => message);
    await arrived.promise;
    const first = await run.round(0, { failed: true });
    released.resolve();
    assert.equal(await call, 'step-busy');
    assert.deepEqual(writeUsers(run), ['first']);
    assert.deepEqual(first, { done: false, waitSeconds: 40 });
    await run.endFailed();
    assert.deepEqual(await outcomesOf(run), {
      first: 'succeeded',
      second: 'interrupted',
    });
  }
});

test('user-write-outcomes: a stopped poll of the errors branch goes on from its round files', async () => {
  const stops = {
    // Kestra calls a round again whose answer it lost.
    'in a wait': (run) => {
      const { round } = run;
      run.round = async (number, options) => {
        await round(number, options);
        return await round(number, options);
      };
    },
    'in a read': (run) => {
      const { round, directory } = run;
      const worker = new AbortController();
      for (const name of ['accountReads', 'valueReads']) {
        const read = directory.writer[name].bind(directory.writer);
        directory.writer[name] = async (...values) => {
          worker.abort();
          return await read(...values);
        };
      }
      run.round = async (number, options) =>
        await round(number, {
          ...options,
          signal: worker.signal.aborted ? undefined : worker.signal,
        });
    },
    // The round file lands before the row takes its counts.
    'after a round file': (run) => {
      let faults = 1;
      const rows = callOf(
        'record_job_execution_poll_round',
        'verifyApiData',
        2,
      );
      refuseCalls(
        run,
        (name, values) => rows(name, values) && (faults -= 1) >= 0,
      );
    },
  };
  for (const family of writeFamilies)
    for (const [place, lose] of Object.entries(losses)) {
      const plain = await endOf(await lostWrite(family, [2], lose));
      for (const [name, stop] of Object.entries(stops)) {
        const run = await lostWrite(family, [2], lose);
        stop(run);
        const { summary, ...end } = await endOf(run);
        const { summary: expected, ...rest } = plain;
        assert.deepEqual(end, rest, `${family}: ${place}, ${name}`);
        assert.deepEqual({ ...summary, faults: 0 }, expected);
        assert.ok(summary.faults <= 1, name);
      }
    }
});

test('user-write-outcomes: a batch that fails in each round hides no match of another batch', async () => {
  /** The fault of the second batch in each round, and what results.json holds for its user. */
  const faults = {
    'a damaged send file': [
      (run) =>
        replaceFile(
          batchResultsPath(run.jobId, run.executionId, 'updateApiData', 1),
          '{',
        ),
      'unknown',
    ],
    'a refused claim': [
      (run) =>
        refuseCalls(
          run,
          callOf('claim_job_execution_batch', 'verifyApiData', 1),
        ),
      'unknown',
    ],
    // The round file lands before the refused row, and it holds the match.
    'a refused row': [
      (run) =>
        refuseCalls(
          run,
          callOf('record_job_execution_poll_round', 'verifyApiData', 1),
        ),
      'succeeded',
    ],
    'a cache fault': [() => undefined, 'succeeded'],
  };
  for (const family of writeFamilies)
    for (const [name, [damage, bad]] of Object.entries(faults)) {
      const run = await sentWrite(family, {
        quick: 1,
        bad: 1,
        slow: 61,
        never: 91,
      });
      const written = cacheWrites(run, (ids) => ids.includes('bad'));
      await damage(run);
      const { summary, outcomes, writes } = await endOf(run);
      assert.deepEqual(
        outcomes,
        { quick: 'succeeded', bad, slow: 'succeeded', never: 'unknown' },
        `${family}: ${name}`,
      );
      // The other batches go on to second 90. Then three calls fail, and the loop ends.
      assert.deepEqual(run.sleeps, [40_000, 20_000, 30_000], name);
      assert.equal(summary.faults, 3, name);
      assert.equal(summary.status, 'needs-review', name);
      assert.deepEqual(written, ['quick', 'slow'], name);
      assert.deepEqual(writes, ['quick', 'bad', 'slow', 'never'], name);
    }
});

test('user-write-outcomes: a failed batch never answers done', async () => {
  for (const family of writeFamilies) {
    const run = await sentWrite(family, { quick: 1, bad: 1 });
    let refused = true;
    const claims = callOf('claim_job_execution_batch', 'verifyApiData', 1);
    refuseCalls(run, (name, values) => refused && claims(name, values));
    const poll = (round, attempt) =>
      run.round(round, { attempt, failed: true });
    assert.deepEqual(await poll(0, 0), { done: false, waitSeconds: 40 });
    run.directory.clock.time += 40_000;
    // `quick` ends here, so no other batch waits.
    for (const attempt of [0, 1])
      await assert.rejects(poll(1, attempt), roundLost);
    refused = false;
    assert.deepEqual(await poll(1, 2), { done: true, waitSeconds: 0 });
    assert.deepEqual(readUsers(run), ['quick', 'bad']);

    // The poll step ended, and the cache write of each batch failed. The first one fails again.
    const ended = await sentWrite(family, { quick: 1, bad: 1 });
    const faults = { quick: 3, bad: 1 };
    const written = cacheWrites(ended, ([id]) => (faults[id] -= 1) >= 0);
    await ended.round(0, { failed: true });
    ended.directory.clock.time += 40_000;
    await assert.rejects(ended.round(1, { failed: true }), roundLost);
    ended.database.execution.steps.find(
      ({ name }) => name === 'verifyApiData',
    ).status = 'succeeded';
    for (const attempt of [1, 2]) {
      await assert.rejects(
        ended.round(1, { attempt, failed: true }),
        roundLost,
      );
      assert.deepEqual(written, ['bad'], 'the other batch gets its write');
    }
    assert.deepEqual(await ended.round(2, { failed: true }), {
      done: true,
      waitSeconds: 0,
    });
    assert.deepEqual(written, ['bad', 'quick']);
  }
});

test('user-write-outcomes: a stop of the worker ends a poll of the errors branch at once', async () => {
  for (const family of writeFamilies) {
    const run = await sentWrite(family, { u1: 1, u2: 1 });
    await run.round(0, { failed: true });
    run.directory.clock.time += 40_000;
    const worker = new AbortController();
    const { writer } = run.directory;
    for (const name of ['accountReads', 'valueReads'])
      writer[name] = async () => {
        worker.abort();
        return { values: new Map() };
      };
    const claims = () =>
      run.database.valuesOf('claim_job_execution_batch').length;
    const before = claims();
    await assert.rejects(
      run.round(1, { failed: true, signal: worker.signal }),
      roundLost,
    );
    assert.equal(claims() - before, 1, 'the second batch gets no call');
  }
});

test('user-write-outcomes: the errors branch takes over the poll of a killed worker', async () => {
  for (const family of writeFamilies)
    for (const [last, waitSeconds] of [
      [0, 40],
      [1, 20],
      [3, 30],
      [16, 30],
    ])
      for (const attempts of [[0], [0, 1, 2]]) {
        const name = `${family}: round ${last}, attempts ${attempts}`;
        const run = await sentWrite(
          family,
          { quick: 1, slow: 90 },
          { batchSize: 2 },
        );
        for (let round = 0; round < last; round += 1) {
          await run.round(round);
          run.directory.clock.time += [40_000, 20_000][round] ?? 0;
        }
        // A killed worker leaves no round file, and nobody gives its claim back.
        let killed = true;
        refuseCalls(
          run,
          (called) => killed && called === 'release_job_execution_batch',
        );
        run.refuseWrites((path) => killed && path === pollPath(run, last + 1));
        for (const attempt of attempts)
          await assert.rejects(run.round(last, { attempt }), roundLost);
        killed = false;
        const reads = () =>
          readUsers(run).filter((userId) => userId === 'quick').length;
        const before = reads();
        for (let round = 0; round < last; round += 1)
          assert.deepEqual(
            await run.round(round, { failed: true }),
            { done: false, waitSeconds: 1 },
            `${name}: an older round writes nothing`,
          );
        assert.deepEqual(
          await run.round(last, { failed: true }),
          { done: false, waitSeconds },
          name,
        );
        await run.endFailed();
        assert.deepEqual(
          await outcomesOf(run),
          { quick: 'succeeded', slow: 'succeeded' },
          name,
        );
        // Rounds 0 and 1 stop before a round file holds the match.
        assert.equal(reads() - before, last > 1 ? 0 : 1, name);
        assert.deepEqual(writeUsers(run), ['quick', 'slow'], name);
      }
});

/** A reader that accepts each command and polls each one as executed. `act` runs before a poll. */
function commandReader(act) {
  const answer = async (pages, { onResponse }) => {
    for (const [id, page] of pages)
      await onResponse({
        id,
        outcome: { kind: 'success', page, pageIndex: 0, hasNextPage: false },
      });
    return {
      succeeded: new Map(pages.map(([id, page]) => [id, [page]])),
      failed: new Map(),
    };
  };
  const stamp = pollStamp.toISOString();
  const observed = { state: 'EXECUTED_BY_CLIENT', result: 'SUCCESS' };
  const times = { issuedAt: stamp, expiresAt: null, executedAt: stamp };
  return {
    issueDeviceCommands: (_credential, _customer, commands, _signal, options) =>
      answer(
        commands.map(({ deviceId }) => [deviceId, { commandId: deviceId }]),
        options,
      ),
    deviceCommands: (_credential, _customer, polls, _signal, options) => {
      const ids = polls.map(({ deviceId }) => deviceId);
      act(ids);
      return answer(
        ids.map((id) => [
          id,
          { commandId: id, ...observed, ...times, errorMessage: null },
        ]),
        options,
      );
    },
  };
}
const commandItems = [{ 'dev-1': {} }, { 'dev-2': {} }, { 'dev-3': {} }];

test('user-write-outcomes: a device command job polls nothing on the errors branch', async () => {
  const polled = [];
  const run = await commandFrameScenario(
    commandReader((ids) => polled.push(...ids)),
    { items: commandItems, batchSize: 1 },
  );
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  for (const batch of [0, 1])
    await batchCall(run, executionId, 'issueCommands', batch, 0);
  run.clock.now = new Date('2026-12-12T10:00:16.000Z');
  const folder = join(location, 'jobs', run.jobId);
  const filesOf = async () =>
    (await readdir(folder, { recursive: true })).toSorted();
  const files = await filesOf();
  const calls = run.database.calls.length;
  // The third batch has no issue file, so a poll would fail or take its records.
  assert.deepEqual(
    await run.frame.run(
      {
        ...{ step: 'pollCommands', ...run.base, executionId },
        ...{ round: 0, attempt: 0, failed: true },
      },
      signal(),
    ),
    { done: true, waitSeconds: 0 },
  );
  assert.deepEqual(polled, []);
  assert.deepEqual(await filesOf(), files);
  assert.deepEqual(
    run.database.calls.slice(calls).map(({ name }) => name),
    ['jobs', 'read_job_execution'],
    'two reads and no write',
  );
  // `finalize` still settles the commands as before.
  assert.equal((await finalizeRun(run, executionId, true)).status, 'failed');
  assert.deepEqual(
    (await resultsOf(run, executionId)).failure.map((entry) =>
      Object.entries(entry).map(([id, { error }]) => [id, error]),
    ),
    commandItems.map((item) => [[Object.keys(item)[0], 'interrupted']]),
  );
});

test('user-write-outcomes: a long poll of a device command job reaches each batch', async () => {
  const polled = [];
  // Each poll takes six minutes, so the three polls take longer than the limit of a user write.
  const reader = commandReader((ids) => {
    polled.push(...ids);
    run.clock.now = new Date(run.clock.now.getTime() + 360_000);
  });
  const run = await commandFrameScenario(reader, {
    items: commandItems,
    batchSize: 1,
  });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  for (const batch of [0, 1, 2])
    await batchCall(run, executionId, 'issueCommands', batch, 0);
  run.clock.now = new Date('2026-12-12T10:00:16.000Z');
  assert.deepEqual(await pollRun(run, executionId, 0, 0), {
    done: true,
    waitSeconds: 0,
  });
  assert.deepEqual(polled, ['dev-1', 'dev-2', 'dev-3']);
});

test('S4-W3: a device update without its final file keeps `interrupted`, and the job ends Failed', async () => {
  const run = await deviceScenario({ type: 'deviceUpdate' });
  const { executionId } = await beginRun(run);
  await splitRun(run, executionId);
  const slot = (number) =>
    batchResultsRoundPath(run.jobId, executionId, 'updateApiData', 0, number);
  await run.store.writeJson(
    slot(1),
    {
      success: [{ 'dev-1': { notes: 'New note' } }],
      failure: [{ 'dev-2': { error: 'unknown' } }],
    },
    1e6,
  );
  await run.store.writeJson(slot(2), { round: 0, sent: ['dev-1'] }, 1e6);
  assert.deepEqual(await finalizeRun(run, executionId, true), {
    status: 'failed',
    successCount: 0,
    failureCount: 2,
  });
  assert.deepEqual((await resultsOf(run, executionId)).failure, [
    { 'dev-1': { error: 'interrupted' } },
    { 'dev-2': { error: 'interrupted' } },
  ]);
});
