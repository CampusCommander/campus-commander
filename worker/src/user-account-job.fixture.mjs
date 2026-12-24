/**
 * One account job run for tests (Users S4). The frame, the job type, the job files, and the Google
 * user writer are production code. Google is a small directory behind the batch transport double,
 * so a test counts the requests on the Google side. The test file passes that double, because only
 * a test file may name one. PostgreSQL is a double of the job functions.
 */
import { randomUUID } from 'node:crypto';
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
} from '@campus/google-connection';
import { JobStepFrame } from './job-steps.ts';
import { userAccountJobTypes } from './user-account-job-types.ts';

const maximumBytes = 1_000_000;
const finished = ['succeeded', 'failed', 'cancelled', 'skipped'];

/** A Google error body. */
export const googleError = (code, reason) => ({
  status: code,
  body: { error: { code, message: reason, errors: [{ reason }] } },
});

/**
 * A Google directory with one active user in `orgUnitPath` for each ID. A PATCH stores its fields
 * and answers the stored user, and a GET answers the masked fields. `answer(part, serve, round)`
 * replaces one part answer, and `outer(round)` replaces the answer of one whole request. The first
 * argument is the module of the batch transport double.
 */
export function accountDirectory(
  { fakeGoogle, testClock },
  userIds,
  { answer, outer, orgUnitPath = '/Schools/A' } = {},
) {
  const users = new Map(
    userIds.map((id) => [
      id,
      {
        id,
        primaryEmail: `${id}@example.org`,
        orgUnitPath,
        suspended: false,
        changePasswordAtNextLogin: false,
      },
    ]),
  );
  const serve = (part) => {
    const user = users.get(part.key);
    if (user === undefined) return googleError(404, 'notFound');
    if (part.method === 'PATCH') {
      Object.assign(user, part.body);
      if (user.suspended) user.suspensionReason ??= 'ADMIN';
      else delete user.suspensionReason;
      return { status: 200, body: { ...user } };
    }
    const fields = part.query.fields.split(',');
    return {
      status: 200,
      body: Object.fromEntries(
        Object.entries(user).filter(([field]) => fields.includes(field)),
      ),
    };
  };
  const google = fakeGoogle(
    (part, round) =>
      answer === undefined
        ? serve(part)
        : answer(part, () => serve(part), round),
    { outer },
  );
  class DirectoryBatch extends GoogleBatchService {
    execute(call) {
      return super.execute({ ...call, getClient: google.getClient });
    }
  }
  const parts = (method) =>
    google.sent.flat().filter((part) => part.method === method);
  return {
    users,
    /** The token count of every call. */
    tokens: () => google.state.mints,
    patches: () => parts('PATCH'),
    reads: () => parts('GET'),
    writer: new GoogleUserWriter({ batch: new DirectoryBatch(testClock()) }),
  };
}

