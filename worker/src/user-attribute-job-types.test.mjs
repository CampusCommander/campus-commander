import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import {
  batchResultsPath,
  batchResultsRoundPath,
  createJobFileStore,
  jobConfigPath,
  resultsPath,
} from '@campus/job-files';
import {
  GoogleBatchService,
  GoogleUserWriter,
  ValueSendRefused,
} from '@campus/google-connection';
import {
  fakeGoogle,
  testClock,
} from '../../libs/google-connection/src/lib/batch-fake.mjs';
import { JobStepFrame } from './job-steps.ts';
import {
  USER_ATTRIBUTE_UPDATE_TYPE,
  userAttributeJobTypes,
} from './user-attribute-job-types.ts';
import { readBackTests } from './user-write-read-back.fixture.mjs';

readBackTests('value', { fakeGoogle, testClock });

/**
 * The value job family (slice 8b). One type, `userAttributeUpdate`, runs `updateApiData`,
 * `verifyApiData`, and `updateEntityCache` in that order (Rulings 2 to 5).
 *
 * G1  only `updateEntityCache` calls `cc.apply_user_attribute_job_values`
 * G11 the verify read-back reads at seconds 40, 60, and 90 and stops after three passes
 * G17 a Google 404 records `not-found` and removes no user; the cache applies successes only
 */

const jobId = '11111111-1111-4111-8111-111111111111';
const executionId = '22222222-2222-4222-8222-222222222222';
const customerId = 'C0123456';
const correlationId = '33333333-3333-4333-8333-333333333333';
const stamp = new Date('2026-12-15T10:00:00.000Z');
/** The automatic pass bound of the read-back (Ruling 4). */
const READ_BACK_PASSES = 3;

const readyConnection = {
  outcome: 'ready',
  generation: 7,
  credentialId: '55555555-5555-4555-8555-555555555555',
  envelope: { ciphertext: 'envelope' },
  delegatedSubject: 'admin@example.com',
};

const fields = [
  {
    schemaName: 'StudentInfo',
    fieldName: 'Homeroom',
    fieldType: 'STRING',
    multiValued: false,
  },
];

const optionsOf = (over = {}) => ({
  source: 'selection',
  changes: [
    {
      schemaName: 'StudentInfo',
      fieldName: 'Homeroom',
      mode: 'set',
      values: ['B12'],
    },
  ],
  etags: [{ schemaName: 'StudentInfo', etag: 'etag-1' }],
  fields,
  roundSize: 250,
  rowCount: 1,
  ...over,
});

const item = (userId = 'u1', requested = 'B12', before = 'B11') => ({
  [userId]: {
    primaryEmail: `${userId}@example.org`,
    rows: [
      {
        schemaName: 'StudentInfo',
        fieldName: 'Homeroom',
        before,
        requested,
      },
    ],
  },
});

const contextOf = (over = {}) => ({
  jobId,
  executionId,
  customerId,
  correlationId,
  step: 'updateApiData',
  batch: 0,
  attempt: 0,
  options: optionsOf(),
  signal: new AbortController().signal,
  log(value) {
    void value;
  },
  ...over,
});

function credentialOf() {
  const opens = [];
  return {
    opens,
    open(envelope, options) {
      opens.push({ envelope, options });
      return { subject: 'admin@example.com', accessToken: 'token' };
    },
  };
}

const observation = (write) => ({
  userId: write.userId,
  primaryEmail: `${write.userId}@example.org`,
  customSchemas: write.customSchemas,
});

function writerOf(answers = {}) {
  const calls = [];
  let index = 0;
  return {
    calls,
    async writeValues(credential, writes, signal, _options, gate) {
      calls.push({ credential, writes, signal });
      if (gate && (await gate()) === false) throw new ValueSendRefused();
      const answer = answers.writeValues;
      if (typeof answer === 'function') return answer(writes, index++);
      if (answer !== undefined) return answer;
      return {
        succeeded: new Map(
          writes.map((write) => [write.userId, [observation(write)]]),
        ),
        failed: new Map(),
      };
    },
  };
}

function failedWrite(writes, target, failure) {
  return {
    succeeded: new Map(
      writes
        .filter((write) => write.userId !== target)
        .map((write) => [write.userId, [observation(write)]]),
    ),
    failed: new Map([[target, failure]]),
  };
}

function failureBatch(target, failure) {
  return (writes) => failedWrite(writes, target, failure);
}

function readerOf(answers = {}) {
  const calls = [];
  let index = 0;
  return {
    calls,
    async valueReads(credential, userIds, mask, signal) {
      calls.push({ credential, userIds, mask, signal });
      const answer = answers.valueReads;
      if (typeof answer === 'function') return answer(userIds, mask, index++);
      if (answer !== undefined) return answer;
      return {
        values: new Map(
          userIds.map((userId) => [
            userId,
            { StudentInfo: { Homeroom: 'B12' } },
          ]),
        ),
        missing: [],
        failed: new Map(),
      };
    },
  };
}

function cacheOf() {
  const calls = [];
  return {
    calls,
    async increment(key) {
      calls.push({ name: 'increment', key });
    },
    async publish(channel, message) {
      calls.push({ name: 'publish', channel, message });
    },
  };
}

let jobRoot;
before(async () => {
  jobRoot = await mkdtemp(join(tmpdir(), 'cc-user-value-job-types-'));
});
after(async () => {
  if (jobRoot) await rm(jobRoot, { recursive: true, force: true });
});

