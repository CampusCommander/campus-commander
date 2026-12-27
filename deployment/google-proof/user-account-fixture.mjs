/**
 * The fake Directory of the live account checks, and one run of a check against it.
 * It answers every request without network. It applies a write, loses an answer, or throws at a
 * chosen write, and the tests then read the account that the check leaves behind.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { JWT, OAuth2Client } from 'google-auth-library';
import '../../libs/application-contracts/test-register.mjs';

const { CATEGORY, DIRECTORY, UNKNOWN_UNIT, stopOnSignals } = await import(
  './user-account-live.mjs'
);
const { sentRequest } = await import('./user-signout-live.mjs');
const { buildMultipartBody } = await import(
  '../../libs/google-connection/src/lib/batch.ts'
);

export const BASE_URL = 'https://directory.fixture.invalid/admin/directory/v1';
export const TEST_USER = 'sandbox-user@real-tenant.test';
/** The local part differs from the placeholder, so a sanitizer that forgets the subject shows. */
export const SUBJECT = 'real-owner@real-tenant.test';
export const CLIENT_ID = '987654321098765432109';
export const FIRST_UNIT = '/Real Staff';
export const OTHER_UNIT = '/Real Staff/Real Library';
export const ACCOUNT = Object.freeze({
  id: 'real-user-id',
  customerId: 'C0REALTENANT',
  etag: 'etag-0',
  primaryEmail: TEST_USER,
  aliases: ['sandbox-alias@real-tenant.test'],
  name: { givenName: 'Realname', familyName: 'Realperson' },
  isAdmin: false,
  isDelegatedAdmin: false,
  suspended: false,
  archived: false,
  changePasswordAtNextLogin: false,
  orgUnitPath: FIRST_UNIT,
});
export const target = {
  baseUrl: BASE_URL,
  testUser: TEST_USER,
  subject: SUBJECT,
};
/** The immutable ID and an alias of the delegated subject. No script learns them. */
export const SUBJECT_ID = 'real-owner-id';
export const SUBJECT_ALIAS = 'real-alias@real-tenant.test';
/** Each key that names, or that Google can read as, another person than the test user. */
export const OTHER_PEOPLE = [
  SUBJECT,
  SUBJECT.toUpperCase(),
  'Real-Owner@Real-Tenant.test',
  SUBJECT_ID,
  SUBJECT_ID.toUpperCase(),
  SUBJECT_ALIAS,
  SUBJECT_ALIAS.toUpperCase(),
  'second-user-id',
  'second@real-tenant.test',
  ACCOUNT.id.toUpperCase(),
  `${ACCOUNT.id}/../${SUBJECT_ID}`,
  `../users/${SUBJECT_ID}`,
  `${ACCOUNT.id}%2F..%2F${SUBJECT_ID}`,
  `${ACCOUNT.id},${SUBJECT_ID}`,
  `${ACCOUNT.id};${SUBJECT_ID}`,
  '%72eal-owner-id',
  'me',
  '',
];

/** The body fields that the first two checks never send. */
export const FORBIDDEN_FIELDS = [
  'password',
  'hashFunction',
  'changePasswordAtNextLogin',
  'recoveryEmail',
  'recoveryPhone',
];

/** Each account that forbids every write, with the reason of the stop. */
export const REFUSED_ACCOUNTS = [
  ['user-is-delegated-subject', { primaryEmail: SUBJECT.toUpperCase() }],
  ['user-is-delegated-subject', { aliases: [SUBJECT] }],
  ['user-is-delegated-subject', { nonEditableAliases: [SUBJECT] }],
  // Google also finds a user by an alias. The address of the argument then names another user.
  [
    'user-has-another-address',
    { primaryEmail: 'other@real-tenant.test', aliases: [TEST_USER] },
  ],
  ['user-is-administrator', { isAdmin: true }],
  ['user-is-administrator', { isDelegatedAdmin: true }],
  ['user-is-suspended', { suspended: true }],
  ['user-is-archived', { archived: true }],
  // A missing field proves nothing, so it never admits the user.
  ...[
    'id',
    'primaryEmail',
    'orgUnitPath',
    'isAdmin',
    'isDelegatedAdmin',
    'suspended',
    'archived',
  ].map((name) => ['account-read-incomplete', { [name]: undefined }]),
];

export const clone = (value) =>
  value === undefined ? undefined : JSON.parse(JSON.stringify(value));
