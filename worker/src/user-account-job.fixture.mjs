/**
 * One job run of a user write family for tests (Users S4). The frame, the job type, the job files,
 * and the Google user writer are production code. Google is a small directory behind the batch
 * transport double, so a test counts the requests on the Google side. The test file passes that
 * double, because only a test file may name one. PostgreSQL is a double of the job functions.
 */
import { randomUUID } from 'node:crypto';
import {
  batchPath,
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
import {
  USER_ACCOUNT_ACTION_TYPE,
  userAccountJobTypes,
} from './user-account-job-types.ts';
import {
  USER_ATTRIBUTE_UPDATE_TYPE,
  userAttributeJobTypes,
} from './user-attribute-job-types.ts';
import {
  USER_IMPORT_APPLY_TYPE,
  userImportApplyJobTypes,
} from './user-import-apply-job-types.ts';

const maximumBytes = 1_000_000;
const finished = ['succeeded', 'failed', 'cancelled', 'skipped'];
/** The states of an execution that ended. */
const terminal = [
  'completed',
  'completed-with-errors',
  'failed',
  'needs-review',
  'cancelled',
];

/** A Google error body. */
export const googleError = (code, reason) => ({
  status: code,
  body: { error: { code, message: reason, errors: [{ reason }] } },
});

/**
 * A Google directory with one active user in `orgUnitPath` for each ID. A PATCH stores its fields
 * and answers the stored user, and a GET answers the masked fields. The mask of a value job names
 * no field, so that GET answers the attribute values. A sign-out changes no field, counts for its
 * user, and answers 204 without a body. `answer(part, serve, round)` replaces one part answer, and
 * `outer(round, options)` replaces the answer of one whole request. `shows(userId, second)` names
 * the state that a read shows at a second after the last write of its user: `old` for the state
 * before the first write, the fields of a third state, or nothing for the new state. With
 * `ownToken`, the writer mints its own token. The first argument is the module of the batch
 * transport double.
 */
export function accountDirectory(
  { fakeGoogle, testClock },
  userIds,
  { answer, outer, shows, ownToken = false, orgUnitPath = '/Schools/A' } = {},
) {
  /** The clock of each run on this directory. Only the waits of a run and a test move it. */
  const clock = { time: Date.now() };
  /** The time of the last write request of each user, and the state before the first one. */
  const writes = new Map();
  const secondOf = (userId) =>
    (clock.time - (writes.get(userId)?.time ?? clock.time)) / 1000;
  /** The users that Google got a read for, by the second after their last write. */
  const readsAt = new Map();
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
  /** The user ID of a sign-out part. Its last path segment is the method. */
  const signOutUser = (part) =>
    /^\/admin\/directory\/v1\/users\/([^/]+)\/signOut$/.exec(part.path)?.[1];
  /** The number of sign-outs that Google did for each user. */
  const sessionsEnded = {};
  const own = (object, key) =>
    Object.prototype.hasOwnProperty.call(object, key) ? object[key] : undefined;
  const define = (object, key, value) =>
    Object.defineProperty(object, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  const copySchemas = (schemas) => {
    const copy = {};
    for (const [category, attrs] of Object.entries(schemas ?? {})) {
      const fields = {};
      for (const [field, value] of Object.entries(attrs ?? {}))
        define(fields, field, value);
      define(copy, category, fields);
    }
    return copy;
  };
  const applySchemas = (user, customSchemas, method) => {
    if (customSchemas === undefined) return;
    const schemas = copySchemas(user.customSchemas);
    for (const [category, attrs] of Object.entries(customSchemas)) {
      let current = own(schemas, category);
      if (current === undefined) {
        current = {};
        define(schemas, category, current);
      }
      for (const [field, value] of Object.entries(attrs ?? {})) {
        if (value === null) {
          if (method === 'PUT') delete current[field];
        } else define(current, field, value);
      }
      if (Object.keys(current).length === 0) delete schemas[category];
    }
    user.customSchemas = schemas;
  };
  const serve = (part) => {
    const userId = signOutUser(part) ?? part.key;
    const user = users.get(userId);
    if (user === undefined) return googleError(404, 'notFound');
    if (part.method === 'POST') {
      sessionsEnded[userId] = (sessionsEnded[userId] ?? 0) + 1;
      return { status: 204 };
    }
    if (part.method === 'PATCH' || part.method === 'PUT') {
      const { customSchemas, ...fields } = part.body ?? {};
      Object.assign(user, fields);
      applySchemas(user, customSchemas, part.method);
      if (Object.hasOwn(fields, 'suspended')) {
        if (user.suspended) user.suspensionReason ??= 'ADMIN';
        else delete user.suspensionReason;
      }
      return { status: 200, body: { ...user } };
    }
    const fields = part.query.fields?.split(',') ?? ['customSchemas'];
    const shown = shows?.(userId, secondOf(userId));
    const state =
      shown === 'old' ? writes.get(userId).before : { ...user, ...shown };
    return {
      status: 200,
      body: Object.fromEntries(
        Object.entries(state).filter(([field]) => fields.includes(field)),
      ),
    };
  };
  const google = fakeGoogle(
    (part, round) => {
      if (part.method === 'PATCH' || part.method === 'PUT')
        writes.set(part.key, {
          time: clock.time,
          // A repeated request carries the same values, so the first one holds the old state.
          before:
            writes.get(part.key)?.before ??
            (users.get(part.key) === undefined
              ? {}
              : {
                  ...users.get(part.key),
                  ...(users.get(part.key).customSchemas === undefined
                    ? {}
                    : {
                        customSchemas: copySchemas(
                          users.get(part.key).customSchemas,
                        ),
                      }),
                }),
        });
      if (part.method === 'GET') {
        const second = secondOf(part.key);
        readsAt.set(second, (readsAt.get(second) ?? new Set()).add(part.key));
      }
      return answer === undefined
        ? serve(part)
        : answer(part, () => serve(part), round);
    },
    { outer },
  );
  class DirectoryBatch extends GoogleBatchService {
    execute(call) {
      return super.execute(
        ownToken ? call : { ...call, getClient: google.getClient },
      );
    }
  }
  const parts = (method) =>
    google.sent.flat().filter((part) => part.method === method);
  return {
    users,
    clock,
    sessionsEnded,
    /** The token count of every call. */
    tokens: () => google.state.mints,
    patches: () => parts('PATCH'),
    /** Every import or account write part in request order. */
    writes: () =>
      google.sent
        .flat()
        .filter((part) => part.method === 'PATCH' || part.method === 'PUT'),
    reads: () => parts('GET'),
    /** The read users by second, such as `{ 40: ['u1', 'u2'], 60: ['u2'] }`. */
    passes: () =>
      Object.fromEntries(
        [...readsAt].map(([second, ids]) => [second, [...ids].sort()]),
      ),
    /** The user ID of each sign-out request, in order. */
    signOuts: () => parts('POST').map(signOutUser),
    writer: new GoogleUserWriter({ batch: new DirectoryBatch(testClock()) }),
  };
}

/** The job functions that the frame calls, for one job. `calls` holds each call in order. */
function jobDatabase({ jobId, customerId, batchSize, type, state }) {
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
  const refused = () => Object.assign(new Error('refused'), { code: '22023' });
  /** The batch row of one claim or send. An ended execution and a step that never ran refuse. */
  const runningBatch = (name, number) => {
    if (
      terminal.includes(execution.status) ||
      stepOf(name)?.status !== 'running'
    )
      throw refused();
    return batches.get(`${name}:${number}`);
  };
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
      const step = stepOf(name);
      // A repeat of a start answers running and keeps the rows. An ended step refuses it.
      if (step.status === 'running')
        return { outcome: 'running', statusChanged: false, publication: null };
      if (step.status !== 'pending') throw refused();
      execution.status = 'running';
      Object.assign(step, {
        status: 'running',
        batchCount: counts.length,
        batchesDone: 0,
      });
      for (const batch of counts.keys())
        batches.set(`${name}:${batch}`, { status: 'pending', attempt: null });
      return { outcome: 'running', statusChanged: true, publication };
    },
    record_job_execution_poll_round([, , name, number, attempt, ...counts]) {
      const batch = batches.get(`${name}:${number}`);
      if (finished.includes(batch.status)) return doneAnswer(batch);
      if (batch.status !== 'running' || batch.attempt !== attempt)
        return { outcome: 'stale' };
      const [successCount, failureCount] = counts;
      Object.assign(batch, { successCount, failureCount });
      return { outcome: 'running', successCount, failureCount, publication };
    },
    set_job_execution_awaiting([, , awaiting]) {
      execution.status = awaiting ? 'awaiting-devices' : 'running';
      return { outcome: execution.status, publication };
    },
    claim_job_execution_batch([, , name, number, attempt]) {
      const batch = runningBatch(name, number);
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
      const batch = runningBatch(name, number);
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
    apply_user_attribute_job_values: ([, , , rows]) =>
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
              type,
              batchSize,
              createdAt: new Date().toISOString(),
            },
          ],
        };
      if (text.includes('FROM cc.job_execution_batches')) {
        const [, name, number] = values;
        const batch = batches.get(`${name}:${number}`);
        return { rows: batch === undefined ? [] : [{ ...batch }] };
      }
      const name = /cc\.([a-z_]+)\(/.exec(text)[1];
      calls.push({ name, values });
      if (name === 'screen_job_batch_scope') {
        const items = JSON.parse(values[2]);
        return {
          rows: items.map((item) =>
            state.screen === undefined
              ? {
                  itemId: item.id,
                  currentPath:
                    state.paths.get(item.id) ?? `/Schools/${item.id}`,
                  outside: state.outside.has(item.id),
                }
              : state.screen(item),
          ),
        };
      }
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

/** One job item of the value job. */
const valueItem = (userId) => ({
  [userId]: {
    primaryEmail: `${userId}@example.org`,
    rows: [
      {
        schemaName: 'StudentInfo',
        fieldName: 'Homeroom',
        before: 'B11',
        requested: 'B12',
      },
    ],
  },
});

/** One job item of the import change job: a status, a unit, and an attribute change. */
export const importItem = (userId) => ({
  [userId]: {
    row: 2,
    primaryEmail: `${userId}@example.org`,
    changes: [
      { type: 'status', currentValue: 'active', newValue: 'suspended' },
      {
        type: 'org-unit',
        currentValue: '/Schools/A',
        newValue: '/Schools/B',
      },
      {
        type: 'attribute',
        attribute: 'attr:StudentInfo.Homeroom',
        label: 'Homeroom',
        currentValue: 'B11',
        newValue: 'B12',
      },
    ],
  },
});

/** The type key, the job type, the own options, and one job item of each user write family. */
const families = {
  account: {
    type: USER_ACCOUNT_ACTION_TYPE,
    jobTypes: userAccountJobTypes,
    optionsOf: ({ action }) => ({ action }),
    itemOf: accountItem,
  },
  value: {
    type: USER_ATTRIBUTE_UPDATE_TYPE,
    jobTypes: userAttributeJobTypes,
    optionsOf: ({ items }) => ({
      changes: [],
      etags: [],
      fields: [
        {
          schemaName: 'StudentInfo',
          fieldName: 'Homeroom',
          fieldType: 'STRING',
          multiValued: false,
        },
      ],
      rowCount: items.length,
    }),
    itemOf: valueItem,
  },
  import: {
    type: USER_IMPORT_APPLY_TYPE,
    jobTypes: userImportApplyJobTypes,
    optionsOf: () => ({
      fields: [
        {
          schemaName: 'StudentInfo',
          fieldName: 'Homeroom',
          fieldType: 'STRING',
          multiValued: false,
        },
      ],
    }),
    itemOf: importItem,
    withSource: false,
  },
};

/** The protection row of one user. */
export const protectionRow = (userId, connectionAccount = false) => ({
  userId,
  connectionAccount,
});

/**
 * Hold each read call of the runs until `release`. `started` names the run of each call in order,
 * and `most` is the largest number of calls at the same time.
 */
export function holdReads(runs) {
  const { promise, resolve: release } = Promise.withResolvers();
  const held = { started: [], most: 0, release };
  let active = 0;
  for (const [index, { directory }] of runs.entries())
    for (const name of ['accountReads', 'valueReads', 'importReads']) {
      const read = directory.writer[name].bind(directory.writer);
      directory.writer[name] = async (...values) => {
        held.started.push(index);
        active += 1;
        held.most = Math.max(held.most, active);
        try {
          await promise;
          return await read(...values);
        } finally {
          active -= 1;
        }
      };
    }
  return held;
}

/**
 * Start one job of `family` on `directory` in the folder `location` and split it. `state` holds the
 * answers that a test changes during the run: the users outside the scope, the current OU of each
 * user that moved, the protection rows, the connection, the cache call, and `duringWait`, which runs
 * at the start of each wait of the job flow. The run uses the clock of its directory. `recorded`
 * names the recorded OU of a user. A run against PostgreSQL passes its `job` of `cc.create_job` and
 * its `database`. `split: false` leaves the job as a failed `split` does.
 */
export async function startAccountRun(
  location,
  {
    family = 'account',
    action,
    source = 'selection',
    userIds,
    items = userIds.map((userId) => families[family].itemOf(userId, action)),
    directory,
    options = {},
    recorded = {},
    job: { jobId, customerId, batchSize } = {
      jobId: randomUUID(),
      customerId: 'C0123456',
      batchSize: 500,
    },
    database,
    split = true,
  },
) {
  const correlationId = randomUUID();
  const { type, jobTypes, optionsOf, withSource = true } = families[family];
  const state = {
    outside: new Set(),
    paths: new Map(),
    // An optional test screen over one item; the default answers from `outside` and `paths`.
    screen: undefined,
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
  database ??= jobDatabase({ jobId, customerId, batchSize, type, state });
  const store = await createJobFileStore({ location });
  const clock = directory.clock ?? { time: Date.now() };
  const sleeps = [];
  const events = [];
  const [definition] = jobTypes({
    database,
    credential: {
      open: () => ({
        subject: 'connection@example.org',
        serviceAccount: {
          client_email: 'fixture@project.iam.gserviceaccount.com',
          private_key: 'synthetic-private-key',
          private_key_id: 'fixture',
        },
      }),
    },
    writer: directory.writer,
    reader: directory.writer,
    cache: {
      increment: async (key) => void events.push({ key }),
      publish: async (channel, message) =>
        void events.push({ channel, event: JSON.parse(message) }),
    },
    now: () => new Date(clock.time),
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
      options: {
        ...(withSource ? { source } : {}),
        roundSize: 250,
        ...optionsOf({ action, items }),
        ...options,
      },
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
  // The limit only ends a call that hangs. A slow computer needs seconds for 251 users.
  const call = (step, extra, signal = AbortSignal.timeout(60_000)) =>
    frame.run({ step, customerId, jobId, correlationId, ...extra }, signal);
  const { executionId } = await call('begin', {
    kestraExecutionId: `kestra-${randomUUID()}`,
  });
  const plan = split ? await call('split', { executionId }) : undefined;
  const read = (path) => store.readJson(path, maximumBytes);
  /** The next round of the job flow. A failed round keeps its number, because Kestra repeats it. */
  let nextRound = 0;
  const run = {
    jobId,
    executionId,
    definition,
    state,
    database,
    directory,
    store,
    /** The answer of `split`. */
    plan,
    /** Each wait of the job flow between two poll rounds, in milliseconds. */
    sleeps,
    events,
    /** Run one batch step. `signal` stops it, as a stop of the worker does. */
    step: (step, { batch = 0, attempt = 0, signal } = {}) =>
      call(step, { executionId, batch, attempt }, signal),
    /** Run one poll round of the read-back. `failed: true` marks a round of the errors branch. */
    round: (round, { attempt = 0, signal, ...mark } = {}) =>
      call('verifyApiData', { executionId, round, attempt, ...mark }, signal),
    /** Run the poll rounds of the job flow until `done`. Each answered wait moves the clock. */
    async readBack({ signal } = {}) {
      for (;;) {
        const { done, waitSeconds } = await run.round(nextRound, { signal });
        nextRound += 1;
        if (done) return;
        sleeps.push(waitSeconds * 1000);
        const end = clock.time + waitSeconds * 1000;
        state.duringWait?.();
        clock.time = end;
      }
    },
    /**
     * Run the errors branch as the job flow does: poll rounds from 0, and then `finalize`. A failed
     * call gets two repeats, and the third fault ends the loop. Answers the summary, with the
     * number of failed calls in `faults`.
     */
    async endFailed() {
      let faults = 0;
      for (let round = 0, attempt = 0; attempt < 3; ) {
        const answer = await run
          .round(round, { attempt, failed: true })
          .catch(() => undefined);
        if (answer === undefined) {
          faults += 1;
          attempt += 1;
          continue;
        }
        if (answer.done) break;
        sleeps.push(answer.waitSeconds * 1000);
        clock.time += answer.waitSeconds * 1000;
        round += 1;
        attempt = 0;
      }
      return { ...(await run.finalize({ failed: true })), faults };
    },
    /**
     * Start `call`, and wait until its due read stands at the gate of the read-back calls. The
     * answer holds the promise of the call, because a call in the line does not end.
     */
    async atGate(call) {
      const { readJson } = store;
      const items = batchPath(jobId, executionId, 'updateApiData', 0);
      const due = Promise.withResolvers();
      store.readJson = async (path, maximum) => {
        const value = await readJson(path, maximum);
        if (path === items) due.resolve();
        return value;
      };
      const answer = call();
      answer.catch(due.reject);
      await due.promise;
      store.readJson = readJson;
      // The step reads its items last. No file and no timer stands between them and the read call.
      await new Promise((resolve) => setImmediate(resolve));
      return { answer };
    },
    finalize: (extra) => call('finalize', { executionId, ...extra }),
    /** Refuse each job file that `refuses(path, value)` names, as a full volume does. */
    refuseWrites(refuses) {
      const { writeJson } = store;
      store.writeJson = async (path, value, maximum) => {
        if (refuses(path, value))
          throw Object.assign(new Error('The job volume is full.'), {
            code: 'ENOSPC',
          });
        return await writeJson(path, value, maximum);
      };
    },
    /** Run a one-batch job as the job flow does, and answer the summary of `finalize`. */
    async complete() {
      await run.step('updateApiData');
      await run.readBack();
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