function frameDatabase(options) {
  const calls = [];
  const screenCalls = [];
  const scenarioJobId = options.jobId;
  const row = {
    jobId: scenarioJobId,
    customerId,
    displayId: 'UAT-0001',
    type: 'userAttributeUpdate',
    batchSize: 500,
    createdAt: stamp.toISOString(),
  };
  const executions = new Map();
  const connection = { ready: true };
  const applyCalls = [];
  let numbers = 0;
  let writes = 0;

  const refuse = () => {
    const error = new Error('refused');
    error.code = '22023';
    return error;
  };
  const executionOf = (customer, executionId) => {
    const execution = executions.get(executionId);
    if (!execution || customer !== customerId) throw refuse();
    return execution;
  };
  const stepOf = (execution, name) =>
    execution.steps.find((entry) => entry.name === name);
  const batchOf = (execution, step, batch) =>
    execution.batches.get(`${step}:${batch}`);

  const run = (name, values) => {
    switch (name) {
      case 'begin_job_execution': {
        numbers += 1;
        const executionId = randomUUID();
        const steps = values[4];
        const execution = {
          executionId,
          jobId: scenarioJobId,
          customerId,
          number: numbers,
          status: 'queued',
          startedAt: null,
          cancelRequested: false,
          failure: null,
          successCount: 0,
          failureCount: 0,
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
        writes += 1;
        return {
          executionId,
          number: execution.number,
          publication: { revision: writes },
        };
      }
      case 'read_job_execution': {
        const execution = executionOf(values[0], values[1]);
        return {
          executionId: execution.executionId,
          jobId: execution.jobId,
          status: execution.status,
          startedAt: execution.startedAt,
          cancelRequested: execution.cancelRequested,
          steps: execution.steps.map((entry) => ({ ...entry })),
        };
      }
      case 'start_job_execution_step': {
        const execution = executionOf(values[0], values[1]);
        const step = stepOf(execution, values[2]);
        const counts = values[3];
        if (!step) throw refuse();
        if (step.status === 'running') {
          const stored = [...execution.batches.values()]
            .filter((entry) => entry.step === values[2])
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
          execution.startedAt ??= stamp.toISOString();
        }
        step.status = 'running';
        step.batchCount = counts.length;
        step.batchesDone = 0;
        counts.forEach((itemCount, batch) =>
          execution.batches.set(`${values[2]}:${batch}`, {
            step: values[2],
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
        const execution = executionOf(values[0], values[1]);
        const step = stepOf(execution, values[2]);
        if (!step || step.status !== 'running') throw refuse();
        const entry = batchOf(execution, values[2], values[3]);
        if (!entry) throw refuse();
        const cancelRequested = execution.cancelRequested;
        if (['succeeded', 'failed', 'cancelled'].includes(entry.status))
          return {
            outcome: 'done',
            successCount: entry.successCount,
            failureCount: entry.failureCount,
            cancelRequested,
          };
        if (entry.status === 'running') {
          if (entry.attempt === values[4])
            return { outcome: 'running', cancelRequested };
          if (entry.attempt === null || values[4] < entry.attempt)
            return { outcome: 'stale', cancelRequested };
          entry.attempt = values[4];
        } else {
          entry.status = 'running';
          entry.attempt = values[4];
        }
        writes += 1;
        return {
          outcome: 'running',
          cancelRequested,
          publication: { revision: writes },
        };
      }
      case 'begin_job_execution_send': {
        const execution = executionOf(values[0], values[1]);
        const step = stepOf(execution, values[2]);
        if (!step || step.status !== 'running') throw refuse();
        const entry = batchOf(execution, values[2], values[3]);
        if (!entry) throw refuse();
        const cancelRequested = execution.cancelRequested;
        if (['succeeded', 'failed', 'cancelled'].includes(entry.status))
          return {
            outcome: 'done',
            successCount: entry.successCount,
            failureCount: entry.failureCount,
            cancelRequested,
          };
        if (entry.status !== 'running' || entry.attempt !== values[4])
          return { outcome: 'stale', cancelRequested };
        if (cancelRequested)
          return { outcome: 'cancelled', cancelRequested: true };
        entry.sendStartedAt ??= stamp.toISOString();
        entry.sendCount = (entry.sendCount ?? 0) + 1;
        return {
          outcome: 'started',
          cancelRequested: false,
          sendCount: entry.sendCount,
        };
      }
      case 'release_job_execution_batch': {
        const execution = executionOf(values[0], values[1]);
        const entry = batchOf(execution, values[2], values[3]);
        if (!entry) throw refuse();
        if (entry.status === 'running' && entry.attempt === values[4]) {
          entry.releasedAttempt = values[4];
          writes += 1;
          return { outcome: 'released' };
        }
        return { outcome: 'stale' };
      }
      case 'recover_job_execution_batch': {
        const execution = executionOf(values[0], values[1]);
        const entry = batchOf(execution, values[2], values[3]);
        if (!entry) throw refuse();
        if (
          entry.status === 'running' &&
          entry.attempt === values[4] &&
          entry.releasedAttempt === values[4]
        ) {
          entry.releasedAttempt = null;
          writes += 1;
          return { outcome: 'recovered' };
        }
        if (entry.status === 'running' && entry.attempt === values[4])
          return { outcome: 'busy' };
        return { outcome: 'stale' };
      }
      case 'finish_job_execution_batch': {
        const execution = executionOf(values[0], values[1]);
        const entry = batchOf(execution, values[2], values[3]);
        if (!entry) throw refuse();
        const cancelRequested = execution.cancelRequested;
        if (['succeeded', 'failed', 'cancelled'].includes(entry.status))
          return {
            outcome: 'done',
            successCount: entry.successCount,
            failureCount: entry.failureCount,
            cancelRequested,
          };
        if (entry.status !== 'running' || entry.attempt !== values[4])
          return { outcome: 'stale', cancelRequested };
        if (
          values[6] + values[7] > entry.itemCount ||
          (values[5] === 'succeeded' &&
            values[6] + values[7] !== entry.itemCount)
        )
          throw refuse();
        entry.status = values[5];
        entry.successCount = values[6];
        entry.failureCount = values[7];
        stepOf(execution, values[2]).batchesDone += 1;
        writes += 1;
        return {
          outcome: values[5],
          successCount: values[6],
          failureCount: values[7],
          cancelRequested,
          publication: { revision: writes },
        };
      }
      case 'finish_job_execution_step': {
        const execution = executionOf(values[0], values[1]);
        const step = stepOf(execution, values[2]);
        if (!step) throw refuse();
        const legal =
          (step.status === 'running' &&
            ['succeeded', 'failed', 'cancelled'].includes(values[3])) ||
          (step.status === 'pending' &&
            ['skipped', 'cancelled'].includes(values[3]));
        if (!legal) throw refuse();
        if (
          values[3] === 'succeeded' &&
          step.batchCount !== null &&
          step.batchesDone !== step.batchCount
        )
          throw refuse();
        step.status = values[3];
        writes += 1;
        return { outcome: values[3], publication: { revision: writes } };
      }
      case 'finalize_job_execution': {
        const execution = executionOf(values[0], values[1]);
        const status = values[2];
        const successCount = values[3];
        const failureCount = values[4];
        const code = values[5];
        if (
          [
            'completed',
            'completed-with-errors',
            'failed',
            'needs-review',
            'cancelled',
          ].includes(execution.status)
        ) {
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
          execution.steps.some(
            (entry) =>
              !['succeeded', 'failed', 'cancelled', 'skipped'].includes(
                entry.status,
              ),
          )
        )
          throw refuse();
        if (status === 'completed' && (failureCount !== 0 || code !== null))
          throw refuse();
        if (
          status === 'completed-with-errors' &&
          (successCount === 0 || failureCount === 0)
        )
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
      case 'record_entity_jobs': {
        const [customerId, id, rows] = values;
        executionOf(customerId, id);
        const parsed = JSON.parse(rows);
        if (!Array.isArray(parsed) || parsed.length > 1000) throw refuse();
        return parsed.length;
      }
      default:
        throw new Error(`unexpected function ${name}`);
    }
  };

  const database = {
    calls,
    screenCalls,
    applyCalls,
    connection,
    async query(text, values = []) {
      if (text.includes('SET LOCAL idle_in_transaction_session_timeout'))
        return { rows: [] };
      if (text.includes('FROM cc.jobs')) {
        if (values[0] !== row.jobId || values[1] !== customerId)
          return { rows: [] };
        return { rows: [{ ...row }] };
      }
      if (text.includes('FROM cc.screen_job_batch_scope')) {
        const items = JSON.parse(values[2]);
        screenCalls.push({ values, items });
        return {
          rows: items.map((item) => ({
            itemId: item.id,
            currentPath: item.entity === null ? null : '/',
            outside: false,
          })),
        };
      }
      const name = /cc\.([a-z_]+)\(/.exec(text)?.[1];
      if (!name) throw new Error(`unexpected query ${text}`);
      calls.push({ name, values });
      if (name === 'read_job_step_connection')
        return {
          rows: [
            {
              result: connection.ready
                ? readyConnection
                : // The other account holds a credential, so only the outcome refuses it.
                  {
                    ...readyConnection,
                    outcome: 'connection-changed',
                    generation: 8,
                  },
            },
          ],
        };
      if (name === 'apply_user_attribute_job_values') {
        const payload = JSON.parse(values[3]);
        applyCalls.push({
          customerId: values[0],
          executionId: values[1],
          batch: values[2],
          payload,
        });
        const changed =
          options.applyChanged === undefined
            ? payload.map((entry) => entry.userId)
            : options.applyChanged;
        return {
          rows: [{ result: { applied: payload.length, changed } }],
        };
      }
      return { rows: [{ result: run(name, values) }] };
    },
    async transaction(work) {
      return await work(database);
    },
    count(name) {
      return calls.filter((call) => call.name === name).length;
    },
    execution(executionId) {
      return executions.get(executionId);
    },
    cancel(executionId) {
      const execution = executions.get(executionId);
      if (!execution) throw new Error(`unknown execution ${executionId}`);
      execution.cancelRequested = true;
    },
  };
  return database;
}

/** One job, its jobConfig file, and the production frame over the fakes and a job root. */
async function frameScenario(over = {}) {
  const scenarioJobId = over.jobId ?? randomUUID();
  const options = over.options ?? optionsOf();
  const database = frameDatabase({
    jobId: scenarioJobId,
    applyChanged: over.applyChanged,
  });
  const clock = { now: new Date(over.now ?? stamp) };
  const sleeps = [];
  const result = {
    jobId: scenarioJobId,
    database,
    clock,
    sleeps,
    items: over.items ?? [item('u1'), item('u2')],
    writer: over.writer ?? writerOf(),
    reader: over.reader ?? readerOf(),
    cache: over.cache ?? cacheOf(),
    credential: over.credential ?? credentialOf(),
  };
  const dependencies = {
    database,
    credential: result.credential,
    writer: result.writer,
    reader: result.reader,
    cache: result.cache,
    now: () => new Date(clock.now),
    sleep:
      over.sleep ??
      (async (milliseconds) => {
        sleeps.push(milliseconds);
        clock.now = new Date(clock.now.getTime() + milliseconds);
        return true;
      }),
    writeTimeoutMilliseconds: 60_000,
    readTimeoutMilliseconds: 25_000,
  };
  const definitions = userAttributeJobTypes(dependencies);
  const jobStore = await createJobFileStore({ location: jobRoot });
  result.store = over.storeWrap ? over.storeWrap(jobStore) : jobStore;
  result.frame = new JobStepFrame({
    database,
    store: result.store,
    types: new Map(definitions.map((entry) => [entry.type, entry])),
    now: () => new Date(clock.now),
  });
  await result.store.writeJson(
    jobConfigPath(scenarioJobId),
    {
      type: USER_ATTRIBUTE_UPDATE_TYPE,
      createdBy: correlationId,
      createdOn: stamp.toISOString(),
      options,
      data: { users: result.items },
      jobId: scenarioJobId,
      customerId,
      batchSize: over.batchSize ?? 500,
      correlationId,
    },
    1_000_000,
  );
  return result;
}

const frameSignal = () => AbortSignal.timeout(5_000);

async function startFrameRun(scenario) {
  const started = await scenario.frame.run(
    {
      step: 'begin',
      customerId,
      jobId: scenario.jobId,
      correlationId,
      kestraExecutionId: `kestra-${randomUUID()}`,
    },
    frameSignal(),
  );
  await scenario.frame.run(
    {
      step: 'split',
      customerId,
      jobId: scenario.jobId,
      correlationId,
      executionId: started.executionId,
    },
    frameSignal(),
  );
  return started.executionId;
}

async function frameStep(
  scenario,
  executionId,
  step,
  batch = 0,
  attempt = 0,
  failed = false,
) {
  return await scenario.frame.run(
    {
      step,
      customerId,
      jobId: scenario.jobId,
      correlationId,
      executionId,
      batch,
      attempt,
      ...(failed ? { failed: true } : {}),
    },
    frameSignal(),
  );
}

async function frameStepWithSignal(
  scenario,
  executionId,
  step,
  signal,
  batch = 0,
  attempt = 0,
) {
  return await scenario.frame.run(
    {
      step,
      customerId,
      jobId: scenario.jobId,
      correlationId,
      executionId,
      batch,
      attempt,
    },
    signal,
  );
}

const frameResultFile = (scenario, executionId, step, batch = 0) =>
  scenario.store.readJson(
    batchResultsPath(scenario.jobId, executionId, step, batch),
    1_000_000,
  );

/** The production user writer over the fake Google transport and a virtual clock. */
function productionUserWriter(google, clock) {
  class FakeTransportBatch extends GoogleBatchService {
    constructor() {
      super({ sleep: clock.sleep, now: clock.now, random: clock.random });
    }
    async execute(call) {
      return await super.execute({ ...call, getClient: google.getClient });
    }
  }
  return new GoogleUserWriter({ batch: new FakeTransportBatch() });
}

/** One Google user resource for the value write answer of user `userId`. */
const userResourceOf = (userId) => ({
  id: userId,
  primaryEmail: `${userId}@example.org`,
  orgUnitPath: '/',
  customSchemas: { StudentInfo: { Homeroom: 'B12' } },
});

const googleFailure = (status, reason) => ({
  error: {
    code: status,
    message: reason,
    errors: [{ domain: 'global', reason, message: reason }],
  },
});

/* TESTS */

test('real frame: a value write completes through updateApiData, verifyApiData, and updateEntityCache', async () => {
  const scenario = await frameScenario();
  const executionId = await startFrameRun(scenario);
  // No answer of Google proves a value, so each user waits for its read-back (Users S4-W4).
  assert.deepEqual(await frameStep(scenario, executionId, 'updateApiData'), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 2,
  });
  // G1: the API data step writes Google only. No cache call happens here.
  assert.equal(scenario.database.applyCalls.length, 0);
  assert.deepEqual(await frameStep(scenario, executionId, 'verifyApiData'), {
    outcome: 'succeeded',
    successCount: 2,
    failureCount: 0,
  });
  // G1: the read-back makes no cache call.
  assert.deepEqual(
    scenario.reader.calls.map((call) => call.userIds),
    [['u1', 'u2']],
  );
  assert.equal(scenario.database.applyCalls.length, 0);
  assert.deepEqual(
    await frameStep(scenario, executionId, 'updateEntityCache'),
    { outcome: 'succeeded', successCount: 2, failureCount: 0 },
  );
  const summary = await frameStep(scenario, executionId, 'finalize');
  assert.equal(summary.status, 'completed');
  assert.equal(summary.successCount, 2);
  assert.equal(summary.failureCount, 0);
  assert.equal(summary.failure ?? null, null);
  assert.equal(scenario.writer.calls.length, 1);
  const write = scenario.writer.calls[0];
  assert.equal(write.writes.length, 2);
  assert.deepEqual(write.writes[0], {
    userId: 'u1',
    customSchemas: { StudentInfo: { Homeroom: 'B12' } },
  });
  assert.equal(scenario.credential.opens.length, 2);
  assert.equal(scenario.database.count('read_job_step_connection'), 2);
  assert.equal(scenario.database.applyCalls.length, 1);
  const applied = scenario.database.applyCalls[0];
  assert.equal(applied.customerId, customerId);
  assert.equal(applied.executionId, executionId);
  assert.equal(applied.batch, 0);
  // The cache takes the time of the read.
  const observedAt = new Date(stamp.getTime() + 40_000).toISOString();
  assert.deepEqual(applied.payload, [
    {
      userId: 'u1',
      observed: { StudentInfo: { Homeroom: 'B12' } },
      observedAt,
      covered: ['StudentInfo'],
    },
    {
      userId: 'u2',
      observed: { StudentInfo: { Homeroom: 'B12' } },
      observedAt,
      covered: ['StudentInfo'],
    },
  ]);
  assert.deepEqual(
    scenario.cache.calls.map((call) => call.name),
    ['increment', 'publish'],
  );
  assert.equal(scenario.cache.calls[0].key, `cc:query-gen:user:${customerId}`);
  assert.equal(
    scenario.cache.calls[1].channel,
    `cc:entity-events:${customerId}`,
  );
  const event = JSON.parse(scenario.cache.calls[1].message);
  assert.deepEqual(event, {
    type: 'entity-batch',
    jobId: scenario.jobId,
    entityType: 'user',
    batch: 0,
    batchCount: 1,
    ids: ['u1', 'u2'],
    removedIds: [],
  });
  const results = await scenario.store.readJson(
    resultsPath(scenario.jobId, executionId),
    1_000_000,
  );
  assert.equal(results.status, 'completed');
  assert.equal(results.success.length, 2);
  assert.deepEqual(results.failure, []);
});

test('cancel before send: a value write cancelled before its envelope sends nothing', async () => {
  const sent = [];
  const state = {};
  const writer = {
    calls: [],
    async writeValues(credential, writes, signal, _options, gate) {
      this.calls.push({ writes });
      // The person cancels after the round claim and the token mint, before the envelope.
      state.scenario.database.cancel(state.executionId);
      if (gate && (await gate()) === false) throw new ValueSendRefused();
      sent.push(writes.map((write) => write.userId));
      return { succeeded: new Map(), failed: new Map() };
    },
  };
  const scenario = await frameScenario({ writer });
  const executionId = await startFrameRun(scenario);
  state.scenario = scenario;
  state.executionId = executionId;
  assert.deepEqual(await frameStep(scenario, executionId, 'updateApiData'), {
    outcome: 'cancelled',
    successCount: 0,
    failureCount: 2,
  });
  assert.deepEqual(sent, [], 'no value envelope reached the Google writer');
  const file = await frameResultFile(scenario, executionId, 'updateApiData');
  assert.deepEqual(file.failure, [
    {
      u1: {
        error: 'cancelled',
        outcome: 'failed',
        observedAt: stamp.toISOString(),
      },
    },
    {
      u2: {
        error: 'cancelled',
        outcome: 'failed',
        observedAt: stamp.toISOString(),
      },
    },
  ]);
  assert.equal(file.success.length, 0);
});

test('R1: a value write cancelled during journal preparation sends no envelope', async () => {
  const google = fakeGoogle((part) => ({
    status: 200,
    body: userResourceOf(part.key),
  }));
  const clock = testClock();
  const writer = productionUserWriter(google, clock);
  const scenario = await frameScenario({ writer });
  const executionId = await startFrameRun(scenario);
  const write = scenario.store.writeJson.bind(scenario.store);
  let cancelledAtJournal = false;
  scenario.store.writeJson = async (path, value, maximum) => {
    if (
      !cancelledAtJournal &&
      value !== null &&
      typeof value === 'object' &&
      Array.isArray(value.sent)
    ) {
      // The cancel request arrives while the worker writes its sent journal record, after the
      // gate's first cancel read and before its operation-start record (review round 1, R1).
      cancelledAtJournal = true;
      scenario.database.cancel(executionId);
    }
    return await write(path, value, maximum);
  };
  assert.deepEqual(await frameStep(scenario, executionId, 'updateApiData'), {
    outcome: 'cancelled',
    successCount: 0,
    failureCount: 2,
  });
  assert.equal(cancelledAtJournal, true, 'the journal write ran');
  assert.equal(google.sent.length, 0, 'no value envelope left the worker');
  const file = await frameResultFile(scenario, executionId, 'updateApiData');
  assert.deepEqual(file.failure, [
    {
      u1: {
        error: 'cancelled',
        outcome: 'failed',
        observedAt: stamp.toISOString(),
      },
    },
    {
      u2: {
        error: 'cancelled',
        outcome: 'failed',
        observedAt: stamp.toISOString(),
      },
    },
  ]);
});

test('R2: a cancel before a retried sibling envelope keeps settled answers', async () => {
  const holder = {};
  const google = fakeGoogle((part) => {
    if (part.key === 'u1') return { status: 200, body: userResourceOf('u1') };
    if (part.key === 'u2')
      return { status: 404, body: googleFailure(404, 'notFound') };
    if (part.key === 'u3') {
      // The first envelope answered u1 and u2 and left u3 retryable. The cancel request lands
      // before the retry envelope leaves the worker.
      holder.scenario.database.cancel(holder.executionId);
      return {
        status: 429,
        headers: { 'retry-after': '1' },
        body: googleFailure(429, 'rateLimitExceeded'),
      };
    }
    throw new Error(`unexpected user ${part.key}`);
  });
  const clock = testClock();
  const writer = productionUserWriter(google, clock);
  const scenario = await frameScenario({
    writer,
    items: [item('u1'), item('u2'), item('u3')],
    options: optionsOf({ rowCount: 3 }),
  });
  holder.scenario = scenario;
  const executionId = await startFrameRun(scenario);
  holder.executionId = executionId;
  assert.deepEqual(await frameStep(scenario, executionId, 'updateApiData'), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 3,
  });
  assert.equal(google.sent.length, 1, 'the retry envelope did not leave');
  const file = await frameResultFile(scenario, executionId, 'updateApiData');
  assert.deepEqual(file.success, []);
  const failures = new Map(
    file.failure.map((entry) => [
      Object.keys(entry)[0],
      entry[Object.keys(entry)[0]],
    ]),
  );
  // The code `invalid-response` names the kept 2xx answer of `u1`.
  assert.equal(failures.get('u1').error, 'unknown');
  assert.equal(failures.get('u1').fallback, 'invalid-response');
  assert.equal(failures.get('u2').error, 'not-found');
  assert.equal(failures.get('u3').error, 'unknown');
  assert.equal(failures.get('u3').fallback, 'request-failed');
  const journal = [];
  for (let round = 2; round <= 4; round += 1) {
    if (
      await scenario.store.exists(
        batchResultsRoundPath(
          scenario.jobId,
          executionId,
          'updateApiData',
          0,
          round,
        ),
      )
    ) {
      journal.push(
        await scenario.store.readJson(
          batchResultsRoundPath(
            scenario.jobId,
            executionId,
            'updateApiData',
            0,
            round,
          ),
          1_000_000,
        ),
      );
    }
  }
  assert.deepEqual(journal[0], { round: 0, sent: ['u1', 'u2', 'u3'] });
  const answers = new Map(
    journal
      .filter((record) => record.answer !== undefined)
      .map((record) => [record.answer.deviceId, record.answer.value]),
  );
  assert.equal(answers.get('u1').fallback, 'invalid-response');
  assert.equal(answers.get('u2').error, 'not-found');
  assert.equal(answers.get('u3'), undefined);
});

test('R2: a later gate read fault keeps journaled answers across the retry', async () => {
  const google = fakeGoogle((part) => {
    if (part.key === 'u1') return { status: 200, body: userResourceOf('u1') };
    if (part.key === 'u2')
      return { status: 404, body: googleFailure(404, 'notFound') };
    return {
      status: 429,
      headers: { 'retry-after': '1' },
      body: googleFailure(429, 'rateLimitExceeded'),
    };
  });
  const clock = testClock();
  const writer = productionUserWriter(google, clock);
  const scenario = await frameScenario({
    writer,
    items: [item('u1'), item('u2'), item('u3')],
    options: optionsOf({ rowCount: 3 }),
  });
  const executionId = await startFrameRun(scenario);
  const originalQuery = scenario.database.query.bind(scenario.database);
  let admissions = 0;
  scenario.database.query = async (text, values) => {
    if (text.includes('cc.begin_job_execution_send')) {
      admissions += 1;
      if (admissions === 2) throw new Error('database-unavailable');
    }
    return await originalQuery(text, values);
  };
  await assert.rejects(
    frameStep(scenario, executionId, 'updateApiData'),
    /job-step-unavailable/,
  );
  assert.equal(admissions, 2, 'the later gate read failed');
  assert.equal(google.sent.length, 1);
  // The answers that settled before the gate read fault are on disk.
  const answers = new Map();
  for (let round = 3; round <= 4; round += 1) {
    const path = batchResultsRoundPath(
      scenario.jobId,
      executionId,
      'updateApiData',
      0,
      round,
    );
    assert.equal(await scenario.store.exists(path), true);
    const record = await scenario.store.readJson(path, 1_000_000);
    answers.set(record.answer.deviceId, [
      record.answer.value.outcome,
      record.answer.value.fallback ?? record.answer.value.error,
    ]);
  }
  assert.deepEqual([...answers.keys()].sort(), ['u1', 'u2']);
  assert.deepEqual(answers.get('u1'), ['unknown', 'invalid-response']);
  assert.deepEqual(answers.get('u2'), ['failed', 'not-found']);
  // The retry reads the journal and sends no envelope.
  assert.deepEqual(await frameStep(scenario, executionId, 'updateApiData'), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 3,
  });
  assert.equal(google.sent.length, 1, 'the retry sent nothing');
  const file = await frameResultFile(scenario, executionId, 'updateApiData');
  assert.deepEqual(file.success, []);
  const failures = new Map(
    file.failure.map((entry) => [
      Object.keys(entry)[0],
      entry[Object.keys(entry)[0]],
    ]),
  );
  // Only `u3` has no journaled answer.
  assert.equal(failures.get('u1').fallback, 'invalid-response');
  assert.equal(failures.get('u2').error, 'not-found');
  assert.equal(failures.get('u3').error, 'unknown');
  assert.equal(failures.get('u3').fallback, 'network-failure');
});

test('real frame: rounds follow options.roundSize and each round reads the connection first', async () => {
  const scenario = await frameScenario({
    options: optionsOf({ roundSize: 1, rowCount: 2 }),
  });
  const executionId = await startFrameRun(scenario);
  assert.deepEqual(await frameStep(scenario, executionId, 'updateApiData'), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 2,
  });
  assert.equal(scenario.writer.calls.length, 2);
  assert.deepEqual(
    scenario.writer.calls.map((call) => call.writes.length),
    [1, 1],
  );
  assert.equal(scenario.database.count('read_job_step_connection'), 2);
  assert.equal(scenario.credential.opens.length, 2);
  assert.equal(scenario.database.applyCalls.length, 0);
});

test('G2: a retried attempt groups the same rounds from options.roundSize', async () => {
  const scenario = await frameScenario({
    options: optionsOf({ roundSize: 1, rowCount: 2 }),
  });
  const executionId = await startFrameRun(scenario);
  const originalQuery = scenario.database.query.bind(scenario.database);
  let connectionReads = 0;
  scenario.database.query = async (text, values) => {
    if (text.includes('cc.read_job_step_connection')) {
      connectionReads += 1;
      if (connectionReads === 2)
        throw new Error('temporary connection read failure');
    }
    return originalQuery(text, values);
  };
  await assert.rejects(
    frameStep(scenario, executionId, 'updateApiData', 0, 0),
    /job-step-unavailable/,
  );
  assert.deepEqual(
    scenario.writer.calls.map((call) =>
      call.writes.map((write) => write.userId),
    ),
    [['u1']],
  );
  assert.equal(connectionReads, 2);
  assert.deepEqual(await frameStep(scenario, executionId, 'updateApiData'), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 2,
  });
  assert.equal(connectionReads, 3);
  assert.deepEqual(
    scenario.writer.calls.map((call) =>
      call.writes.map((write) => write.userId),
    ),
    [['u1'], ['u2']],
  );
});

test('real frame: a changed connection sends nothing to Google and applies no cache', async () => {
  const scenario = await frameScenario();
  scenario.database.connection.ready = false;
  const executionId = await startFrameRun(scenario);
  assert.deepEqual(await frameStep(scenario, executionId, 'updateApiData'), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 2,
  });
  const file = await frameResultFile(scenario, executionId, 'updateApiData');
  assert.equal(file.failure.length, 2);
  assert.equal(file.failure[0].u1.error, 'connection-changed');
  assert.equal(file.failure[0].u1.connection, 'connection-changed');
  assert.equal(scenario.writer.calls.length, 0);
  assert.equal(scenario.credential.opens.length, 0);
  assert.equal(scenario.database.count('read_job_step_connection'), 1);
  await frameStep(scenario, executionId, 'verifyApiData');
  await frameStep(scenario, executionId, 'updateEntityCache');
  assert.equal(scenario.database.applyCalls.length, 0);
  assert.deepEqual(scenario.cache.calls, []);
  const summary = await frameStep(scenario, executionId, 'finalize');
  assert.equal(summary.status, 'failed');
  assert.equal(summary.failureCount, 2);
  assert.equal(
    scenario.database.execution(executionId).failure,
    'connection-changed',
  );
});