export const httpError = (status, reason, retryAfter) =>
  Object.assign(new Error(`HTTP ${status}`), {
    response: {
      status,
      data: { error: { errors: [{ reason }] } },
      headers: new Headers(retryAfter && { 'retry-after': retryAfter }),
    },
  });
const lostAnswer = () =>
  Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
/** A fault that escapes the request helper of check L4, because its `response` getter throws. */
export const thrownFault = () =>
  Object.defineProperty(new Error('broken'), 'response', {
    get() {
      throw lostAnswer();
    },
  });

/**
 * A fake Directory with its own clock. `fault(number, call)` names the fault of a write:
 * `lost` and `thrown` apply the write and lose its answer, `late` applies it `lateMs` after the
 * answer is lost, `dropped` loses the request, `ignored` confirms a change that it never stores,
 * `hang` never answers, and a number refuses the write with that status and with `reason`. A list
 * of a status, a reason, and a Retry-After value does the same with its own values.
 * `readFault(call, written, now)` fails a read, also with a list or with `lost`. `lagMs` delays each
 * read, `delayMs(number, call)` delays the reads of one write, `view(user, written, now)` changes
 * what a read shows, `staleUser` always reads the account before the run, and `sameEtag` gives an
 * answer the etag of the reads. The test user has two keys, its ID and its address. Another key
 * answers 404, unless `otherUsers` names it. `holdsRole` gives the test user an administrator role.
 * The account refuses a password outside 8 to 100 characters, unless `takesShort` is true. `state()`
 * names the password that the account holds, and no answer does.
 * `model` replaces the one account by another store.
 */
