import 'reflect-metadata';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import esbuild from 'esbuild';
import {
  loadCredentialCipher,
  validateServiceAccount,
} from '@campus/google-connection';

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

const [{ GoogleConnectionService }, { JobSchedulesService }] =
  await Promise.all([
    import('../auth/google-connection.service.ts'),
    import('./job-schedules.ts'),
  ]);

const CUSTOMER = 'C0123456';
const CANDIDATE = '5a0dcb47-59c9-4b0a-8b1a-2c3d4e5f6071';
const CLIENT_ID = '100000000000000000001';
const SUBJECT = 'sync@example.org';
const CORRELATION = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2026-12-13T12:00:00.000Z');
const CIPHER_CONFIG = { keyId: 'k1', encryptionKeySecretRef: 'google-key' };
const KEY_MATERIAL = Buffer.alloc(32, 7);
const CONFIRM_ANSWER = {
  customerId: CUSTOMER,
  generation: 1,
  confirmedAt: '2026-12-13T12:00:00.000Z',
};

const PRIVATE_KEY = generateKeyPairSync('rsa', {
  modulusLength: 2048,
}).privateKey;
const serviceAccount = () => ({
  type: 'service_account',
  client_id: CLIENT_ID,
  client_email: 'sync@campus-commander.iam.gserviceaccount.com',
  private_key: PRIVATE_KEY.export({ format: 'pem', type: 'pkcs8' }).toString(),
  private_key_id: 'key-1',
  token_uri: 'https://oauth2.googleapis.com/token',
});

const observation = () => ({
  customerId: CUSTOMER,
  primaryDomain: 'example.org',
  domains: [
    { name: 'example.org', primary: true, verified: true, aliases: [] },
  ],
});

const cipher = loadCredentialCipher(CIPHER_CONFIG, () =>
  Buffer.from(KEY_MATERIAL),
);
const envelope = cipher.seal(
  {
    serviceAccount: validateServiceAccount(serviceAccount(), CLIENT_ID),
    subject: SUBJECT,
  },
  { recordId: CANDIDATE, customerId: null, generation: 0 },
);

const readyCandidate = (overrides = {}) => ({
  id: CANDIDATE,
  expectedCustomerId: null,
  expectedGeneration: null,
  status: 'ready',
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  clientId: CLIENT_ID,
  subject: SUBJECT,
  observation: observation(),
  observedAt: new Date().toISOString(),
  failure: null,
  envelope,
  ...overrides,
});

const session = () => ({
  identity: {
    id: '44444444-4444-4444-8444-444444444444',
    displayName: 'Grace Hopper',
    permissions: ['identity:read'],
    permissionVersion: 1,
    grants: [],
    preferences: { theme: 'system', navigationCollapsed: false },
  },
  expiresAt: '2026-12-14T13:00:00.000Z',
  csrfToken: 'a'.repeat(64),
});

function configuration() {
  return {
    deployment: {
      phase: 3,
      artifacts: { location: '/tmp/artifacts' },
      services: { kestra: true, applicationDatabase: true },
      googleConnection: CIPHER_CONFIG,
    },
    jobBatchConcurrency: 6,
    secret(reference) {
      if (reference === CIPHER_CONFIG.encryptionKeySecretRef)
        return Buffer.from(KEY_MATERIAL);
      throw new Error(`no secret ${reference}`);
    },
  };
}

/** The listener contract of the auth module, with a counter of its calls. */
function confirmationListener() {
  const listeners = [];
  return {
    registered: 0,
    confirmedCalls: 0,
    register(listener) {
      this.registered += 1;
      listeners.push(listener);
    },
    confirmed() {
      this.confirmedCalls += 1;
      for (const listener of [...listeners]) listener();
    },
  };
}