/** A write or a read whose answer never arrives. */
const lostAnswer = {
  kind: 'transient',
  status: 0,
  reason: 'ETIMEDOUT',
  attempts: { quota: 0, transient: 1 },
  body: null,
};

test('S4-W3: a connection that changes before the read-back leaves a sent user Unknown', async () => {
  const scenario = await frameScenario({
    writer: writerOf({
      // The answer of `u1` is lost, and the answer of `u2` holds another value.
      writeValues: ([, write]) => ({
        succeeded: new Map([
          [
            'u2',
            [
              {
                ...observation(write),
                customSchemas: { StudentInfo: { Homeroom: 'B11' } },
              },
            ],
          ],
        ]),
        failed: new Map([['u1', lostAnswer]]),
      }),
    }),
  });
  const executionId = await startFrameRun(scenario);
  await frameStep(scenario, executionId, 'updateApiData');
  const sent = await frameResultFile(scenario, executionId, 'updateApiData');
  const [{ u1 }, { u2 }] = sent.failure;
  assert.deepEqual([u1.error, u1.fallback], ['unknown', 'network-failure']);
  assert.deepEqual([u2.error, u2.fallback], ['unknown', 'invalid-response']);
  assert.equal(Object.hasOwn(u2, 'observed'), false);
  scenario.database.connection.ready = false;
  await frameStep(scenario, executionId, 'verifyApiData');
  assert.deepEqual(
    await frameResultFile(scenario, executionId, 'verifyApiData'),
    sent,
    'the recorded entries stay',
  );
  assert.equal(scenario.reader.calls.length, 0);
  assert.equal(scenario.credential.opens.length, 1, 'only the first account');
  await frameStep(scenario, executionId, 'updateEntityCache');
  const summary = await frameStep(scenario, executionId, 'finalize');
  assert.deepEqual(
    [summary.status, summary.successCount, summary.failureCount],
    ['needs-review', 0, 2],
  );
  assert.equal(scenario.writer.calls.length, 1);
});