export function createDirectory(options = {}) {
  const units = options.units ?? ['/', FIRST_UNIT, OTHER_UNIT];
  const pages = options.pages ?? [[FIRST_UNIT, '/'], [], [OTHER_UNIT]];
  const calls = [];
  const writes = [];
  const late = [];
  let sleeps = 0;
  let now = 0;
  let open = 0;
  let mostOpen = 0;
  let state = {
    user: { ...clone(ACCOUNT), ...options.account },
    category: options.category === true,
    held: null,
  };
  const history = [{ at: -Infinity, state }];
  const commit = (change, delay = 0) => {
    state = { ...state, ...change };
    history.push({ at: now + delay, state });
  };
  const visible = () =>
    history.findLast((entry) => entry.at <= now - (options.lagMs ?? 0)).state;
  const requireUser = (key) => {
    const known = [ACCOUNT.id, TEST_USER, ...(options.otherUsers ?? [])];
    if (!known.includes(decodeURIComponent(key)))
      throw httpError(404, 'notFound');
  };
  const userKeyOf = (path) => /\/users\/([^/]+)/.exec(path)?.[1];

  const applyUser = ({ method, data }, fault, delay) => {
    const user = clone(state.user);
    const held = data.password ?? state.held;
    const isLong = held === null || (held.length >= 8 && held.length <= 100);
    if (!isLong && !options.takesShort) throw httpError(400, 'invalid');
    if ('changePasswordAtNextLogin' in data)
      user.changePasswordAtNextLogin = data.changePasswordAtNextLogin;
    if ('suspended' in data) {
      user.suspended = data.suspended;
      user.suspensionReason = data.suspended ? 'ADMIN' : undefined;
    }
    if ('orgUnitPath' in data && !units.includes(data.orgUnitPath)) {
      if (options.keepsStatus) commit({ user });
      throw httpError(400, 'invalid');
    }
    user.orgUnitPath = data.orgUnitPath ?? user.orgUnitPath;
    if ('customSchemas' in data) {
      if (!state.category) throw httpError(400, 'invalid');
      const values = { ...user.customSchemas?.[CATEGORY] };
      for (const [name, value] of Object.entries(data.customSchemas[CATEGORY]))
        if (value !== null) values[name] = value;
        // A PATCH keeps a value that the body names with null (L3). A PUT clears it (L4).
        else if (method === 'PUT') delete values[name];
      user.customSchemas = Object.keys(values).length
        ? { [CATEGORY]: values }
        : undefined;
    }
    // A write that repeats the stored state keeps the etag.
    if (!isDeepStrictEqual(clone(user), clone(state.user)))
      user.etag = `etag-${writes.length}`;
    if (fault !== 'ignored') commit({ user, held }, delay);
    const answer = clone(user);
    // The live run showed it: an answer and a read of one state hold different etags.
    if (!options.sameEtag) answer.etag = `answer-${answer.etag}`;
    return { status: 200, data: answer };
  };

  const applyAccount = (call, fault, delay) => {
    const { method, path, data } = call;
    if (userKeyOf(path)) requireUser(userKeyOf(path));
    if (path.endsWith('/signOut')) return { status: 204, data: undefined };
    if (method === 'PATCH' || method === 'PUT')
      return applyUser(call, fault, delay);
    const present = method === 'POST';
    if (state.category === present)
      throw present
        ? httpError(412, 'conditionNotMet')
        : httpError(404, 'notFound');
    // Google drops the values of a deleted category (check L4).
    commit(
      { category: present, user: { ...state.user, customSchemas: undefined } },
      delay,
    );
    return present ? { status: 200, data } : { status: 204, data: undefined };
  };

  const readAccount = ({ path, params }) => {
    const seen = visible();
    if (path.endsWith('/orgunits')) {
      if (params.type !== 'all_including_parent')
        throw httpError(400, 'invalid');
      return {
        organizationUnits: units.map((orgUnitPath) => ({
          orgUnitId: `id:${orgUnitPath}`,
          orgUnitPath,
          ...(orgUnitPath === '/' ? {} : { parentOrgUnitId: 'id:/' }),
        })),
      };
    }
    if (path.endsWith('/users')) {
      const page = Number(params.pageToken ?? 0);
      return {
        users: pages[page].length
          ? pages[page].map((orgUnitPath) => ({ orgUnitPath }))
          : undefined,
        nextPageToken: pages[page + 1] ? String(page + 1) : undefined,
      };
    }
    if (path.includes('/schemas/')) {
      if (!seen.category) throw httpError(404, 'notFound');
      return { schemaName: CATEGORY };
    }
    if (path.endsWith('/roleassignments')) {
      const { userKey = SUBJECT } = params;
      if (userKey !== SUBJECT) requireUser(userKey);
      const holds = userKey === SUBJECT || options.holdsRole;
      return {
        kind: 'admin#directory#roleAssignments',
        etag: 'real-role-etag',
        items: holds
          ? [
              {
                roleId: 'real-role-id',
                assignedTo: userKey === SUBJECT ? SUBJECT_ID : ACCOUNT.id,
                assigneeType: 'user',
              },
            ]
          : undefined,
      };
    }
    requireUser(userKeyOf(path));
    const stored = options.staleUser ? history[0].state.user : seen.user;
    const seenUser = options.view?.(stored, writes.length, now) ?? stored;
    const masked = params.fields?.split(',') ?? Object.keys(seenUser);
    return Object.fromEntries(masked.map((name) => [name, seenUser[name]]));
  };

  const { apply, read } = options.model?.(() => now) ?? {
    apply: applyAccount,
    read: readAccount,
  };
  /** Apply a write whose answer is lost. The check does not see a refusal of it. */
  const applyUnseen = (call, delay) => {
    try {
      apply(call, undefined, delay);
    } catch {
      // The refusal changes nothing.
    }
  };

  const request = async (scope, { method, url, data, params = {} }) => {
    open += 1;
    mostOpen = Math.max(mostOpen, open);
    // One turn of the event loop, so a signal of the process can arrive in a request.
    await new Promise((resolve) => setImmediate(resolve));
    open -= 1;
    const { pathname: path, searchParams } = new URL(url);
    const query = { ...Object.fromEntries(searchParams), ...params };
    const call = {
      scope,
      method,
      url,
      path,
      data: clone(data),
      params: query,
      now,
    };
    calls.push(call);
    if (method === 'GET') {
      const failed = options.readFault?.(call, writes.length, now);
      const [status, reason = 'readFault'] = [failed].flat();
      if (status === 'lost') throw lostAnswer();
      if (status) throw httpError(status, reason);
      return { status: 200, data: clone(read(call)) };
    }
    const number = writes.push(call);
    options.onWrite?.(number, call);
    const fault = options.fault?.(number, call);
    if (fault === 'hang') return new Promise(() => undefined);
    if (fault === 'late')
      late.push({ at: now + (options.lateMs ?? 5000), call });
    if (fault === 'late' || fault === 'dropped') throw lostAnswer();
    const [status, reason = options.reason ?? 'writeFault', retryAfter] = [
      fault,
    ].flat();
    if (Number.isInteger(status)) throw httpError(status, reason, retryAfter);
    const lose = { lost: lostAnswer, thrown: thrownFault }[fault];
    if (lose === undefined)
      return apply(call, fault, options.delayMs?.(number, call));
    applyUnseen(call);
    throw lose();
  };

  return {
    request,
    calls,
    writes,
    clock: () => now,
    sleep: async (ms) => {
      now += ms;
      sleeps += 1;
      options.onSleep?.(sleeps, now);
      // A late write lands at its own time, also in the middle of a long wait.
      while (late[0]?.at <= now) {
        const { at, call } = late.shift();
        applyUnseen(call, at - now);
      }
    },
    /** A write that is still on its way lands after the run. */
    settle: () => {
      while (late.length) applyUnseen(late.shift().call);
    },
    state: () => clone(state),
    /** The largest count of requests that were open at the same time. */
    mostOpen: () => mostOpen,
  };
}

