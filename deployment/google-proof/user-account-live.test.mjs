/**
 * Unit tests of the live account check.
 * A fake Directory transport answers every request, so each test runs without network. It
 * applies a write, loses an answer, or throws at a chosen write, and the tests then read the
 * account that the check leaves behind.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import '../../libs/application-contracts/test-register.mjs';

const {
  ATTRIBUTES,
  CATEGORY,
  ORG_UNIT_PARAMS,
  SCOPES,
  UNKNOWN_UNIT,
  accountRefusal,
  comparePaths,
  holdsState,
  requireRequest,
  runCheck,
  sanitize,
  send,
  stopOnSignals,
  usage,
} = await import('./user-account-live.mjs');

const BASE_URL = 'https://directory.fixture.invalid/admin/directory/v1';
const TEST_USER = 'sandbox-user@real-tenant.test';
const SUBJECT = 'admin@real-tenant.test';
const CLIENT_ID = '987654321098765432109';
const FIRST_UNIT = '/Real Staff';
const OTHER_UNIT = '/Real Staff/Real Library';
const ACCOUNT = Object.freeze({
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
  orgUnitPath: FIRST_UNIT,
});
const target = { baseUrl: BASE_URL, testUser: TEST_USER, subject: SUBJECT };
const userPath = `${BASE_URL}/users/${encodeURIComponent(TEST_USER)}`;
const schemas = `${BASE_URL}/customer/my_customer/schemas`;

const clone = (value) =>
  value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const httpError = (status, reason) =>
  Object.assign(new Error(`HTTP ${status}`), {
    response: { status, data: { error: { errors: [{ reason }] } } },
  });
const lostAnswer = () =>
  Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
/** A fault that escapes the request helper of check L4, because its `response` getter throws. */
const thrownFault = () =>
  Object.defineProperty(new Error('broken'), 'response', {
    get() {
      throw lostAnswer();
    },
  });

/**
 * A fake Directory with its own clock. `fault(number, call)` names the fault of a write:
 * `lost` and `thrown` apply the write and lose its answer, `late` applies it 5 seconds after the
 * answer is lost, `dropped` loses the request, `hang` never answers, and a number refuses the
 * write with that status. `readFault(call, written)` fails a read, `lagMs` delays each read, and
 * `staleUser` always reads the account before the run.
 */
function createDirectory(options = {}) {
  const units = options.units ?? ['/', FIRST_UNIT, OTHER_UNIT];
  const pages = options.pages ?? [[FIRST_UNIT, '/'], [], [OTHER_UNIT]];
  const calls = [];
  const writes = [];
  const late = [];
  let sleeps = 0;
  let now = 0;
  let state = {
    user: { ...clone(ACCOUNT), ...options.account },
    category: options.category === true,
  };
  const history = [{ at: -Infinity, state }];
  const commit = (change) => {
    state = { ...state, ...change };
    history.push({ at: now, state });
  };
  const visible = () =>
    history.findLast((entry) => entry.at <= now - (options.lagMs ?? 0)).state;

  const applyUser = (method, data) => {
    const user = clone(state.user);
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
    user.etag = `etag-${writes.length}`;
    commit({ user });
    return { status: 200, data: clone(user) };
  };

  const apply = ({ method, data }) => {
    if (method === 'PATCH' || method === 'PUT') return applyUser(method, data);
    const present = method === 'POST';
    if (state.category === present)
      throw present
        ? httpError(412, 'conditionNotMet')
        : httpError(404, 'notFound');
    // Google drops the values of a deleted category (check L4).
    commit({
      category: present,
      user: { ...state.user, customSchemas: undefined },
    });
    return present ? { status: 200, data } : { status: 204, data: undefined };
  };
  /** Apply a write whose answer is lost. The check does not see a refusal of it. */
  const applyUnseen = (call) => {
    try {
      apply(call);
    } catch {
      // The refusal changes nothing.
    }
  };

  const read = ({ path, params }) => {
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
    const seenUser = options.staleUser ? history[0].state.user : seen.user;
    const masked = params.fields?.split(',') ?? Object.keys(seenUser);
    return Object.fromEntries(masked.map((name) => [name, seenUser[name]]));
  };

  const request = async (scope, { method, url, data, params = {} }) => {
    // One turn of the event loop, so a signal of the process can arrive in a request.
    await new Promise((resolve) => setImmediate(resolve));
    const path = new URL(url).pathname;
    const call = { scope, method, path, data: clone(data), params };
    calls.push(call);
    if (method === 'GET') {
      const status = options.readFault?.(call, writes.length);
      if (status) throw httpError(status, 'readFault');
      return { status: 200, data: clone(read(call)) };
    }
    const number = writes.push(call);
    options.onWrite?.(number, call);
    const fault = options.fault?.(number, call);
    if (fault === 'hang') return new Promise(() => undefined);
    if (fault === 'late') late.push({ at: now + 5000, call });
    if (fault === 'late' || fault === 'dropped') throw lostAnswer();
    if (Number.isInteger(fault)) throw httpError(fault, 'writeFault');
    const lose = { lost: lostAnswer, thrown: thrownFault }[fault];
    if (lose === undefined) return apply(call);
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
      options.onSleep?.(sleeps);
      while (late[0]?.at <= now) applyUnseen(late.shift().call);
    },
    /** A write that is still on its way lands after the run. */
    settle: () => {
      while (late.length) applyUnseen(late.shift().call);
    },
    state: () => clone(state),
  };
}