test('S4-W3: a connection that changes between two read-back passes keeps what the first pass settled', async () => {
  const scenario = await frameScenario({
    writer: writerOf({
      writeValues: (writes) => ({
        succeeded: new Map(),
        failed: new Map(writes.map(({ userId }) => [userId, lostAnswer])),
      }),
    }),
    reader: readerOf({
      // The first pass proves `u1`. Then a person connects another account.
      valueReads: () => {
        scenario.database.connection.ready = false;
        return {
          values: new Map([['u1', { StudentInfo: { Homeroom: 'B12' } }]]),
          missing: [],
          failed: new Map([['u2', lostAnswer]]),
        };
      },
    }),
  });
  const executionId = await startFrameRun(scenario);
  await frameStep(scenario, executionId, 'updateApiData');
  await frameStep(scenario, executionId, 'verifyApiData');
  const { success, failure } = await frameResultFile(
    scenario,
    executionId,
    'verifyApiData',
  );
  assert.deepEqual(
    [success[0].u1.outcome, success[0].u1.verifiedBy],
    ['succeeded', 'read-back'],
  );
  assert.deepEqual(
    [failure[0].u2.error, failure[0].u2.fallback, failure[0].u2.reason],
    ['unknown', 'network-failure', 'verification-failed'],
  );
  assert.equal(scenario.reader.calls.length, 1, 'one pass reads');
  assert.equal(scenario.credential.opens.length, 2, 'only the first account');
  await frameStep(scenario, executionId, 'updateEntityCache');
  const summary = await frameStep(scenario, executionId, 'finalize');
  assert.deepEqual(
    [summary.status, summary.successCount, summary.failureCount],
    ['needs-review', 1, 1],
  );
});

test('G17: a Google 404 records not-found and the cache applies only successes', async () => {
  const scenario = await frameScenario({
    writer: writerOf({
      writeValues: failureBatch('u1', {
        kind: 'not-found',
        status: 404,
        reason: 'notFound',
        attempts: { quota: 0, transient: 0 },
        body: null,
      }),
    }),
  });
  const executionId = await startFrameRun(scenario);
  assert.deepEqual(await frameStep(scenario, executionId, 'updateApiData'), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 2,
  });
  const update = await frameResultFile(scenario, executionId, 'updateApiData');
  assert.equal(update.failure[0].u1.error, 'not-found');
  assert.equal(update.failure[0].u1.googleStatus, 404);
  assert.equal(update.failure[0].u1.verifiedBy, 'write-response');
  assert.equal(update.failure[1].u2.error, 'unknown');
  // The 404 is settled, so the verify step reads only the other user back.
  assert.deepEqual(await frameStep(scenario, executionId, 'verifyApiData'), {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 1,
  });
  assert.deepEqual(
    scenario.reader.calls.map((call) => call.userIds),
    [['u2']],
  );
  assert.deepEqual(
    await frameStep(scenario, executionId, 'updateEntityCache'),
    { outcome: 'succeeded', successCount: 1, failureCount: 1 },
  );
  assert.equal(scenario.database.applyCalls.length, 1);
  assert.deepEqual(
    scenario.database.applyCalls[0].payload.map((entry) => entry.userId),
    ['u2'],
  );
  const event = JSON.parse(scenario.cache.calls[1].message);
  assert.deepEqual(event.ids, ['u2']);
  assert.deepEqual(event.removedIds, []);
  const summary = await frameStep(scenario, executionId, 'finalize');
  assert.equal(summary.status, 'completed-with-errors');
  assert.equal(summary.successCount, 1);
  assert.equal(summary.failureCount, 1);
  assert.equal(scenario.database.execution(executionId).failure, 'not-found');
});