/**
 * Answer each Google client of this process without network: the clients of a check, and the
 * clients that a function of the app creates. `answer(scope, options)` gets each request. Each
 * token names its scope. The returned function ends the double.
 */
export function mockGoogle(t, answer) {
  const mocks = [
    t.mock.method(JWT.prototype, 'getAccessToken', async function () {
      return { token: this.scopes[0] };
    }),
    t.mock.method(JWT.prototype, 'getTokenInfo', async (token) => ({
      scopes: [token],
      expiry_date: Date.now() + 3_500_000,
    })),
    t.mock.method(OAuth2Client.prototype, 'request', async function (options) {
      return await answer(this.credentials.access_token, options);
    }),
  ];
  return () => mocks.forEach(({ mock }) => mock.restore());
}

const BATCH_URL = 'https://www.googleapis.com/batch/admin/directory_v1';
const BOUNDARY = 'batch_00000000-0000-4000-8000-000000000000';

/** The batch options that the app builds for these parts. */
export const batchOf = (parts, boundary = BOUNDARY) => ({
  url: BATCH_URL,
  method: 'POST',
  headers: { 'content-type': `multipart/mixed; boundary=${boundary}` },
  body: buildMultipartBody(
    parts.map(({ contentId = 'cc-1', ...request }) => ({ contentId, request })),
    boundary,
  ),
  responseType: 'text',
});

/** A request as the script sends it, and as a part of a batch of the app. */
export const bothForms = ({ method, url, data }) => [
  { method, url, data },
  batchOf([
    { method, path: url.slice(new URL(url).origin.length), body: data },
  ]),
];

/** An answer of the batch endpoint with one part. */
export const reply = (status, body) => ({
  status: 200,
  headers: new Headers({ 'content-type': 'multipart/mixed; boundary=reply' }),
  data: [
    '--reply',
    'Content-Type: application/http',
    'Content-ID: <response-cc-1>',
    '',
    `HTTP/1.1 ${status} Fixture`,
    'X-Fixture: real-header-value',
    '',
    body === undefined ? '' : JSON.stringify(body),
    '--reply--',
    '',
  ].join('\r\n'),
});
export const googleError = (reason) => ({ error: { errors: [{ reason }] } });

/** Answer the clients of the script and of the app from one fake Directory. */
const googleOf = (directory) => async (scope, options) => {
  const answer = directory.request(scope, sentRequest(options));
  if (options.url !== BATCH_URL) return await answer;
  try {
    const { status, data } = await answer;
    return reply(status, data);
  } catch (error) {
    if (!error.response) throw error;
    return reply(error.response.status, error.response.data);
  }
};

/**
 * Connect each Google client of the script and of the app to the fake, and return the options of
 * the run with the function that ends it. `answers(options, next)` can replace an answer.
 */
export function connectApp(t, directory, answers = (_options, next) => next()) {
  const google = googleOf(directory);
  const end = mockGoogle(t, (scope, options) =>
    answers(options, () => google(scope, options)),
  );
  return { end, run: { baseUrl: DIRECTORY, clientFor: undefined } };
}

/** One run of a check whose requests also leave through the functions of the app. */
export async function runApp(t, check, options = {}) {
  let connected;
  const result = await runAgainstFake(t, check, {
    ...options,
    run: (directory) => {
      connected = connectApp(t, directory, options.answers);
      return { ...connected.run, ...options.run };
    },
  });
  connected.end();
  return result;
}

/** The options that connect a check to the fake. */
export function connect(directory, options = {}) {
  return {
    testUser: TEST_USER,
    baseUrl: BASE_URL,
    clientFor: async (scope) => ({
      request: (request) => directory.request(scope, request),
    }),
    clock: directory.clock,
    sleep: directory.sleep,
    // The request limits use a real timer. A slow machine never reaches these values.
    stepTimeoutMs: 600_000,
    cleanupTimeoutMs: 600_000,
    ...options,
  };
}