async function run(t, options = {}) {
  const directory = createDirectory(options);
  const dir = await mkdtemp(join(tmpdir(), 'cc-user-account-live-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const output = join(dir, 'evidence.json');
  const warnings = [];
  const evidence = await runCheck(
    { subject: SUBJECT, serviceAccount: { client_id: CLIENT_ID } },
    {
      testUser: TEST_USER,
      output,
      baseUrl: BASE_URL,
      clientFor: async (scope) => ({
        request: (request) => directory.request(scope, request),
      }),
      clock: directory.clock,
      sleep: directory.sleep,
      // The request limits use a real timer. A slow machine never reaches these values.
      stepTimeoutMs: 600_000,
      cleanupTimeoutMs: 600_000,
      warn: (line) => warnings.push(line),
      ...options.run,
    },
  );
  const written = JSON.parse(await readFile(output, 'utf8'));
  directory.settle();
  return { evidence, written, directory, warnings };
}

/** The user is active, in the first unit, and without a value. The category is gone. */
function assertRestored({ evidence, directory, warnings }, label) {
  const { user, category } = directory.state();
  assert.equal(user.suspended, false, `${label}: active`);
  assert.equal(user.orgUnitPath, FIRST_UNIT, `${label}: the first unit`);
  assert.equal(user.customSchemas, undefined, `${label}: no value`);
  assert.equal(category, false, `${label}: no category`);
  assert.equal(evidence.restored, true, `${label}: proven`);
  assert.deepEqual(warnings, [], label);
}

/** The body fields that this check never sends. The keys stay computed. */
const FORBIDDEN_FIELDS = [
  'password',
  'hashFunction',
  'changePasswordAtNextLogin',
  'recoveryEmail',
  'recoveryPhone',
];

test('a user body with a password or a recovery field leaves no request', async () => {
  const sent = [];
  const client = { request: async (request) => sent.push(request) };
  for (const method of ['PATCH', 'PUT'])
    for (const name of FORBIDDEN_FIELDS)
      for (const data of [
        { [name]: 'x' },
        { suspended: true, [name]: 'x' },
        { customSchemas: { [CATEGORY]: { One: 'x', [name]: 'x' } } },
      ])
        await assert.rejects(
          send(client, { method, url: userPath, data }, target, 50),
          { code: 'request-refused' },
          `${method} ${Object.keys(data)}`,
        );
  assert.deepEqual(sent, []);
});

test('the user guard admits writes to the test user only', () => {
  const data = { suspended: true };
  for (const method of ['PATCH', 'PUT'])
    requireRequest({ method, url: userPath, data }, target);
  for (const request of [
    { method: 'PATCH', url: `${BASE_URL}/users/other%40real-tenant.test` },
    { method: 'PUT', url: `${BASE_URL}/users/${encodeURIComponent(SUBJECT)}` },
    { method: 'PATCH', url: `${userPath}/aliases` },
    { method: 'POST', url: `${userPath}/makeAdmin` },
    { method: 'POST', url: `${BASE_URL}/users` },
    { method: 'DELETE', url: userPath },
    { method: 'PATCH', url: `${BASE_URL}/groups/group-1` },
    { method: 'POST', url: `${BASE_URL}/customer/my_customer/orgunits` },
    { method: 'GET', url: `${BASE_URL}/users/other%40real-tenant.test` },
  ])
    assert.throws(
      () => requireRequest({ ...request, data }, target),
      { code: 'request-refused' },
      `${request.method} ${request.url}`,
    );
  // The delegated subject takes no write, also when it is the user of the argument.
  const own = { ...target, testUser: SUBJECT.toUpperCase() };
  const url = `${BASE_URL}/users/${encodeURIComponent(own.testUser)}`;
  assert.throws(() => requireRequest({ method: 'PATCH', url, data }, own), {
    code: 'request-refused',
  });
});

test('the category guard admits the category CcLiveAccount only', () => {
  const named = (schemaName) => ({
    method: 'POST',
    url: schemas,
    data: { schemaName },
  });
  const values = (customSchemas) => ({
    method: 'PATCH',
    url: userPath,
    data: { customSchemas },
  });
  requireRequest(named(CATEGORY), target);
  requireRequest({ method: 'DELETE', url: `${schemas}/${CATEGORY}` }, target);
  requireRequest(values({ [CATEGORY]: { One: null } }), target);
  for (const request of [
    named('CcOther'),
    named(undefined),
    { method: 'DELETE', url: `${schemas}/CcOther` },
    { method: 'PUT', url: `${schemas}/${CATEGORY}`, data: {} },
    { method: 'DELETE', url: schemas },
    values({ CcOther: { One: 'x' } }),
    values({ [CATEGORY]: { One: 'x' }, CcOther: { One: 'x' } }),
    values({ [CATEGORY]: { Other: 'x' } }),
    values({}),
    values(null),
  ])
    assert.throws(() => requireRequest(request, target), {
      code: 'request-refused',
    });
  assert.deepEqual(ATTRIBUTES, ['One', 'Two']);
});

test('one request ends at its own time limit and turns each fault into a result', async () => {
  const request = { method: 'GET', url: userPath };
  const hang = { request: () => new Promise(() => undefined) };
  assert.deepEqual(await send(hang, request, target, 10), {
    httpStatus: null,
    errorReason: 'timeout',
  });
  // The `response` getter throws, so the fault escapes the request helper of check L4.
  const thrower = { request: () => Promise.reject(thrownFault()) };
  assert.deepEqual(await send(thrower, request, target, 1000), {
    httpStatus: null,
    errorReason: 'ECONNRESET',
  });
});

/** Each account that forbids every write, with the reason of the stop. */
const REFUSED_ACCOUNTS = [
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

test('each protected or incomplete account forbids every write', () => {
  const read = (body) => ({ httpStatus: 200, body });
  assert.equal(accountRefusal(read(ACCOUNT), target), null);
  const upper = { ...ACCOUNT, primaryEmail: TEST_USER.toUpperCase() };
  assert.equal(accountRefusal(read(upper), target), null);
  for (const [reason, change] of REFUSED_ACCOUNTS)
    assert.equal(
      accountRefusal(read({ ...ACCOUNT, ...change }), target),
      reason,
      JSON.stringify(change),
    );
  assert.equal(
    accountRefusal({ httpStatus: 404, errorReason: 'notFound' }, target),
    'user-not-found',
  );
  for (const httpStatus of [null, 403, 500])
    assert.equal(accountRefusal({ httpStatus }, target), 'account-read-failed');
});

test('a user resource holds the new state only when each requested field shows it', () => {
  const data = {
    suspended: true,
    orgUnitPath: OTHER_UNIT,
    customSchemas: { [CATEGORY]: { One: 'new', Two: null } },
  };
  const held = {
    ...ACCOUNT,
    suspended: true,
    orgUnitPath: OTHER_UNIT,
    customSchemas: { [CATEGORY]: { One: 'new' } },
  };
  const yes = { suspended: true, orgUnitPath: true, One: true, Two: true };
  assert.deepEqual(holdsState(held, data), yes);
  assert.deepEqual(holdsState(ACCOUNT, data), {
    suspended: false,
    orgUnitPath: false,
    One: false,
    Two: true,
  });
  assert.deepEqual(
    holdsState({ ...held, orgUnitPath: OTHER_UNIT.toLowerCase() }, data),
    { ...yes, orgUnitPath: 'only without letter case' },
  );
  // An unreadable resource never proves an absent value.
  for (const user of [undefined, null, {}, 'text'])
    assert.ok(
      Object.values(holdsState(user, data)).every((value) => value === false),
    );
});

test('the path comparison counts absent paths and letter case differences', () => {
  const units = ['/', '/Staff', '/Staff/Library'];
  assert.deepEqual(comparePaths(['/', '/Staff', '/Staff'], units), {
    distinctPaths: 2,
    withoutUnit: 0,
    onlyWithoutLetterCase: 0,
  });
  // The second count is a part of the first, as in the checks L2 and L3 of the OU design.
  assert.deepEqual(comparePaths(['/staff', '/Gone', '/Staff'], units), {
    distinctPaths: 3,
    withoutUnit: 2,
    onlyWithoutLetterCase: 1,
  });
});

test('the sanitizer leaves no tenant value', () => {
  const identifiers = [
    TEST_USER,
    encodeURIComponent(TEST_USER),
    SUBJECT,
    CLIENT_ID,
    ACCOUNT.id,
    ACCOUNT.customerId,
    'other@real-tenant.test',
  ];
  const paths = [FIRST_UNIT, OTHER_UNIT, '/Real "Quoted" Unit'];
  const evidence = {
    list: identifiers,
    text: `before ${identifiers.join(' ')} after`,
    [TEST_USER]: 1,
    units: paths,
    [FIRST_UNIT]: 2,
    count: 3,
    root: '/',
  };
  const safe = sanitize(evidence, {
    subject: SUBJECT,
    testUser: TEST_USER,
    clientId: CLIENT_ID,
    user: ACCOUNT,
    unitPaths: ['/', ...paths],
  });
  const text = JSON.stringify(safe);
  for (const value of [...identifiers, ...paths, 'real-tenant', 'Real'])
    assert.ok(!text.includes(value), `the evidence holds no ${value}`);
  assert.equal(safe.list[0], 'test-user@example.org');
  assert.equal(safe.list[2], 'admin@example.org');
  assert.equal(safe.list[3], '123456789012345678901');
  assert.equal(safe.list[5], 'C0123456');
  assert.equal(safe.count, 3);
  assert.equal(safe.root, '/');
});

const values = (One, Two) => ({ customSchemas: { [CATEGORY]: { One, Two } } });
const unknownUnit = { suspended: true, orgUnitPath: UNKNOWN_UNIT };
const stepOf = (evidence, number) =>
  evidence.steps.find((entry) => entry.step === number);

test('a complete run sends the eight steps, answers each question, and restores the user', async (t) => {
  const result = await run(t, { lagMs: 2000 });
  const { evidence, written, directory } = result;

  assert.equal(evidence.outcome, 'completed');
  assert.equal(evidence.status, 'passed');
  assertRestored(result, 'complete run');
  assert.deepEqual(
    directory.writes.map(({ method, data }) => [method, data]),
    [
      ['POST', directory.writes[0].data],
      ['PATCH', { suspended: true }],
      ['PATCH', { suspended: true }],
      ['PATCH', { suspended: false }],
      ['PATCH', { orgUnitPath: '/' }],
      [
        'PATCH',
        {
          suspended: true,
          orgUnitPath: FIRST_UNIT,
          ...values('first value', 'second value'),
        },
      ],
      [
        'PUT',
        {
          suspended: false,
          orgUnitPath: '/',
          ...values('changed value', null),
        },
      ],
      ['PATCH', unknownUnit],
      ['PUT', unknownUnit],
      // The restore: the status, the unit, the values, and the category.
      ['PATCH', { suspended: false }],
      ['PATCH', { orgUnitPath: FIRST_UNIT }],
      ['PUT', values(null, null)],
      ['DELETE', undefined],
    ],
  );
  assert.deepEqual(
    directory.writes[0].data.fields.map((field) => field.fieldName),
    ATTRIBUTES,
  );

  // Each request carries the one scope of its resource, and only the allowed keys.
  for (const call of directory.calls) {
    const expected = call.path.endsWith('/orgunits')
      ? SCOPES.units
      : call.path.endsWith('/users')
        ? SCOPES.users
        : call.path.includes('/schemas')
          ? SCOPES.schemas
          : SCOPES.user;
    assert.equal(call.scope, expected, `${call.method} ${call.path}`);
    if (call.method === 'PATCH' || call.method === 'PUT')
      for (const name of FORBIDDEN_FIELDS)
        assert.ok(!JSON.stringify(call.data).includes(name));
  }

  const { findings } = evidence;
  assert.equal(findings.orgUnitType.answer, 'HTTP 200');
  assert.equal(findings.orgUnitType.entriesWithoutParent, 1);
  assert.equal(findings.orgUnitType.rootWithoutParent, true);
  assert.equal(findings.userPathsWithoutUnit.answer, 0);
  assert.equal(findings.userPathsWithoutUnit.pages, 3);
  assert.equal(findings.userPathsWithoutUnit.distinctPaths, 3);
  assert.equal(findings.userPathsOnlyWithoutLetterCase.answer, 0);
  assert.equal(findings.suspend.answer, 'yes');
  assert.deepEqual(findings.suspend.suspensionReason, {
    answer: 'ADMIN',
    read: 'ADMIN',
  });
  assert.equal(findings.suspend.shownAfterSeconds, 2);
  assert.equal(findings.suspendAgain.answer, 'HTTP 200');
  assert.equal(findings.reactivate.answer, 'yes');
  assert.deepEqual(findings.reactivate.suspensionReason, {
    answer: null,
    read: null,
  });
  assert.equal(findings.move.answer, 'yes');
  assert.equal(findings.patchThreeKinds.answer, 'yes');
  assert.equal(findings.updateThreeKinds.answer, 'yes');
  assert.equal(findings.updateNull.answer, 'cleared');
  for (const name of ['patchUnknownUnit', 'updateUnknownUnit']) {
    assert.equal(findings[name].answer, 'HTTP 400 invalid');
    assert.equal(findings[name].statusChanged, false);
    assert.equal(findings[name].unitChanged, false);
  }
  assert.equal(findings.accountFields.answer, 'differ: etag');
  assert.deepEqual(findings.accountFields.unexpected, []);

  // Each step records the answer keys and the unit placeholders, never a value.
  assert.ok(stepOf(evidence, 1).answerKeys.includes('primaryEmail'));
  assert.deepEqual(stepOf(evidence, 4).requested, {
    orgUnitPath: '/other-unit',
  });
  assert.equal(stepOf(evidence, 5).requested.orgUnitPath, '/first-unit');
  // The last write of steps 7 and 8 is read for 15 seconds.
  assert.equal(stepOf(evidence, 7).reads, 16);
  assert.equal(evidence.accountComparison.afterLastStep.orgUnitPath, 'no');
  assert.equal(evidence.accountComparison.afterRestore.orgUnitPath, 'yes');
  assert.deepEqual(evidence.finalRead, {
    httpStatus: 200,
    active: true,
    unit: '/first-unit',
    holdsValue: false,
    heldForSeconds: 15,
    categoryHttpStatus: 404,
  });

  assert.deepEqual(written, evidence);
  const text = JSON.stringify(written);
  for (const value of [
    'real-',
    'Real',
    CLIENT_ID,
    ACCOUNT.customerId,
    'sandbox',
  ])
    assert.ok(!text.includes(value), `the evidence holds no ${value}`);
});

test('a domain with one unit leaves the unit out and records step 4 as not possible', async (t) => {
  const result = await run(t, {
    units: [FIRST_UNIT],
    pages: [[FIRST_UNIT]],
  });
  assert.equal(result.evidence.status, 'passed');
  assertRestored(result, 'one unit');
  const { findings } = result.evidence;
  assert.equal(findings.move.answer, 'not possible');
  assert.match(findings.move.reason, /one organization unit/);
  assert.equal(findings.patchThreeKinds.answer, 'yes');
  const bodies = result.directory.writes.map((call) => call.data ?? {});
  assert.deepEqual(bodies[4], {
    suspended: true,
    ...values('first value', 'second value'),
  });
  assert.deepEqual(bodies[5], {
    suspended: false,
    ...values('changed value', null),
  });
});

test('a unit path inside a constant of the script leaves the constant as it is', async (t) => {
  // A changed constant is wrong. It also tells the reader the name of the unit.
  const units = ['/', FIRST_UNIT, '/libs', '/auth', '/other', '/google-proof'];
  const result = await run(t, { units });
  const { evidence } = result;
  assert.equal(evidence.status, 'passed');
  assertRestored(result, 'unit names inside the constants');
  assert.equal(evidence.command, usage.replace('Usage: ', ''));
  assert.deepEqual(evidence.scopes, Object.values(SCOPES));
  assert.deepEqual(stepOf(evidence, 4).requested, {
    orgUnitPath: '/other-unit',
  });
});

test('the check sends the unit type and the field mask of the built reader', async () => {
  const reader = await readFile(
    new URL('../../libs/google-connection/src/lib/devices.ts', import.meta.url),
    'utf8',
  );
  assert.ok(reader.includes(`type: '${ORG_UNIT_PARAMS.type}'`));
  assert.ok(reader.includes(`'${ORG_UNIT_PARAMS.fields}'`));
});

test('each stop comes before the first write', async (t) => {
  const failing = (part, status) => ({
    readFault: (call) => call.path.includes(part) && status,
  });
  const refusedClient = async () => {
    throw new Error('scope-mismatch');
  };
  const stopped = () => {
    const events = new EventEmitter();
    const signal = stopOnSignals(events);
    events.emit('SIGTERM');
    return signal;
  };
  for (const [reason, options] of [
    ...REFUSED_ACCOUNTS.map(([code, account]) => [code, { account }]),
    ['user-is-delegated-subject', { run: { testUser: SUBJECT } }],
    ['user-is-delegated-subject', { run: { testUser: SUBJECT.toUpperCase() } }],
    ['user-not-found', failing('/users/', 404)],
    ['account-read-failed', failing('/users/', 500)],
    ['org-units-read-failed', failing('/orgunits', 403)],
    ['category-exists', { category: true }],
    ['category-read-failed', failing('/schemas/', 500)],
    ['unknown-unit-exists', { units: ['/', UNKNOWN_UNIT.toUpperCase()] }],
    ['client-units-refused', { run: { clientFor: refusedClient } }],
    ['stop-SIGTERM', { run: { stopSignal: stopped() } }],
  ]) {
    const { evidence, directory, warnings } = await run(t, options);
    assert.equal(evidence.outcome, reason);
    assert.equal(evidence.status, 'stopped', reason);
    assert.equal(evidence.restored, null, reason);
    assert.deepEqual(directory.writes, [], reason);
    assert.deepEqual(warnings, [], reason);
    assert.equal(evidence.findings.suspend.answer, 'not possible');
    assert.equal(evidence.findings.suspend.reason, reason);
  }
});

test('a failed user list names its reason, and part B still runs', async (t) => {
  const { evidence } = await run(t, {
    readFault: (call) => call.params.pageToken === '1' && 503,
  });
  assert.equal(evidence.status, 'passed');
  for (const name of [
    'userPathsWithoutUnit',
    'userPathsOnlyWithoutLetterCase',
  ]) {
    assert.equal(evidence.findings[name].answer, 'not possible');
    assert.equal(evidence.findings[name].reason, 'readFault');
  }
});

/** The writes of a complete run: 1 inserts the category, 2 to 9 are the steps 1 to 8. */
const STEP_WRITES = [1, 2, 3, 4, 5, 6, 7, 8, 9];
/** Then 10 to 13 restore the status, the unit, the values, and the category. */
const RESTORE_WRITES = [10, 11, 12, 13];
/** The later steps build on the state of the steps 1, 3, and 4. */
const NEEDED_WRITES = [2, 4, 5];

/** The outcome of a run with one fault. Only a refusal lets the later steps run. */
function outcomeOf(at, fault) {
  if (at === 1) return 'category-insert-failed';
  if (fault !== 400) return `step-${at - 1}-without-answer`;
  return NEEDED_WRITES.includes(at) ? `step-${at - 1}-not-shown` : 'completed';
}

test('a fault at each write restores the user and removes the category', async (t) => {
  for (const at of STEP_WRITES)
    for (const fault of ['lost', 'late', 'dropped', 'thrown', 500, 400]) {
      const label = `write ${at}: ${fault}`;
      // Each read lags, so the first reads of the cleanup show an older account. A `late` write
      // lands in the final reads, after the restore calls, and needs another round.
      const result = await run(t, {
        lagMs: 2000,
        fault: (number) => number === at && fault,
      });
      const { evidence, directory } = result;
      const outcome = outcomeOf(at, fault);
      assert.equal(evidence.outcome, outcome, label);
      if (at === 1 && fault === 400) {
        // The refusal proves that the run created nothing, so it deletes nothing.
        assert.equal(evidence.status, 'stopped', label);
        assert.equal(directory.writes.length, 1, label);
        continue;
      }
      assertRestored(result, label);
      const status = outcome === 'completed' ? 'passed' : 'failed';
      assert.equal(evidence.status, status, label);
    }
});

test('a thrown error in each wait restores the user', async (t) => {
  // With the lag, the steps of a complete run wait 42 times.
  for (let at = 1; at <= 42; at += 1) {
    const result = await run(t, {
      lagMs: 2000,
      onSleep: (count) => {
        if (count === at) throw new TypeError('broken step');
      },
    });
    assertRestored(result, `wait ${at}`);
    assert.equal(result.evidence.outcome, 'TypeError', `wait ${at}`);
  }
});

test('a stop at each write sends no later step and restores the user', async (t) => {
  for (const at of STEP_WRITES) {
    const events = new EventEmitter();
    const result = await run(t, {
      onWrite: (number) => number === at && events.emit('SIGINT'),
      run: { stopSignal: stopOnSignals(events) },
    });
    assertRestored(result, `write ${at}`);
    assert.equal(result.evidence.outcome, 'stop-SIGINT');
    const next = result.directory.writes[at];
    assert.deepEqual(
      [next.method, next.data],
      at === 1 ? ['DELETE', undefined] : ['PATCH', { suspended: false }],
    );
  }
});

test('each stop signal and each stray error asks for a stop', () => {
  for (const name of [
    'SIGINT',
    'SIGTERM',
    'SIGHUP',
    'uncaughtException',
    'unhandledRejection',
  ]) {
    const events = new EventEmitter();
    const signal = stopOnSignals(events);
    assert.equal(signal.aborted, false);
    events.emit(name, new Error('stray'));
    assert.equal(signal.reason.code, `stop-${name}`);
  }
});

test('a real signal restores the user, also when a second signal arrives in the restore', async (t) => {
  const listeners = process.listenerCount('SIGHUP');
  const stopSignal = stopOnSignals();
  t.after(() => {
    for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP'])
      process.off(name, process.listeners(name).at(-1));
    for (const name of ['uncaughtException', 'unhandledRejection'])
      process.off(name, process.listeners(name).at(-1));
    assert.equal(process.listenerCount('SIGHUP'), listeners);
  });
  // Write 4 is step 3. The signal ends the steps, so write 6 restores the unit.
  const result = await run(t, {
    onWrite: (number) =>
      [4, 6].includes(number) && process.kill(process.pid, 'SIGHUP'),
    run: { stopSignal },
  });
  assertRestored(result, 'SIGHUP');
  assert.equal(result.evidence.outcome, 'stop-SIGHUP');
  assert.equal(result.directory.writes.length, 7);
});

test('the script prints the usage without arguments and no part of a broken key file', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-user-account-live-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const keyFile = join(dir, 'key.json');
  await writeFile(keyFile, 'KEYTEXT is not JSON');
  const script = (...values) =>
    spawnSync(
      process.execPath,
      [
        '--import',
        new URL(
          '../../libs/application-contracts/test-register.mjs',
          import.meta.url,
        ).href,
        fileURLToPath(new URL('./user-account-live.mjs', import.meta.url)),
        ...values,
      ],
      { encoding: 'utf8', cwd: dir },
    );
  const bare = script(keyFile, SUBJECT, CLIENT_ID);
  assert.equal(bare.status, 2);
  assert.match(bare.stderr, /^Usage: /m);
  const broken = script(keyFile, SUBJECT, CLIENT_ID, TEST_USER);
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /The check failed: SyntaxError/);
  assert.ok(!`${broken.stdout}${broken.stderr}`.includes('KEYTEXT'));
});

test('a failed restore call does not stop the next one, and a later round repeats it', async (t) => {
  for (const at of RESTORE_WRITES)
    for (const fault of ['lost', 'dropped', 'thrown', 'hang', 500, 403]) {
      const result = await run(t, {
        fault: (number) => number === at && fault,
        // Only a request without an answer waits for the real limit.
        run: fault === 'hang' ? { cleanupTimeoutMs: 500 } : {},
      });
      const label = `write ${at}: ${fault}`;
      assertRestored(result, label);
      assert.deepEqual(
        result.evidence.cleanup.slice(0, 4).map((call) => call.part),
        ['status', 'unit', 'values', 'category'],
        label,
      );
    }
});

test('a refused restore never passes, also when a stale read shows the first account', async (t) => {
  for (const [part, refused] of [
    ['status', (call) => call.data?.suspended === false],
    ['unit', (call) => call.data?.orgUnitPath === FIRST_UNIT],
    ['category', (call) => call.method === 'DELETE'],
  ]) {
    // The answer of step 1 is lost, so the user is suspended while each read shows the account
    // before the run.
    const { evidence, directory, warnings } = await run(t, {
      staleUser: true,
      fault: (number, call) =>
        number === 2 ? 'lost' : refused(call) ? 500 : undefined,
    });
    assert.equal(evidence.status, 'failed', part);
    assert.equal(evidence.restored, false, part);
    assert.equal(evidence.finalRead.active, true, part);
    assert.equal(warnings.length, 1, part);
    assert.match(warnings[0], new RegExp(`^RESTORE FAILED.*: ${part}\\.`));
    // Three rounds ran, and the other parts are restored.
    assert.equal(
      evidence.cleanup.filter((call) => call.part === part).length,
      3,
      part,
    );
    const { user, category } = directory.state();
    assert.equal(user.suspended, part === 'status', part);
    assert.equal(category, part === 'category', part);
  }
});

test('a final read without an answer never proves the restore', async (t) => {
  for (const [part, open] of [
    ['/users/', 'status, unit, values, final read'],
    ['/schemas/', 'category'],
  ]) {
    // Each read of this part fails after the first restore round.
    const { evidence, warnings } = await run(t, {
      readFault: (call, written) =>
        written >= RESTORE_WRITES.at(-1) && call.path.includes(part) && 503,
    });
    assert.equal(evidence.outcome, 'completed', part);
    assert.equal(evidence.status, 'failed', part);
    assert.equal(evidence.restored, false, part);
    assert.equal(warnings.length, 1, part);
    assert.ok(warnings[0].includes(`Not proven: ${open}.`), warnings[0]);
    // An unread account is unknown. It is neither active nor empty.
    const { active, unit, holdsValue } = evidence.finalRead;
    assert.deepEqual(
      [active, unit, holdsValue],
      part === '/users/' ? [null, null, null] : [true, '/first-unit', false],
    );
  }
});

test('a fault of the restore itself prints the line and never passes', async (t) => {
  // The first wait of this run falls into step 7, and each later wait of the restore fails too.
  const { evidence, directory, warnings } = await run(t, {
    onSleep: () => {
      throw new TypeError('broken wait');
    },
  });
  assert.equal(evidence.status, 'failed');
  assert.equal(evidence.restored, false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^RESTORE FAILED\. Not proven: restore\./);
  // The restore calls left before the fault.
  assert.equal(directory.state().user.suspended, false);
  assert.equal(directory.state().category, false);
});

test('a status that Google keeps from a refused body is recorded and reversed', async (t) => {
  const result = await run(t, { keepsStatus: true });
  assertRestored(result, 'kept status');
  const { findings } = result.evidence;
  for (const name of ['patchUnknownUnit', 'updateUnknownUnit']) {
    assert.equal(findings[name].answer, 'HTTP 400 invalid');
    assert.equal(findings[name].statusChanged, true);
    assert.equal(findings[name].unitChanged, false);
  }
  // The user is active again before step 8.
  assert.deepEqual(
    result.directory.writes.slice(7, 10).map((call) => call.data),
    [unknownUnit, { suspended: false }, unknownUnit],
  );
});

test('a refused mixed PATCH leaves the question of the null value without an answer', async (t) => {
  const result = await run(t, { fault: (number) => number === 6 && 400 });
  assertRestored(result, 'refused step 5');
  const { findings, outcome } = result.evidence;
  assert.equal(outcome, 'completed');
  assert.equal(findings.patchThreeKinds.answer, 'HTTP 400 writeFault');
  assert.equal(findings.patchThreeKinds.statusChanged, false);
  assert.equal(findings.updateThreeKinds.answer, 'yes');
  assert.equal(findings.updateNull.answer, 'not possible');
  assert.match(findings.updateNull.reason, /no value before step 6/);
  // Step 6 then suspends the user, so the check activates the user before step 7.
  assert.ok(stepOf(result.evidence, 'before-7'));
});

test('a state that no read shows in 60 seconds ends the steps', async (t) => {
  const { evidence, directory } = await run(t, { staleUser: true });
  assert.equal(evidence.outcome, 'step-1-not-shown');
  assert.equal(evidence.status, 'failed');
  assert.equal(stepOf(evidence, 1).reads, 61);
  assert.equal(evidence.findings.suspend.answer, 'yes');
  assert.equal(evidence.findings.suspend.shownAfterSeconds, null);
  assert.equal(directory.state().user.suspended, false);
});