test('real frame: verifyApiData waits 40 seconds and reads back each user without a settled outcome', async () => {
  const scenario = await frameScenario({
    writer: writerOf({
      writeValues: failureBatch('u1', {
        kind: 'transient',
        status: 0,
        reason: 'ETIMEDOUT',
        attempts: { quota: 0, transient: 1 },
        body: null,
      }),
    }),
  });
  const executionId = await startFrameRun(scenario);
  assert.deepEqual(await frameStep(scenario, executionId, 'updateApiData'), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 2,
  });
  assert.deepEqual(await frameStep(scenario, executionId, 'verifyApiData'), {
    outcome: 'succeeded',
    successCount: 2,
    failureCount: 0,
  });
  assert.deepEqual(scenario.sleeps, [40_000]);
  assert.equal(scenario.reader.calls.length, 1);
  assert.deepEqual(scenario.reader.calls[0].userIds, ['u1', 'u2']);
  assert.deepEqual(scenario.reader.calls[0].mask, ['StudentInfo']);
  // One connection read for the write round and one for the read-back chunk.
  assert.equal(scenario.database.count('read_job_step_connection'), 2);
  const verify = await frameResultFile(scenario, executionId, 'verifyApiData');
  assert.deepEqual(verify.failure, []);
  const readBack = verify.success.find((entry) => entry.u1 !== undefined);
  assert.equal(readBack.u1.outcome, 'succeeded');
  assert.equal(readBack.u1.verifiedBy, 'read-back');
  await frameStep(scenario, executionId, 'updateEntityCache');
  assert.equal(scenario.database.applyCalls.length, 1);
  assert.deepEqual(
    scenario.database.applyCalls[0].payload.map((entry) => entry.userId).sort(),
    ['u1', 'u2'],
  );
});

test('real frame: verifyApiData stops after three passes and keeps the unknown result', async () => {
  const scenario = await frameScenario({
    items: [item('u1')],
    options: optionsOf({ rowCount: 1 }),
    writer: writerOf({
      writeValues: failureBatch('u1', {
        kind: 'transient',
        status: 0,
        reason: 'ETIMEDOUT',
        attempts: { quota: 0, transient: 1 },
        body: null,
      }),
    }),
    reader: readerOf({
      valueReads: (userIds) => ({
        values: new Map(),
        missing: [],
        failed: new Map(
          userIds.map((userId) => [
            userId,
            {
              kind: 'transient',
              status: 503,
              reason: 'unavailable',
              attempts: { quota: 0, transient: 1 },
              body: null,
            },
          ]),
        ),
      }),
    }),
  });
  const executionId = await startFrameRun(scenario);
  await frameStep(scenario, executionId, 'updateApiData');
  const verify = await frameStep(scenario, executionId, 'verifyApiData');
  assert.equal(verify.failureCount, 1);
  assert.equal(scenario.reader.calls.length, 3);
  assert.deepEqual(scenario.sleeps, [40_000, 20_000, 30_000]);
  const file = await frameResultFile(scenario, executionId, 'verifyApiData');
  assert.equal(file.failure[0].u1.error, 'unknown');
  assert.equal(file.failure[0].u1.verifiedBy, 'read-back');
  await frameStep(scenario, executionId, 'updateEntityCache');
  assert.equal(scenario.database.applyCalls.length, 0);
  assert.deepEqual(scenario.cache.calls, []);
});

test('real frame: verifyApiData reads unknown users in chunks of 250', async () => {
  const items = Array.from({ length: 251 }, (_, index) =>
    item(`user-${index}`),
  );
  const scenario = await frameScenario({
    items,
    options: optionsOf({ roundSize: 250, rowCount: 251 }),
  });
  const userIds = items.map((entry) => Object.keys(entry)[0]);
  const requested = new Map(
    items.map((entry) => {
      const id = Object.keys(entry)[0];
      return [id, { StudentInfo: { Homeroom: 'B12' } }];
    }),
  );
  scenario.writer = writerOf({
    writeValues: (writes) => ({
      succeeded: new Map(),
      failed: new Map(
        writes.map((write) => [
          write.userId,
          {
            kind: 'transient',
            status: 0,
            reason: 'ETIMEDOUT',
            attempts: { quota: 0, transient: 1 },
            body: null,
          },
        ]),
      ),
    }),
  });
  scenario.reader = readerOf({
    valueReads: (ids) => ({
      values: new Map(ids.map((id) => [id, requested.get(id)])),
      missing: [],
      failed: new Map(),
    }),
  });
  // Rebuild the frame with the replacements so the handlers use them.
  const dependencies = {
    database: scenario.database,
    credential: scenario.credential,
    writer: scenario.writer,
    reader: scenario.reader,
    cache: scenario.cache,
    now: () => new Date(scenario.clock.now),
    sleep: async (milliseconds) => {
      scenario.sleeps.push(milliseconds);
      scenario.clock.now = new Date(
        scenario.clock.now.getTime() + milliseconds,
      );
      return true;
    },
    writeTimeoutMilliseconds: 60_000,
    readTimeoutMilliseconds: 25_000,
  };
  scenario.frame = new JobStepFrame({
    database: scenario.database,
    store: scenario.store,
    types: new Map(
      userAttributeJobTypes(dependencies).map((entry) => [entry.type, entry]),
    ),
    now: () => new Date(scenario.clock.now),
  });
  const executionId = await startFrameRun(scenario);
  // 251 users in rounds of 250: two write calls, then one read-back pass in chunks of 250 and 1.
  const update = await frameStep(scenario, executionId, 'updateApiData');
  assert.equal(update.successCount + update.failureCount, 251);
  const verify = await frameStep(scenario, executionId, 'verifyApiData');
  assert.deepEqual(verify, {
    outcome: 'succeeded',
    successCount: 251,
    failureCount: 0,
  });
  assert.equal(scenario.reader.calls.length, 2);
  assert.deepEqual(
    scenario.reader.calls.map((call) => call.userIds.length),
    [250, 1],
  );
  assert.equal(
    scenario.reader.calls.flatMap((call) => call.userIds).join(','),
    userIds.join(','),
  );
  // One connection read per write round and per read-back chunk.
  assert.equal(scenario.database.count('read_job_step_connection'), 4);
});

test('the type definition names its steps, result step, and recorded outcome step', () => {
  const definitions = userAttributeJobTypes({
    database: {
      async query() {
        return { rows: [] };
      },
    },
    credential: credentialOf(),
    writer: writerOf(),
    reader: readerOf(),
    cache: cacheOf(),
  });
  assert.equal(definitions.length, 1);
  const [definition] = definitions;
  assert.equal(definition.type, USER_ATTRIBUTE_UPDATE_TYPE);
  assert.equal(definition.dataKey, 'users');
  assert.deepEqual(definition.steps, [
    'updateApiData',
    'verifyApiData',
    'updateEntityCache',
  ]);
  assert.equal(definition.resultStep, 'verifyApiData');
  assert.equal(definition.recordedOutcomeStep, 'updateApiData');
  assert.equal(definition.userWrite, true);
  assert.equal(definition.executionFailure('completed', []), null);
  assert.equal(definition.executionFailure('cancelled', []), 'interrupted');
  assert.equal(
    definition.executionFailure('failed', [
      { u1: { error: 'not-found' } },
      { u2: { error: 'not-found' } },
    ]),
    'not-found',
  );
  assert.equal(
    definition.executionFailure('failed', [
      { u1: { error: 'not-found' } },
      { u2: { error: 'permission-denied' } },
    ]),
    'request-failed',
  );
  assert.equal(
    definition.executionFailure('failed', [
      { u1: { error: 'unknown', fallback: 'network-failure' } },
    ]),
    'network-failure',
  );
});

/** One raw Google user resource the production writer parses back for one write part. */
function rawUserOf(request, customSchemas = request.body.customSchemas) {
  return {
    id: request.id,
    primaryEmail: `${request.id}@example.org`,
    orgUnitPath: '/',
    customSchemas,
  };
}

/** The production batch service with a fake transport, so writer code runs unchanged. */
class CapturingBatch extends GoogleBatchService {
  constructor(answer = (request) => rawUserOf(request)) {
    super();
    this.answer = answer;
    this.requests = [];
  }

  async execute(call) {
    this.requests.push(...call.requests);
    const succeeded = new Map();
    for (const request of call.requests) {
      // The wire form goes through JSON, as the real multipart answer does.
      const wire = JSON.parse(JSON.stringify(this.answer(request)));
      succeeded.set(request.id, [call.parse(wire)]);
    }
    return { succeeded, failed: new Map() };
  }
}

const transientFailure = {
  kind: 'transient',
  status: 0,
  reason: 'ETIMEDOUT',
  attempts: { quota: 0, transient: 1 },
  body: null,
};