function confirmationDatabase({
  candidate = readyCandidate(),
  confirmAnswer = CONFIRM_ANSWER,
  ensure = async () => ({ result: { ready: false, created: [] } }),
} = {}) {
  const calls = [];
  const events = [];
  const connection = {
    async query(text, values = []) {
      calls.push([text, values]);
      if (text.startsWith('SET LOCAL ')) return { rows: [{ result: null }] };
      if (text.includes('cc.read_google_candidate'))
        return { rows: [{ result: candidate }] };
      if (text.includes('cc.confirm_google_customer'))
        return { rows: [{ result: confirmAnswer }] };
      if (text.includes('cc.ensure_system_schedules'))
        return { rows: [await ensure(values, text)] };
      throw new Error(`Unexpected statement: ${text}`);
    },
  };
  return {
    calls,
    events,
    connection,
    transaction: async (run) => {
      events.push('begin');
      try {
        const value = await run(connection);
        events.push('commit');
        return value;
      } catch (error) {
        events.push('rollback');
        throw error;
      }
    },
  };
}

const scheduleRow = (overrides = {}) => ({
  scheduleId: '11111111-1111-4111-8111-111111111111',
  frequency: 'daily',
  weekdays: null,
  weekInterval: null,
  monthEdge: null,
  monthWeekday: null,
  monthWeekdayPosition: null,
  runTime: '02:00',
  timeZone: 'America/New_York',
  startDate: '2026-12-13',
  endDate: null,
  enabled: true,
  pausedReason: null,
  lastSkip: null,
  createdAt: '2026-12-13T11:00:00.000000+00:00',
  changedAt: '2026-12-13T11:00:00.000000+00:00',
  ...overrides,
});

const seededEntry = (overrides = {}) => ({
  type: 'deviceFullSync',
  customerId: CUSTOMER,
  jobId: '66666666-6666-4666-8666-666666666666',
  displayId: 'REF-001',
  requestedBy: '77777777-7777-4777-8777-777777777777',
  correlationId: '88888888-8888-4888-8888-888888888888',
  batchSize: 500,
  batchConcurrency: 6,
  createdOn: '2026-12-13T11:00:00.000Z',
  schedule: scheduleRow(),
  ...overrides,
});

const ensureStatements = (database) =>
  database.calls.filter(([text]) =>
    text.includes('cc.ensure_system_schedules'),
  );
const confirmStatements = (database) =>
  database.calls.filter(([text]) =>
    text.includes('cc.confirm_google_customer'),
  );

const flush = () => new Promise((resolve) => setImmediate(resolve));

async function waitFor(predicate, message) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await flush();
  }
  throw new Error(message);
}

function buildPair(
  database,
  { listener = confirmationListener(), orchestration, storeFactory } = {},
) {
  const config = configuration();
  const schedules = new JobSchedulesService(
    config,
    database,
    () => NOW,
    orchestration,
    storeFactory,
    undefined,
    listener,
  );
  const connection = new GoogleConnectionService(config, database, listener);
  return { connection, schedules, listener };
}

test('a confirm starts one ensure and resolves before the ensure settles', async () => {
  let releaseEnsure;
  const ensureGate = new Promise((resolve) => {
    releaseEnsure = resolve;
  });
  let ensureStarted = false;
  const database = confirmationDatabase({
    ensure: async () => {
      ensureStarted = true;
      await ensureGate;
      return { result: { ready: false, created: [] } };
    },
  });
  const { connection } = buildPair(database);
  let answer;
  try {
    answer = await connection.confirm(
      session(),
      CANDIDATE,
      CUSTOMER,
      CORRELATION,
    );
    await flush();
    assert.deepEqual(
      answer,
      CONFIRM_ANSWER,
      'The ensure changed the confirm answer.',
    );
    assert.equal(
      ensureStarted,
      true,
      'A confirmed connection does not start the system schedule ensure.',
    );
    assert.equal(
      ensureStatements(database).length,
      1,
      'A confirmed connection must start exactly one system schedule ensure.',
    );
    assert.equal(
      database.events.includes('commit'),
      false,
      'The confirm answer waited for the ensure transaction.',
    );
    releaseEnsure();
    await waitFor(
      () => database.events.includes('commit'),
      'The ensure transaction did not commit.',
    );
  } finally {
    releaseEnsure();
  }
});