/** The job functions that the frame calls, for one job. `calls` holds each call in order. */
function jobDatabase({ jobId, customerId, batchSize, state }) {
  const calls = [];
  const execution = {
    executionId: randomUUID(),
    jobId,
    status: 'queued',
    startedAt: null,
    cancelRequested: false,
    steps: [],
  };
  const batches = new Map();
  const publication = { revision: 1 };
  const stepOf = (name) => execution.steps.find((step) => step.name === name);
  const doneAnswer = (batch) => ({
    outcome: 'done',
    successCount: batch.successCount,
    failureCount: batch.failureCount,
    cancelRequested: execution.cancelRequested,
  });
  const functions = {
    begin_job_execution([, , , , steps]) {
      execution.steps = steps.map((name, position) => ({
        name,
        position,
        status: 'pending',
        batchCount: null,
        batchesDone: null,
      }));
      return { executionId: execution.executionId, number: 1, publication };
    },
    read_job_execution: () => ({
      ...execution,
      steps: execution.steps.map((step) => ({ ...step })),
    }),
    start_job_execution_step([, , name, counts]) {
      execution.status = 'running';
      Object.assign(stepOf(name), {
        status: 'running',
        batchCount: counts.length,
        batchesDone: 0,
      });
      for (const batch of counts.keys())
        batches.set(`${name}:${batch}`, { status: 'pending', attempt: null });
      return { outcome: 'running', statusChanged: true, publication };
    },
    claim_job_execution_batch([, , name, number, attempt]) {
      const batch = batches.get(`${name}:${number}`);
      const { cancelRequested } = execution;
      if (finished.includes(batch.status)) return doneAnswer(batch);
      if (batch.status === 'running' && attempt <= batch.attempt)
        return {
          outcome: attempt === batch.attempt ? 'running' : 'stale',
          cancelRequested,
        };
      Object.assign(batch, { status: 'running', attempt });
      return { outcome: 'running', cancelRequested, publication };
    },
    begin_job_execution_send([, , name, number, attempt]) {
      const batch = batches.get(`${name}:${number}`);
      if (batch.attempt !== attempt) return { outcome: 'stale' };
      return {
        outcome: execution.cancelRequested ? 'cancelled' : 'started',
      };
    },
    release_job_execution_batch([, , name, number, attempt]) {
      const batch = batches.get(`${name}:${number}`);
      if (batch.status !== 'running' || batch.attempt !== attempt)
        return { outcome: 'stale' };
      batch.released = attempt;
      return { outcome: 'released' };
    },
    recover_job_execution_batch([, , name, number, attempt]) {
      const batch = batches.get(`${name}:${number}`);
      if (batch.released !== attempt) return { outcome: 'busy' };
      batch.released = undefined;
      return { outcome: 'recovered' };
    },
    finish_job_execution_batch([, , name, number, attempt, status, ...counts]) {
      const batch = batches.get(`${name}:${number}`);
      if (finished.includes(batch.status)) return doneAnswer(batch);
      if (batch.attempt !== attempt) return { outcome: 'stale' };
      const [successCount, failureCount] = counts;
      Object.assign(batch, { status, successCount, failureCount });
      stepOf(name).batchesDone += 1;
      return { ...doneAnswer(batch), outcome: status, publication };
    },
    finish_job_execution_step([, , name, status]) {
      stepOf(name).status = status;
      return { outcome: status, publication };
    },
    finalize_job_execution([, , status, successCount, failureCount, failure]) {
      Object.assign(execution, { status, successCount, failureCount, failure });
      return { outcome: 'done', status, publication };
    },
    record_entity_jobs: ([, , rows]) => JSON.parse(rows).length,
    read_job_step_connection: () => state.connection(),
    apply_user_account_job_values: ([, , , rows]) =>
      state.cacheAnswer(JSON.parse(rows).map((entry) => entry.userId)),
  };
  const database = {
    calls,
    execution,
    /** The arguments of each call of one function. */
    valuesOf: (name) =>
      calls.filter((call) => call.name === name).map((call) => call.values),
    async query(text, values = []) {
      if (text.startsWith('SET LOCAL')) return { rows: [] };
      if (text.includes('FROM cc.jobs'))
        return {
          rows: [
            {
              jobId,
              customerId,
              displayId: 'UAC-001',
              type: 'userAccountAction',
              batchSize,
              createdAt: new Date().toISOString(),
            },
          ],
        };
      const name = /cc\.([a-z_]+)\(/.exec(text)[1];
      calls.push({ name, values });
      if (name === 'screen_job_batch_scope')
        return {
          rows: JSON.parse(values[2]).map(({ id }) => ({
            itemId: id,
            currentPath: `/Schools/${id}`,
            outside: state.outside.has(id),
          })),
        };
      if (name === 'user_protection')
        return {
          rows: await state.protection(
            JSON.parse(values[2]).map(({ userId }) => userId),
          ),
        };
      return { rows: [{ result: functions[name](values) }] };
    },
    transaction: async (work) => await work(database),
  };
  return database;
}

/** The new value of each action, as the preview freezes it. */
const newValues = {
  suspend: [false, true],
  reactivate: [true, false],
  'move-org-unit': ['/Schools/A', '/Schools/B'],
  'sign-out': [null, null],
  'require-password-change': [null, null],
};

/** One job item of S4-B2. */
export const accountItem = (userId, action, over = {}) => ({
  [userId]: {
    primaryEmail: `${userId}@example.org`,
    action,
    before: newValues[action][0],
    after: newValues[action][1],
    ...over,
  },
});

/** The protection row of one user. */
export const protectionRow = (userId, connectionAccount = false) => ({
  userId,
  connectionAccount,
});

/**
 * Start one account job on `directory` in the folder `location` and split it. `state` holds the
 * answers that a test changes during the run: the users outside the scope, the protection rows, the
 * connection, and the cache call. `recorded` names the recorded OU of a user. A run against
 * PostgreSQL passes its `job` of `cc.create_job` and its `database`.
 */
export async function startAccountRun(
  location,
  {
    action,
    source = 'selection',
    userIds,
    items = userIds.map((userId) => accountItem(userId, action)),
    directory,
    options = {},
    recorded = {},
    job: { jobId, customerId, batchSize } = {
      jobId: randomUUID(),
      customerId: 'C0123456',
      batchSize: 500,
    },
    database,
  },
) {
  const correlationId = randomUUID();
  const state = {
    outside: new Set(),
    protection: (ids) => ids.map((userId) => protectionRow(userId)),
    cacheAnswer: (ids) => ({ applied: ids.length, changed: ids }),
    connection: () => ({
      outcome: 'ready',
      generation: 7,
      credentialId: '55555555-5555-4555-8555-555555555555',
      envelope: { ciphertext: 'envelope' },
      delegatedSubject: 'connection@example.org',
    }),
  };
  database ??= jobDatabase({ jobId, customerId, batchSize, state });
  const store = await createJobFileStore({ location });
  const clock = { time: Date.now() };
  const sleeps = [];
  const events = [];
  const [definition] = userAccountJobTypes({
    database,
    credential: { open: () => ({ subject: 'connection@example.org' }) },
    writer: directory.writer,
    reader: directory.writer,
    cache: {
      increment: async (key) => void events.push({ key }),
      publish: async (channel, message) =>
        void events.push({ channel, event: JSON.parse(message) }),
    },
    now: () => new Date(clock.time),
    sleep: async (milliseconds) => {
      sleeps.push(milliseconds);
      clock.time += milliseconds;
      return true;
    },
  });
  const frame = new JobStepFrame({
    database,
    store,
    types: new Map([[definition.type, definition]]),
    now: () => new Date(clock.time),
  });
  await store.writeJson(
    jobConfigPath(jobId),
    {
      type: definition.type,
      createdBy: correlationId,
      createdOn: new Date(clock.time).toISOString(),
      options: { source, action, roundSize: 250, ...options },
      data: {
        users: items,
        recorded: Object.fromEntries(
          items
            .map((item) => Object.keys(item)[0])
            .map((userId) => [
              userId,
              {
                orgUnitPath: recorded[userId] ?? '/Schools/A',
                name: 'Example User',
              },
            ]),
        ),
      },
      jobId,
      customerId,
      batchSize,
      correlationId,
    },
    maximumBytes,
  );
  const call = (step, extra) =>
    frame.run(
      { step, customerId, jobId, correlationId, ...extra },
      AbortSignal.timeout(5_000),
    );
  const { executionId } = await call('begin', {
    kestraExecutionId: `kestra-${randomUUID()}`,
  });
  await call('split', { executionId });
  const read = (path) => store.readJson(path, maximumBytes);
  const run = {
    jobId,
    executionId,
    definition,
    state,
    database,
    directory,
    store,
    sleeps,
    events,
    /** Run one batch step. */
    step: (step, { batch = 0, attempt = 0 } = {}) =>
      call(step, { executionId, batch, attempt }),
    finalize: () => call('finalize', { executionId }),
    /** Run each step of a one-batch job and answer the summary of `finalize`. */
    async complete() {
      for (const step of definition.steps) await run.step(step);
      return await run.finalize();
    },
    /** The result entry of each user in one step file. */
    async entries(step = 'verifyApiData', batch = 0) {
      const { success, failure } = await read(
        batchResultsPath(jobId, executionId, step, batch),
      );
      return Object.assign({}, ...success, ...failure);
    },
    results: () => read(resultsPath(jobId, executionId)),
    /** The user IDs that the round journal names as sent and as answered. */
    async journal(rounds = 1) {
      const names = { sent: [], answered: [] };
      for (let slot = rounds + 1; ; slot += 1) {
        const path = batchResultsRoundPath(
          jobId,
          executionId,
          'updateApiData',
          0,
          slot,
        );
        if (!(await store.exists(path))) return names;
        const record = await read(path);
        names.sent.push(...(record.sent ?? []));
        if (record.answer) names.answered.push(record.answer.deviceId);
      }
    },
  };
  return run;
}