/** The requested value and field of one dynamic-name row. */
const prototypeRows = [
  {
    schemaName: 'StudentInfo',
    fieldName: 'Homeroom',
    before: 'B11',
    requested: 'B12',
  },
  {
    schemaName: 'constructor',
    fieldName: 'Homeroom',
    before: null,
    requested: 'C1',
  },
  {
    schemaName: '__proto__',
    fieldName: 'Homeroom',
    before: null,
    requested: 'P1',
  },
  {
    schemaName: 'StudentInfo',
    fieldName: 'constructor',
    before: null,
    requested: 'F1',
  },
  {
    schemaName: 'StudentInfo',
    fieldName: '__proto__',
    before: null,
    requested: 'F2',
  },
  {
    schemaName: 'StudentInfo',
    fieldName: 'toString',
    before: null,
    requested: 'F3',
  },
  {
    schemaName: 'prototype',
    fieldName: '__proto__',
    before: null,
    requested: 'P2',
  },
  {
    schemaName: 'hasOwnProperty',
    fieldName: 'valueOf',
    before: null,
    requested: 'V1',
  },
];

function optionsForRows(rows) {
  const schemaNames = [...new Set(rows.map((row) => row.schemaName))];
  return optionsOf({
    changes: rows.map((row) => ({
      schemaName: row.schemaName,
      fieldName: row.fieldName,
      mode: 'set',
      values: [row.requested],
    })),
    etags: schemaNames.map((schemaName) => ({
      schemaName,
      etag: 'etag-1',
    })),
    fields: rows.map((row) => ({
      schemaName: row.schemaName,
      fieldName: row.fieldName,
      fieldType: 'STRING',
      multiValued: false,
    })),
    rowCount: 1,
  });
}

test('R1: accepted attribute names including constructor and __proto__ survive the production write', async () => {
  const prototypesBefore = {
    object: Object.getOwnPropertyNames(Object.prototype).sort(),
    array: Object.getOwnPropertyNames(Array.prototype).sort(),
    constructor: Object.prototype.constructor,
    objectPrototype: Object.getPrototypeOf(Object.prototype),
  };
  const batch = new CapturingBatch((request) =>
    rawUserOf(request, JSON.parse(JSON.stringify(request.body.customSchemas))),
  );
  const writer = new GoogleUserWriter({ batch });
  const scenario = await frameScenario({
    items: [
      {
        u1: { primaryEmail: 'u1@example.org', rows: prototypeRows },
      },
    ],
    options: optionsForRows(prototypeRows),
    writer,
    // Google stored each value, so a read shows the body of the request.
    reader: readerOf({
      valueReads: () => ({
        values: new Map([
          [
            'u1',
            JSON.parse(JSON.stringify(batch.requests[0].body)).customSchemas,
          ],
        ]),
        missing: [],
        failed: new Map(),
      }),
    }),
  });
  const executionId = await startFrameRun(scenario);
  assert.deepEqual(await frameStep(scenario, executionId, 'updateApiData'), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 1,
  });
  assert.equal(batch.requests.length, 1);
  const sent = batch.requests[0].body.customSchemas;
  assert.deepEqual(Object.keys(sent).sort(), [
    'StudentInfo',
    '__proto__',
    'constructor',
    'hasOwnProperty',
    'prototype',
  ]);
  const expectFields = (schemaName, expected) => {
    assert.ok(Object.hasOwn(sent, schemaName), `own schema ${schemaName}`);
    const schema = sent[schemaName];
    assert.equal(Object.getPrototypeOf(schema), Object.prototype);
    assert.deepEqual(Object.keys(schema).sort(), Object.keys(expected).sort());
    for (const [fieldName, value] of Object.entries(expected)) {
      assert.ok(
        Object.hasOwn(schema, fieldName),
        `own field ${schemaName}.${fieldName}`,
      );
      assert.equal(schema[fieldName], value);
      const descriptor = Object.getOwnPropertyDescriptor(schema, fieldName);
      assert.deepEqual(
        {
          enumerable: descriptor.enumerable,
          writable: descriptor.writable,
          configurable: descriptor.configurable,
        },
        { enumerable: true, writable: true, configurable: true },
      );
    }
  };
  expectFields('StudentInfo', {
    Homeroom: 'B12',
    ['constructor']: 'F1',
    ['__proto__']: 'F2',
    toString: 'F3',
  });
  expectFields('constructor', { Homeroom: 'C1' });
  expectFields('__proto__', { Homeroom: 'P1' });
  expectFields('prototype', { ['__proto__']: 'P2' });
  expectFields('hasOwnProperty', { valueOf: 'V1' });
  // The accepted names leave the shared prototypes unchanged.
  assert.deepEqual(
    Object.getOwnPropertyNames(Object.prototype).sort(),
    prototypesBefore.object,
  );
  assert.deepEqual(
    Object.getOwnPropertyNames(Array.prototype).sort(),
    prototypesBefore.array,
  );
  assert.equal(Object.prototype.constructor, prototypesBefore.constructor);
  assert.equal(
    Object.getPrototypeOf(Object.prototype),
    prototypesBefore.objectPrototype,
  );
  assert.equal(Object.hasOwn(Object.prototype, 'Homeroom'), false);
  assert.equal(Object.hasOwn(Object.prototype, 'prototype'), false);
  assert.equal(Object.prototype.__proto__, null);
  assert.equal(Object.getPrototypeOf(sent), Object.prototype);
  // One read proves each of these names.
  assert.deepEqual(await frameStep(scenario, executionId, 'verifyApiData'), {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 0,
  });
  assert.equal(scenario.reader.calls.length, 1);
});

test('R1: a requested value missing from the Google answer is never certified', async () => {
  const rows = [
    prototypeRows[0],
    {
      schemaName: 'constructor',
      fieldName: 'Homeroom',
      before: null,
      requested: 'C1',
    },
  ];
  const batch = new CapturingBatch((request) => {
    const sent = JSON.parse(JSON.stringify(request.body.customSchemas));
    const observed = {};
    Object.defineProperty(observed, 'StudentInfo', {
      value: sent.StudentInfo,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    return rawUserOf(request, observed);
  });
  const writer = new GoogleUserWriter({ batch });
  const scenario = await frameScenario({
    items: [
      {
        u1: { primaryEmail: 'u1@example.org', rows },
      },
    ],
    options: optionsForRows(rows),
    writer,
    reader: readerOf({
      valueReads: () => ({
        values: new Map([['u1', { StudentInfo: { Homeroom: 'B12' } }]]),
        missing: [],
        failed: new Map(),
      }),
    }),
  });
  const executionId = await startFrameRun(scenario);
  // The request carried both accepted names.
  assert.equal(batch.requests.length, 0);
  assert.deepEqual(await frameStep(scenario, executionId, 'updateApiData'), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 1,
  });
  const sent = batch.requests[0].body.customSchemas;
  assert.ok(Object.hasOwn(sent, 'constructor'));
  assert.ok(Object.hasOwn(sent.constructor, 'Homeroom'));
  const update = await frameResultFile(scenario, executionId, 'updateApiData');
  assert.equal(update.failure[0].u1.error, 'unknown');
  assert.equal(update.success.length, 0);
  // The read-back answers the same partial observation, so the user never certifies success.
  await frameStep(scenario, executionId, 'verifyApiData');
  const verify = await frameResultFile(scenario, executionId, 'verifyApiData');
  assert.deepEqual(verify.success, []);
  assert.equal(verify.failure[0].u1.error, 'unknown');
  assert.equal(verify.failure[0].u1.reason, 'value-differs');
  assert.equal(verify.failure[0].u1.verifiedBy, 'read-back');
});

test('R1: an inherited name in the observed body is never a matching value', async () => {
  const rows = [
    {
      schemaName: 'constructor',
      fieldName: 'name',
      before: null,
      requested: 'Object',
    },
  ];
  const batch = new CapturingBatch((request) => rawUserOf(request, {}));
  const writer = new GoogleUserWriter({ batch });
  const scenario = await frameScenario({
    items: [
      {
        u1: { primaryEmail: 'u1@example.org', rows },
      },
    ],
    options: optionsForRows(rows),
    writer,
    reader: readerOf({
      valueReads: () => ({
        values: new Map([['u1', {}]]),
        missing: [],
        failed: new Map(),
      }),
    }),
  });
  const executionId = await startFrameRun(scenario);
  assert.deepEqual(await frameStep(scenario, executionId, 'updateApiData'), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 1,
  });
  const update = await frameResultFile(scenario, executionId, 'updateApiData');
  assert.equal(update.failure[0].u1.error, 'unknown');
  await frameStep(scenario, executionId, 'verifyApiData');
  const verify = await frameResultFile(scenario, executionId, 'verifyApiData');
  assert.deepEqual(verify.success, []);
  assert.equal(verify.failure[0].u1.error, 'unknown');
  assert.equal(verify.failure[0].u1.reason, 'value-differs');
});