test('an ensure fault leaves the confirm answer unchanged', async () => {
  const database = confirmationDatabase({
    ensure: async () => {
      throw new Error('The ensure failed.');
    },
  });
  const { connection } = buildPair(database);
  const messages = [];
  const originalError = console.error;
  console.error = (message) => messages.push(String(message));
  try {
    const answer = await connection.confirm(
      session(),
      CANDIDATE,
      CUSTOMER,
      CORRELATION,
    );
    assert.deepEqual(
      answer,
      CONFIRM_ANSWER,
      'The ensure fault changed the confirm answer.',
    );
    await flush();
    assert.equal(
      ensureStatements(database).length,
      1,
      'A confirmed connection must start exactly one system schedule ensure.',
    );
    await waitFor(
      () => messages.length > 0,
      'The ensure fault did not log its cause.',
    );
    assert.deepEqual(messages, [
      'System schedule ensure failed cause=ServiceUnavailableException',
    ]);
  } finally {
    console.error = originalError;
  }
});

test('a refused confirm starts no ensure', async () => {
  const database = confirmationDatabase({
    candidate: readyCandidate({ status: 'failed' }),
  });
  const { connection, listener } = buildPair(database);
  await assert.rejects(
    connection.confirm(session(), CANDIDATE, CUSTOMER, CORRELATION),
    (error) => {
      assert.equal(error.getStatus(), 409);
      assert.deepEqual(error.getResponse(), { reason: 'candidate-changed' });
      return true;
    },
  );
  await flush();
  assert.equal(
    listener.confirmedCalls,
    0,
    'A refused confirm notified the connection listener.',
  );
  assert.equal(
    listener.registered,
    1,
    'The job schedule service did not register with the connection listener.',
  );
  assert.equal(
    ensureStatements(database).length,
    0,
    'A refused confirm started a system schedule ensure.',
  );
  assert.equal(
    confirmStatements(database).length,
    0,
    'A refused confirm called cc.confirm_google_customer.',
  );
});

test('a second ensure call writes no second job, schedule, or flow', async () => {
  const first = seededEntry({
    schedule: scheduleRow({
      scheduleId: '99999999-9999-4999-8999-999999999999',
    }),
  });
  const second = seededEntry({
    type: 'userFullSync',
    jobId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    displayId: 'REF-002',
    correlationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    schedule: scheduleRow({
      scheduleId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      runTime: '03:00',
    }),
  });
  let ensureCalls = 0;
  const database = confirmationDatabase({
    ensure: async () => {
      ensureCalls += 1;
      return {
        result: {
          ready: true,
          created: ensureCalls === 1 ? [first, second] : [],
        },
      };
    },
  });
  const orchestrationCalls = [];
  const writtenFiles = [];
  const orchestration = {
    deployJobFlows: async (limit) => {
      orchestrationCalls.push(['deployJobFlows', limit]);
    },
    deployDetailExpiryFlow: async () => {
      orchestrationCalls.push(['deployDetailExpiryFlow']);
    },
    putScheduleFlow: async (id, document) => {
      orchestrationCalls.push(['putScheduleFlow', id, document]);
    },
    deleteScheduleFlow: async (id) => {
      orchestrationCalls.push(['deleteScheduleFlow', id]);
    },
    scheduleFlowMatches: async () => true,
  };
  const storeFactory = async () => ({
    writeJson: async (path, value) => {
      writtenFiles.push([path, value]);
    },
  });
  const { connection, schedules } = buildPair(database, {
    orchestration,
    storeFactory,
  });
  const answer = await connection.confirm(
    session(),
    CANDIDATE,
    CUSTOMER,
    CORRELATION,
  );
  assert.deepEqual(answer, CONFIRM_ANSWER);
  await flush();
  assert.equal(
    ensureStatements(database).length,
    1,
    'A confirmed connection must start exactly one system schedule ensure.',
  );
  assert.equal(writtenFiles.length, 2);
  assert.deepEqual(
    orchestrationCalls.map(([name]) => name),
    ['deployJobFlows', 'putScheduleFlow', 'deployJobFlows', 'putScheduleFlow'],
  );

  await schedules.ensureSystemSchedules();
  assert.equal(ensureStatements(database).length, 2);
  assert.equal(
    writtenFiles.length,
    2,
    'A second ensure wrote a second jobConfig.',
  );
  assert.equal(
    orchestrationCalls.length,
    4,
    'A second ensure uploaded a second flow.',
  );
  assert.deepEqual(database.events, ['begin', 'commit', 'begin', 'commit']);
});