/** One run of a check. `check` is the `runCheck` or the `runRepeat` of a script. */
export async function runAgainstFake(t, check, options = {}) {
  const directory = createDirectory(options);
  const dir = await mkdtemp(join(tmpdir(), 'cc-user-account-live-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const warnings = [];
  const run = connect(directory, {
    output: join(dir, 'evidence.json'),
    warn: (line) => warnings.push(line),
    ...(typeof options.run === 'function'
      ? options.run(directory)
      : options.run),
  });
  const serviceAccount = {
    client_id: CLIENT_ID,
    client_email: 'proof@example.iam.gserviceaccount.com',
    private_key: 'fixture',
  };
  const evidence = await check({ subject: SUBJECT, serviceAccount }, run);
  const text = await readFile(run.output, 'utf8');
  const written = JSON.parse(text);
  directory.settle();
  return { evidence, text, written, directory, warnings };
}

/** Each run that stops before the first write, with its reason and its options. */
export const stoppedRuns = () => {
  const failing = (part, status) => ({
    readFault: (call) => call.path.includes(part) && status,
  });
  const refusedClient = async () => {
    throw new Error('scope-mismatch');
  };
  const events = new EventEmitter();
  const stopSignal = stopOnSignals(events);
  events.emit('SIGTERM');
  return [
    ...REFUSED_ACCOUNTS.map(([code, account]) => [code, { account }]),
    ['user-is-delegated-subject', { run: { testUser: SUBJECT } }],
    ['user-is-delegated-subject', { run: { testUser: SUBJECT.toUpperCase() } }],
    ['user-not-found', failing('/users/', 404)],
    ['account-read-failed', failing('/users/', 500)],
    ['org-units-read-failed', failing('/orgunits', 500)],
    // The first missing right, conflict, or limit ends the setup too.
    ...[403, 412, 429].flatMap((status) =>
      ['/orgunits', '/users/', '/schemas/'].map((part) => [
        `http-${status}`,
        failing(part, status),
      ]),
    ),
    ['category-exists', { category: true }],
    ['category-read-failed', failing('/schemas/', 500)],
    ['unknown-unit-exists', { units: ['/', UNKNOWN_UNIT.toUpperCase()] }],
    ['client-units-refused', { run: { clientFor: refusedClient } }],
    ['stop-SIGTERM', { run: { stopSignal } }],
  ];
};

/** The names of the process events that `main` listens to. */
const STOP_EVENTS = [
  'SIGINT',
  'SIGTERM',
  'SIGHUP',
  'uncaughtException',
  'unhandledRejection',
];

/** One run of the command line of a check in this process, with a key file of its own. */
export async function runCommand(t, main, check, options = {}) {
  const directory = createDirectory(options);
  const dir = await mkdtemp(join(tmpdir(), 'cc-user-account-live-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const keyFile = join(dir, 'key.json');
  await writeFile(
    keyFile,
    JSON.stringify({
      type: 'service_account',
      client_id: CLIENT_ID,
      client_email: 'proof@example.iam.gserviceaccount.com',
      private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      private_key_id: 'fixture-key',
      token_uri: 'https://oauth2.googleapis.com/token',
    }),
  );
  const log = t.mock.method(console, 'log', () => undefined);
  const before = STOP_EVENTS.map((name) => process.listeners(name));
  try {
    await main(
      check,
      [keyFile, SUBJECT, CLIENT_ID, TEST_USER],
      connect(directory, {
        output: join(dir, 'evidence.json'),
        ...options.run?.(directory),
      }),
    );
    const logged = log.mock.calls.map((call) => call.arguments[0]);
    const printed = JSON.parse(logged[0]);
    return { directory, logged, printed, exitCode: process.exitCode };
  } finally {
    // The exit code and the listeners of `main` leave with the run.
    process.exitCode = undefined;
    log.mock.restore();
    for (const [index, name] of STOP_EVENTS.entries())
      for (const listener of process.listeners(name))
        if (!before[index].includes(listener)) process.off(name, listener);
  }
}

/** The user is active, in the first unit, and without a value or a forced password change. */
export function assertRestored({ evidence, directory, warnings }, label) {
  const { user, category } = directory.state();
  assert.equal(user.suspended, false, `${label}: active`);
  assert.equal(user.orgUnitPath, FIRST_UNIT, `${label}: the first unit`);
  assert.equal(user.changePasswordAtNextLogin, false, `${label}: password`);
  assert.equal(user.customSchemas, undefined, `${label}: no value`);
  assert.equal(category, false, `${label}: no category`);
  assert.equal(evidence.restored, true, `${label}: proven`);
  assert.deepEqual(warnings, [], label);
}