test('R2: an abort during the read-back delay releases the claim without a result and the retry reads back', async () => {
  let sleeping;
  const sleepStarted = new Promise((resolve) => {
    sleeping = resolve;
  });
  let block = true;
  const scenario = await frameScenario({
    writer: writerOf({ writeValues: failureBatch('u1', transientFailure) }),
    sleep: (milliseconds, signal) => {
      scenario.sleeps.push(milliseconds);
      if (block) {
        return new Promise((resolve) => {
          sleeping();
          if (signal.aborted) {
            resolve(false);
            return;
          }
          signal.addEventListener('abort', () => resolve(false), {
            once: true,
          });
        });
      }
      scenario.clock.now = new Date(
        scenario.clock.now.getTime() + milliseconds,
      );
      return Promise.resolve(true);
    },
  });
  const executionId = await startFrameRun(scenario);
  assert.deepEqual(await frameStep(scenario, executionId, 'updateApiData'), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 2,
  });
  const controller = new AbortController();
  const interrupted = frameStepWithSignal(
    scenario,
    executionId,
    'verifyApiData',
    controller.signal,
  );
  await sleepStarted;
  controller.abort();
  await assert.rejects(interrupted, /job-step-unavailable/);
  // The interruption published no canonical result and released the batch claim.
  const canonical = batchResultsPath(
    scenario.jobId,
    executionId,
    'verifyApiData',
    0,
  );
  assert.equal(await scenario.store.exists(canonical), false);
  assert.equal(
    await scenario.store.exists(
      batchResultsRoundPath(scenario.jobId, executionId, 'verifyApiData', 0, 1),
    ),
    false,
  );
  // An aborted delay dispatches nothing, so it consumes no pass budget.
  assert.equal(
    await scenario.store.exists(
      batchResultsRoundPath(
        scenario.jobId,
        executionId,
        'verifyApiData',
        0,
        READ_BACK_PASSES + 1,
      ),
    ),
    false,
  );
  assert.equal(scenario.reader.calls.length, 0);
  assert.equal(scenario.database.count('release_job_execution_batch'), 1);
  const entry = scenario.database
    .execution(executionId)
    .batches.get('verifyApiData:0');
  assert.equal(entry.status, 'running');
  assert.equal(entry.releasedAttempt, 0);
  // The retry of the same attempt performs the read-back and publishes the result.
  block = false;
  assert.deepEqual(await frameStep(scenario, executionId, 'verifyApiData'), {
    outcome: 'succeeded',
    successCount: 2,
    failureCount: 0,
  });
  // The aborted delay moved no clock, so the retry waits for the same second 40.
  assert.deepEqual(scenario.sleeps, [40_000, 40_000]);
  assert.equal(scenario.reader.calls.length, 1);
  assert.deepEqual(scenario.reader.calls[0].userIds, ['u1', 'u2']);
  assert.equal(await scenario.store.exists(canonical), true);
  const verify = await frameResultFile(scenario, executionId, 'verifyApiData');
  const readBack = verify.success.find((entry) => entry.u1 !== undefined);
  assert.equal(readBack.u1.outcome, 'succeeded');
  assert.equal(readBack.u1.verifiedBy, 'read-back');
});

test('R3: a final publication failure keeps the three-pass budget and settled siblings across retries', async () => {
  let refusePublication = true;
  const scenario = await frameScenario({
    items: [item('u1'), item('u2')],
    options: optionsOf({ rowCount: 2 }),
    writer: writerOf({
      writeValues: (writes) => ({
        succeeded: new Map(),
        failed: new Map(
          writes.map((write) => [write.userId, { ...transientFailure }]),
        ),
      }),
    }),
    reader: readerOf({
      valueReads: (userIds) => {
        const values = new Map();
        const failed = new Map();
        for (const userId of userIds) {
          if (userId === 'u1')
            values.set(userId, { StudentInfo: { Homeroom: 'B12' } });
          else
            failed.set(userId, {
              ...transientFailure,
              status: 503,
              reason: 'unavailable',
            });
        }
        return { values, missing: [], failed };
      },
    }),
    storeWrap: (store) => ({
      ...store,
      writeJson: async (path, value, maxBytes) => {
        if (
          refusePublication &&
          path.endsWith('/verifyApiData/batchResults0.json')
        ) {
          refusePublication = false;
          throw new Error('The verification result could not be published.');
        }
        return store.writeJson(path, value, maxBytes);
      },
    }),
  });
  const executionId = await startFrameRun(scenario);
  assert.deepEqual(await frameStep(scenario, executionId, 'updateApiData'), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 2,
  });
  await assert.rejects(
    frameStep(scenario, executionId, 'verifyApiData'),
    /job-step-unavailable/,
  );
  // Three automatic passes ran; each kept its pass file and no canonical result landed.
  assert.equal(scenario.reader.calls.length, 3);
  assert.deepEqual(
    scenario.reader.calls.map((call) => call.userIds),
    [['u1', 'u2'], ['u2'], ['u2']],
  );
  assert.deepEqual(scenario.sleeps, [40_000, 20_000, 30_000]);
  for (const pass of [1, 2, 3])
    assert.equal(
      await scenario.store.exists(
        batchResultsRoundPath(
          scenario.jobId,
          executionId,
          'verifyApiData',
          0,
          pass,
        ),
      ),
      true,
    );
  const canonical = batchResultsPath(
    scenario.jobId,
    executionId,
    'verifyApiData',
    0,
  );
  assert.equal(await scenario.store.exists(canonical), false);
  // The replay reads nothing more and keeps the sibling that pass 1 settled.
  assert.deepEqual(await frameStep(scenario, executionId, 'verifyApiData'), {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 1,
  });
  assert.equal(scenario.reader.calls.length, 3);
  assert.equal(scenario.sleeps.length, 3);
  assert.equal(await scenario.store.exists(canonical), true);
  const verify = await frameResultFile(scenario, executionId, 'verifyApiData');
  const settled = verify.success.find((entry) => entry.u1 !== undefined);
  assert.equal(settled.u1.outcome, 'succeeded');
  assert.equal(settled.u1.verifiedBy, 'read-back');
  assert.deepEqual(settled.u1.observed, { StudentInfo: { Homeroom: 'B12' } });
  const unresolved = verify.failure.find((entry) => entry.u2 !== undefined);
  assert.equal(unresolved.u2.error, 'unknown');
  assert.equal(unresolved.u2.verifiedBy, 'read-back');
});

/** One scenario whose read-back refuses the result checkpoint of one pass once. */
function checkpointRefusalScenario(refusedPass) {
  let refuseCheckpoint = true;
  return frameScenario({
    items: [item('u1'), item('u2')],
    options: optionsOf({ rowCount: 2 }),
    writer: writerOf({
      writeValues: (writes) => ({
        succeeded: new Map(),
        failed: new Map(
          writes.map((write) => [write.userId, { ...transientFailure }]),
        ),
      }),
    }),
    reader: readerOf({
      valueReads: (userIds) => {
        const values = new Map();
        const failed = new Map();
        for (const userId of userIds) {
          if (userId === 'u1')
            values.set(userId, { StudentInfo: { Homeroom: 'B12' } });
          else
            failed.set(userId, {
              ...transientFailure,
              status: 503,
              reason: 'unavailable',
            });
        }
        return { values, missing: [], failed };
      },
    }),
    storeWrap: (store) => ({
      ...store,
      writeJson: async (path, value, maxBytes) => {
        if (
          refuseCheckpoint &&
          path.endsWith(`/verifyApiData/batchResults0.round${refusedPass}.json`)
        ) {
          refuseCheckpoint = false;
          throw new Error(
            'The verification pass checkpoint could not be kept.',
          );
        }
        return store.writeJson(path, value, maxBytes);
      },
    }),
  });
}

/** The dispatch record of one pass keeps the consumed budget before the Google read. */
async function assertPassStartKept(scenario, executionId, pass) {
  const record = await scenario.store.readJson(
    batchResultsRoundPath(
      scenario.jobId,
      executionId,
      'verifyApiData',
      0,
      READ_BACK_PASSES + pass,
    ),
    1_000_000,
  );
  assert.equal(record.pass, pass);
  assert.equal(Number.isFinite(Date.parse(record.startedAt)), true);
}

test('R3: a refused final pass checkpoint consumes the pass and the replay reads no fourth pass', async () => {
  const scenario = await checkpointRefusalScenario(3);
  const executionId = await startFrameRun(scenario);
  assert.deepEqual(await frameStep(scenario, executionId, 'updateApiData'), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 2,
  });
  await assert.rejects(
    frameStep(scenario, executionId, 'verifyApiData'),
    /job-step-unavailable/,
  );
  // Three passes dispatched. The third kept its dispatch record and no result checkpoint.
  assert.equal(scenario.reader.calls.length, 3);
  assert.deepEqual(
    scenario.reader.calls.map((call) => call.userIds),
    [['u1', 'u2'], ['u2'], ['u2']],
  );
  assert.equal(scenario.sleeps.length, 3);
  for (const pass of [1, 2])
    assert.equal(
      await scenario.store.exists(
        batchResultsRoundPath(
          scenario.jobId,
          executionId,
          'verifyApiData',
          0,
          pass,
        ),
      ),
      true,
    );
  assert.equal(
    await scenario.store.exists(
      batchResultsRoundPath(scenario.jobId, executionId, 'verifyApiData', 0, 3),
    ),
    false,
  );
  const canonical = batchResultsPath(
    scenario.jobId,
    executionId,
    'verifyApiData',
    0,
  );
  assert.equal(await scenario.store.exists(canonical), false);
  // The replay counts the consumed third pass: no fourth read and no fourth wait.
  assert.deepEqual(await frameStep(scenario, executionId, 'verifyApiData'), {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 1,
  });
  assert.equal(scenario.reader.calls.length, 3);
  assert.equal(scenario.sleeps.length, 3);
  for (const pass of [1, 2, 3])
    await assertPassStartKept(scenario, executionId, pass);
  assert.equal(await scenario.store.exists(canonical), true);
  const verify = await frameResultFile(scenario, executionId, 'verifyApiData');
  const settled = verify.success.find((entry) => entry.u1 !== undefined);
  assert.equal(settled.u1.outcome, 'succeeded');
  assert.equal(settled.u1.verifiedBy, 'read-back');
  assert.deepEqual(settled.u1.observed, { StudentInfo: { Homeroom: 'B12' } });
  const unresolved = verify.failure.find((entry) => entry.u2 !== undefined);
  assert.equal(unresolved.u2.error, 'unknown');
  assert.equal(unresolved.u2.verifiedBy, 'read-back');
});

test('R3: a refused early pass checkpoint keeps the remaining passes and the three-pass budget', async () => {
  const scenario = await checkpointRefusalScenario(1);
  const executionId = await startFrameRun(scenario);
  assert.deepEqual(await frameStep(scenario, executionId, 'updateApiData'), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 2,
  });
  await assert.rejects(
    frameStep(scenario, executionId, 'verifyApiData'),
    /job-step-unavailable/,
  );
  assert.equal(scenario.reader.calls.length, 1);
  assert.equal(scenario.sleeps.length, 1);
  assert.equal(
    await scenario.store.exists(
      batchResultsRoundPath(scenario.jobId, executionId, 'verifyApiData', 0, 1),
    ),
    false,
  );
  // The replay spends only the two remaining passes and settles the sibling from pass 2.
  assert.deepEqual(await frameStep(scenario, executionId, 'verifyApiData'), {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 1,
  });
  assert.equal(scenario.reader.calls.length, 3);
  assert.deepEqual(
    scenario.reader.calls.map((call) => call.userIds),
    [['u1', 'u2'], ['u1', 'u2'], ['u2']],
  );
  assert.equal(scenario.sleeps.length, 3);
  for (const pass of [1, 2, 3])
    await assertPassStartKept(scenario, executionId, pass);
  const canonical = batchResultsPath(
    scenario.jobId,
    executionId,
    'verifyApiData',
    0,
  );
  assert.equal(await scenario.store.exists(canonical), true);
  const verify = await frameResultFile(scenario, executionId, 'verifyApiData');
  const settled = verify.success.find((entry) => entry.u1 !== undefined);
  assert.equal(settled.u1.outcome, 'succeeded');
  assert.equal(settled.u1.verifiedBy, 'read-back');
  const unresolved = verify.failure.find((entry) => entry.u2 !== undefined);
  assert.equal(unresolved.u2.error, 'unknown');
  assert.equal(unresolved.u2.verifiedBy, 'read-back');
});

/** One two-unknown-user scenario that refuses the named writes in order, then allows all. */
function recoveryScenario(refusePaths) {
  const remaining = [...refusePaths];
  return frameScenario({
    items: [item('u1'), item('u2')],
    options: optionsOf({ rowCount: 2 }),
    writer: writerOf({
      writeValues: (writes) => ({
        succeeded: new Map(),
        failed: new Map(
          writes.map((write) => [write.userId, { ...transientFailure }]),
        ),
      }),
    }),
    reader: readerOf({
      valueReads: (userIds) => {
        const values = new Map();
        const failed = new Map();
        for (const userId of userIds) {
          if (userId === 'u1')
            values.set(userId, { StudentInfo: { Homeroom: 'B12' } });
          else
            failed.set(userId, {
              ...transientFailure,
              status: 503,
              reason: 'unavailable',
            });
        }
        return { values, missing: [], failed };
      },
    }),
    storeWrap: (store) => ({
      ...store,
      writeJson: async (path, value, maxBytes) => {
        const suffix = remaining[0];
        if (suffix !== undefined && path.endsWith(suffix)) {
          remaining.shift();
          throw new Error(`The write to ${suffix} was refused.`);
        }
        return store.writeJson(path, value, maxBytes);
      },
    }),
  });
}

test('R3: a missing early checkpoint keeps later settlements and finishes after publication recovers', async () => {
  const scenario = await recoveryScenario([
    '/verifyApiData/batchResults0.round1.json',
    '/verifyApiData/batchResults0.json',
  ]);
  const executionId = await startFrameRun(scenario);
  assert.deepEqual(await frameStep(scenario, executionId, 'updateApiData'), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 2,
  });
  await assert.rejects(
    frameStep(scenario, executionId, 'verifyApiData'),
    /job-step-unavailable/,
  );
  // The replay spends passes 2 and 3 and keeps pass 2's settlement of u1.
  await assert.rejects(
    frameStep(scenario, executionId, 'verifyApiData'),
    /job-step-unavailable/,
  );
  assert.equal(scenario.reader.calls.length, 3);
  assert.deepEqual(
    scenario.reader.calls.map((call) => call.userIds),
    [['u1', 'u2'], ['u1', 'u2'], ['u2']],
  );
  assert.equal(scenario.sleeps.length, 3);
  assert.equal(
    await scenario.store.exists(
      batchResultsRoundPath(scenario.jobId, executionId, 'verifyApiData', 0, 1),
    ),
    false,
  );
  for (const pass of [2, 3])
    assert.equal(
      await scenario.store.exists(
        batchResultsRoundPath(
          scenario.jobId,
          executionId,
          'verifyApiData',
          0,
          pass,
        ),
      ),
      true,
    );
  for (const pass of [1, 2, 3])
    await assertPassStartKept(scenario, executionId, pass);
  const canonical = batchResultsPath(
    scenario.jobId,
    executionId,
    'verifyApiData',
    0,
  );
  assert.equal(await scenario.store.exists(canonical), false);
  // Storage is back: the replay recovers the kept checkpoints across the missing first one.
  assert.deepEqual(await frameStep(scenario, executionId, 'verifyApiData'), {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 1,
  });
  assert.equal(scenario.reader.calls.length, 3);
  assert.equal(scenario.sleeps.length, 3);
  assert.equal(await scenario.store.exists(canonical), true);
  const verify = await frameResultFile(scenario, executionId, 'verifyApiData');
  const settled = verify.success.find((entry) => entry.u1 !== undefined);
  assert.equal(settled.u1.outcome, 'succeeded');
  assert.equal(settled.u1.verifiedBy, 'read-back');
  assert.deepEqual(settled.u1.observed, { StudentInfo: { Homeroom: 'B12' } });
  const unresolved = verify.failure.find((entry) => entry.u2 !== undefined);
  assert.equal(unresolved.u2.error, 'unknown');
  assert.equal(unresolved.u2.verifiedBy, 'read-back');
});

test('R3: consecutive early checkpoint refusals keep the third pass and recover', async () => {
  const scenario = await recoveryScenario([
    '/verifyApiData/batchResults0.round1.json',
    '/verifyApiData/batchResults0.round2.json',
  ]);
  const executionId = await startFrameRun(scenario);
  assert.deepEqual(await frameStep(scenario, executionId, 'updateApiData'), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 2,
  });
  await assert.rejects(
    frameStep(scenario, executionId, 'verifyApiData'),
    /job-step-unavailable/,
  );
  assert.equal(scenario.reader.calls.length, 1);
  // The retry spends pass 2 and refuses its checkpoint.
  await assert.rejects(
    frameStep(scenario, executionId, 'verifyApiData'),
    /job-step-unavailable/,
  );
  assert.equal(scenario.reader.calls.length, 2);
  assert.deepEqual(
    scenario.reader.calls.map((call) => call.userIds),
    [
      ['u1', 'u2'],
      ['u1', 'u2'],
    ],
  );
  assert.equal(scenario.sleeps.length, 2);
  for (const pass of [1, 2])
    assert.equal(
      await scenario.store.exists(
        batchResultsRoundPath(
          scenario.jobId,
          executionId,
          'verifyApiData',
          0,
          pass,
        ),
      ),
      false,
    );
  // Storage is back: the third allowed pass runs once and settles the user.
  assert.deepEqual(await frameStep(scenario, executionId, 'verifyApiData'), {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 1,
  });
  assert.equal(scenario.reader.calls.length, 3);
  assert.deepEqual(
    scenario.reader.calls.map((call) => call.userIds),
    [
      ['u1', 'u2'],
      ['u1', 'u2'],
      ['u1', 'u2'],
    ],
  );
  assert.equal(scenario.sleeps.length, 3);
  for (const pass of [1, 2, 3])
    await assertPassStartKept(scenario, executionId, pass);
  const canonical = batchResultsPath(
    scenario.jobId,
    executionId,
    'verifyApiData',
    0,
  );
  assert.equal(await scenario.store.exists(canonical), true);
  const verify = await frameResultFile(scenario, executionId, 'verifyApiData');
  const settled = verify.success.find((entry) => entry.u1 !== undefined);
  assert.equal(settled.u1.outcome, 'succeeded');
  assert.equal(settled.u1.verifiedBy, 'read-back');
  const unresolved = verify.failure.find((entry) => entry.u2 !== undefined);
  assert.equal(unresolved.u2.error, 'unknown');
  assert.equal(unresolved.u2.verifiedBy, 'read-back');
});

test('OU access: the user value item actions name the entity and both user sources', () => {
  const [definition] = userAttributeJobTypes({});
  assert.equal(typeof definition.itemActions, 'function');
  assert.deepEqual(
    definition.itemActions(item('u1'), optionsOf({ source: 'selection' })),
    {
      entity: 'user',
      actions: ['users:write', 'users:bulk-actions'],
    },
  );
  assert.deepEqual(
    definition.itemActions(item('u1'), optionsOf({ source: 'edit-list' })),
    {
      entity: 'user',
      actions: ['users:write'],
    },
  );
  assert.deepEqual(
    definition.itemActions(item('u1'), optionsOf({ source: 'edit-list' })),
    {
      entity: 'user',
      actions: ['users:write'],
    },
  );
});

test('OU access: the user value handler settles a stopped round without a request', async () => {
  const writer = writerOf();
  const [definition] = userAttributeJobTypes({
    credential: credentialOf(),
    writer,
    now: () => stamp,
  });
  const skipped = await definition.handlers.updateApiData.sendRound(
    [item('u1'), item('u2')],
    contextOf({ cancelRequested: true, stop: 'permission-changed' }),
  );
  assert.equal(writer.calls.length, 0);
  assert.deepEqual(skipped, {
    success: [],
    failure: [
      { u1: { error: 'skipped', reason: 'permission-changed' } },
      { u2: { error: 'skipped', reason: 'permission-changed' } },
    ],
  });
  const journal = {
    async read() {
      return {
        sent: new Set(['u1']),
        sentByAttempt: new Set(['u1']),
        answers: new Map([
          ['u2', { outcome: 'succeeded', observedAt: stamp.toISOString() }],
        ]),
      };
    },
    async sent() {
      return undefined;
    },
    async answered() {
      return undefined;
    },
  };
  const settled = await definition.handlers.updateApiData.sendRound(
    [item('u1'), item('u2')],
    contextOf({
      cancelRequested: true,
      stop: 'permission-changed',
      journal,
    }),
  );
  assert.equal(writer.calls.length, 0);
  assert.deepEqual(settled.success, [
    { u2: { outcome: 'succeeded', observedAt: stamp.toISOString() } },
  ]);
  assert.equal(settled.failure.length, 1);
  assert.equal(settled.failure[0].u1.error, 'unknown');
});
