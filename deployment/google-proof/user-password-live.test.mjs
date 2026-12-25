/**
 * Unit tests of the live password check.
 * The guard comes first: which requests leave the process. Each test runs without network. Each run
 * of each test is also searched for each password that it sent.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ACCOUNT,
  FIRST_UNIT,
  OTHER_PEOPLE,
  REFUSED_ACCOUNTS,
  SUBJECT,
  SUBJECT_ID,
  TEST_USER,
  assertRestored,
  bothForms,
  connectApp,
  createDirectory,
  googleError,
  reply,
  runApp,
  runCommand,
  stoppedRuns,
} from './user-account-fixture.mjs';

const { passwordResetClient, readPasswordResetUser, sendPasswordReset } =
  await import('@campus/google-connection');
const { CATEGORY, DIRECTORY, REMOVED, main, requireRequest, stopOnSignals } =
  await import('./user-account-live.mjs');
const { UNKNOWN_USER, openApp, sentRequest } = await import(
  './user-signout-live.mjs'
);
const { SIGNS, allowsPasswordRequest, passwordCheck, runPassword, usage } =
  await import('./user-password-live.mjs');

const users = `${DIRECTORY}/users`;
const own = `${users}/${ACCOUNT.id}`;
const byAddress = `${users}/${encodeURIComponent(TEST_USER)}`;
const unknown = `${users}/${UNKNOWN_USER}`;
const liveRead = `?${new URLSearchParams({
  fields:
    'id,primaryEmail,aliases,nonEditableAliases,orgUnitPath,isAdmin,isDelegatedAdmin',
})}`;

/**
 * JSON writes a quote and a backslash in another form, and base64 writes these signs with `+` and
 * `/`, or with `-` and `_`. So the forms of a marker differ.
 */
const SHORT = '"\\~';
const strong = (number) => `Marker "\\??? ${number} of the fake network`;
const body = (password, changePasswordAtNextLogin = true) => ({
  password,
  changePasswordAtNextLogin,
});
/** The first password is the short one, and each later one has its own number. */
const markers = () => {
  let count = 0;
  return { short: () => SHORT, strong: () => strong((count += 1)) };
};
const targetOf = (state = {}, more = {}) => ({
  baseUrl: DIRECTORY,
  testUser: TEST_USER,
  subject: SUBJECT,
  allows: allowsPasswordRequest,
  state: {
    first: ACCOUNT,
    secrets: [SHORT, strong(1)],
    unknownIsFree: true,
    ...state,
  },
  ...more,
});
const refuses = (options, label, target = targetOf()) =>
  assert.throws(
    () => requireRequest(sentRequest(options), target),
    { code: 'request-refused' },
    label,
  );
const RESTORE_BODIES = [
  { suspended: false },
  { orgUnitPath: FIRST_UNIT },
  { changePasswordAtNextLogin: false },
];

test('the guard opens the reset, the live read, and the restore of the test user', () => {
  for (const url of [own, unknown])
    for (const request of [
      { method: 'GET', url: `${url}${liveRead}` },
      ...[SHORT, strong(1)].flatMap((password) => [
        { method: 'PATCH', url, data: body(password, true) },
        { method: 'PATCH', url, data: body(password, false) },
      ]),
    ])
      for (const options of bothForms(request))
        requireRequest(sentRequest(options), targetOf());
  for (const data of RESTORE_BODIES)
    requireRequest({ method: 'PATCH', url: byAddress, data }, targetOf());
});

test('no request resets or reads the delegated subject or a second user', () => {
  for (const person of OTHER_PEOPLE)
    for (const key of new Set([person, encodeURIComponent(person)]))
      for (const [method, end, data] of [
        ['PATCH', '', body(strong(1), true)],
        ['PATCH', '', body(SHORT, false)],
        ...RESTORE_BODIES.map((one) => ['PATCH', '', one]),
        ['PUT', '', body(strong(1))],
        ['POST', '/signOut'],
        ['DELETE', ''],
        ['GET', ''],
        ['GET', liveRead],
      ])
        for (const options of bothForms({
          method,
          url: `${users}/${key}${end}`,
          data,
        }))
          refuses(options, `${method} ${key}${end}`);
});

test('each neighbor of the reset is refused', () => {
  const made = body(strong(1));
  for (const [method, url, data] of [
    // A reset names the ID of the first read, never the address.
    ['PATCH', byAddress, made],
    ['PUT', own, made],
    ['POST', own, made],
    ['DELETE', own],
    ...[
      '/',
      '//',
      '/.',
      '?alt=json',
      '#1',
      '%2F',
      '/makeAdmin',
      '/undelete',
      '/aliases',
      '/photos/thumbnail',
      '/signOut',
    ].flatMap((end) => [
      ['PATCH', `${own}${end}`, made],
      ['POST', `${own}${end}`, made],
      ['POST', `${own}${end}`],
      ['GET', `${own}${end}`],
    ]),
    // The writes of the sign-out check stay closed, and a user insert holds a password too.
    ['PATCH', own, { suspended: true }],
    ['PATCH', own, { changePasswordAtNextLogin: true }],
    ['PATCH', byAddress, { suspended: true }],
    ['POST', users, { ...made, primaryEmail: SUBJECT }],
    ['POST', `${DIRECTORY}/customer/my_customer/schemas`, {}],
    ['DELETE', `${DIRECTORY}/customer/my_customer/schemas/${CATEGORY}`],
    ['GET', users],
    ['GET', `${DIRECTORY}/customer/${ACCOUNT.customerId}/roleassignments`],
    ['GET', `${own}?fields=id`],
  ])
    for (const options of bothForms({ method, url, data }))
      refuses(options, `${method} ${url}`);
  const [direct, batch] = bothForms({ method: 'PATCH', url: own, data: made });
  for (const more of [
    { params: { $httpMethod: 'DELETE' } },
    { params: { userKey: SUBJECT } },
    { headers: { 'x-http-method-override': 'DELETE' } },
    { body: '{}' },
  ])
    for (const options of [direct, batch])
      refuses({ ...options, ...more }, JSON.stringify(more));
  refuses({ ...batch, data: made }, 'data beside the body of the batch');
  refuses({
    method: 'GET',
    url: byAddress,
    params: { $httpMethod: 'DELETE' },
  });
});

test('a reset carries exactly its two fields and a password of this run', () => {
  const made = strong(1);
  const flagged = (changePasswordAtNextLogin) => ({
    ...body(made),
    changePasswordAtNextLogin,
  });
  for (const url of [own, unknown])
    for (const data of [
      body('a strong text that this run did not make'),
      ...[made.toLowerCase(), `${made} `, '', null, undefined, [made]].map(
        (other) => body(other),
      ),
      // JSON leaves an undefined field out, so the batch form holds one field only.
      ...['true', 1, null, undefined].map(flagged),
      { changePasswordAtNextLogin: true },
      ...['suspended', 'orgUnitPath', 'primaryEmail', 'hashFunction'].map(
        (name) => ({ ...body(made), [name]: 'x' }),
      ),
      {},
      undefined,
    ])
      for (const options of bothForms({ method: 'PATCH', url, data }))
        refuses(options, JSON.stringify(data));
  for (const options of bothForms({
    method: 'PATCH',
    url: own,
    data: body(made),
  }))
    refuses(options, 'no password made', targetOf({ secrets: [] }));
});

test('the unknown ID opens after its 404, and each protected account opens nothing', () => {
  const reset = (url) =>
    bothForms({ method: 'PATCH', url, data: body(strong(1)) });
  for (const unknownIsFree of [false, undefined, 'yes'])
    for (const options of reset(unknown))
      refuses(options, String(unknownIsFree), targetOf({ unknownIsFree }));
  for (const [reason, change] of [['no account'], ...REFUSED_ACCOUNTS])
    for (const options of [...reset(own), ...reset(unknown)])
      refuses(
        options,
        reason,
        targetOf({ first: change ? { ...ACCOUNT, ...change } : null }),
      );
  for (const testUser of [SUBJECT, SUBJECT.toUpperCase()])
    for (const options of reset(`${users}/${SUBJECT_ID}`))
      refuses(
        options,
        testUser,
        targetOf(
          { first: { ...ACCOUNT, id: SUBJECT_ID, primaryEmail: testUser } },
          { testUser },
        ),
      );
  // The ID of the account is the address of the delegated subject.
  for (const id of [SUBJECT, SUBJECT.toUpperCase()])
    for (const options of reset(`${users}/${encodeURIComponent(id)}`))
      refuses(options, id, targetOf({ first: { ...ACCOUNT, id } }));
});

test('the reset functions of the app send nothing that the guard refuses', async (t) => {
  const directory = createDirectory();
  t.after(connectApp(t, directory).end);
  const credential = { subject: SUBJECT, serviceAccount: {} };
  const call = openApp(targetOf({ unknownIsFree: false }), () => undefined);
  const reset = (userId, password) => async (signal) => {
    const client = await passwordResetClient(credential, signal);
    const change = { userId, password, changeAtNextSignIn: true };
    return await sendPasswordReset(client, change, signal, () => true);
  };
  const people = OTHER_PEOPLE.filter(Boolean);
  for (const person of [...people, TEST_USER, UNKNOWN_USER])
    await assert.rejects(
      call(reset(person, strong(1))),
      { code: 'request-refused' },
      person,
    );
  for (const person of people)
    await assert.rejects(
      call(async (signal) => {
        const client = await passwordResetClient(credential, signal);
        return await readPasswordResetUser(client, person, signal);
      }),
      { code: 'request-refused' },
      person,
    );
  await assert.rejects(call(reset(ACCOUNT.id, 'not made by this run')), {
    code: 'request-refused',
  });
  assert.deepEqual(directory.calls, []);
  const { value } = await call(reset(ACCOUNT.id, strong(1)));
  assert.deepEqual(value, { outcome: 'done', reason: null });
  assert.equal(directory.state().held, strong(1));
});

/** Each text that the process prints, also behind a console method. */
const printed = [];
for (const stream of [process.stdout, process.stderr]) {
  const { write } = stream;
  stream.write = function (chunk, ...rest) {
    printed.push(String(chunk));
    return write.call(this, chunk, ...rest);
  };
}
const stringsOf = (value) => {
  if (typeof value === 'string') return [value];
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, one]) => [
    key,
    ...stringsOf(one),
  ]);
};
/** A text with the text of each base64 part in it. The search shares no code with the sanitizer. */
const readable = (text) => [
  text,
  ...(text.match(/[A-Za-z0-9+/_-]{4,}/g) ?? []).flatMap((run) =>
    [0, 1, 2, 3].map((start) =>
      Buffer.from(run.slice(start), 'base64').toString('latin1'),
    ),
  ),
];
/** Fail when a text holds a password as it is, escaped by JSON, or in base64. */
function assertUnheld(texts, secrets, label) {
  const forms = secrets.flatMap((secret) => [
    secret,
    JSON.stringify(secret).slice(1, -1),
  ]);
  const found = texts
    .flatMap(readable)
    .filter((text) => forms.some((form) => text.includes(form)));
  // The markers are made up, so a failed test can show the text.
  assert.deepEqual(found, [], label);
}

/** The places that a run can reach: the test user, the made-up ID, the category, and the units. */
const PLACES = [own, unknown, byAddress].map((url) => new URL(url).pathname);
const isKnown = ({ method, path }) =>
  PLACES.includes(path) ||
  (method === 'GET' && /\/(orgunits|schemas\/CcLiveAccount)$/.test(path));
/** One run. It names no other person, and nothing that it leaves holds a password. */
async function run(t, options = {}, label = 'run') {
  printed.length = 0;
  const make = markers();
  const result = await runApp(
    t,
    (credential, given) => runPassword(credential, { ...given, make }),
    options,
  );
  const { directory, evidence, text, warnings, written } = result;
  assert.ok(directory.calls.every(isKnown), `${label}: no other place`);
  const secrets = [SHORT, ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map(strong)];
  const texts = [text, ...stringsOf([written, evidence]), ...warnings];
  texts.push(...printed, ...process.argv, ...stringsOf(process.env));
  assertUnheld(texts, secrets, label);
  return result;
}

/** The writes of a complete run: the step, the URL, and the body. */
const WRITES = [
  ['reset-three-characters', own, body(SHORT, true)],
  ['reset-with-forced-change', own, body(strong(1), true)],
  ['reset-without-forced-change', own, body(strong(2), false)],
  ['reset-unknown-id', unknown, body(strong(3), true)],
];
const RESTORE = RESTORE_BODIES.map((data) => ['PATCH', byAddress, data]);
const sentWrites = ({ writes }) =>
  writes.map(({ method, url, data }) => [method, url, data]);
/** The writes that hold a password. */
const sentResets = (directory) =>
  sentWrites(directory).filter(([, , data]) => 'password' in data);

test('a complete run records each answer, restores the user, and leaves no tenant value', async (t) => {
  const result = await run(t, { lagMs: 1500 });
  const { directory, written } = result;
  assert.equal(written.outcome, 'completed');
  assert.equal(written.status, 'passed');
  assertRestored(result, 'complete run');
  assert.deepEqual(sentWrites(directory), [
    ...WRITES.map(([, url, data]) => ['PATCH', url, data]),
    ...RESTORE,
  ]);
  assert.equal(directory.state().held, strong(2));

  const read = (httpStatus, errorReason = null) => ({
    httpStatus,
    errorReason,
  });
  const reset = (step, facts) => ({
    step,
    requests: 2,
    errorReason: null,
    hasBody: true,
    read: read(200),
    ...facts,
  });
  const done = (step) =>
    reset(step, {
      httpStatus: 200,
      app: { outcome: 'done', reason: null },
      answerKeys: Object.keys(ACCOUNT).sort(),
      shownAfterSeconds: 2,
    });
  assert.deepEqual(written.steps, [
    {
      step: 'health-check',
      results: [
        { capability: 'user-changes', scopeVerified: true, failure: null },
      ],
    },
    reset('reset-three-characters', {
      httpStatus: 400,
      errorReason: 'invalid',
      app: { outcome: 'failed', reason: 'request-failed' },
      answerKeys: ['error'],
    }),
    {
      step: 'fields-after-refused-reset',
      readAfterSeconds: 60,
      changedFields: [],
      changedFieldsBefore: [],
    },
    done('reset-with-forced-change'),
    done('reset-without-forced-change'),
    reset('reset-unknown-id', {
      httpStatus: 404,
      errorReason: 'notFound',
      read: read(404, 'notFound'),
      app: { outcome: 'failed', reason: 'not-found' },
      answerKeys: ['error'],
    }),
  ]);
  const last = {
    httpStatus: 200,
    active: true,
    unit: '/first-unit',
    forcedPasswordChange: false,
    holdsValue: false,
    categoryHttpStatus: 404,
  };
  assert.deepEqual(written.finalRead, {
    ...last,
    heldForSeconds: 65,
    later: { ...last, afterSeconds: 180 },
  });
  // The fake gives each stored change its own etag.
  assert.deepEqual(written.changedAccountFields, ['etag']);
  for (const value of ['real-', 'Real', ACCOUNT.customerId, UNKNOWN_USER])
    assert.ok(!result.text.includes(value), value);
});

test('each password of the command line is random, and only the first one is short', async (t) => {
  const made = [];
  for (let count = 0; count < 2; count += 1) {
    const { directory, text, written } = await runApp(t, runPassword);
    assert.equal(written.status, 'passed');
    const sent = directory.writes.flatMap(({ data }) => data.password ?? []);
    assert.equal(sent.length, 4);
    assert.ok([...sent[0]].every((sign) => SIGNS.includes(sign)));
    assert.equal(sent[0].length, 3);
    for (const password of sent.slice(1))
      assert.match(password, /^[\w-]{24,100}$/);
    assert.ok(!sent.some((password) => text.includes(password)));
    made.push(...sent.slice(1));
  }
  assert.equal(new Set(made).size, 6);
});

test('each stop comes before the first reset', async (t) => {
  let reads = 0;
  for (const [reason, options] of [
    ...stoppedRuns(),
    ['user-is-delegated-subject', { account: { id: SUBJECT.toUpperCase() } }],
    ...[true, undefined].map((changePasswordAtNextLogin) => [
      'forced-password-change-not-off',
      { account: { changePasswordAtNextLogin } },
    ]),
    // The health check refuses a customer that is no customer ID.
    ['health-check-failed', { account: { customerId: 'real' } }],
    [
      'http-403',
      { readFault: ({ path }) => PLACES.includes(path) && ++reads > 1 && 403 },
    ],
  ]) {
    const { evidence, directory, warnings } = await run(t, options, reason);
    assert.equal(evidence.outcome, reason);
    assert.equal(evidence.status, 'stopped', reason);
    assert.deepEqual(directory.writes, [], reason);
    assert.deepEqual(warnings, [], reason);
  }
});

test('another answer than the expected one ends the resets, and the user is restored', async (t) => {
  /** The outcome of a run after a 400. Only the first reset expects one. */
  const refused = [
    'completed',
    'reset-with-forced-change-failed',
    'reset-without-forced-change-failed',
    'reset-unknown-id-request-failed',
  ];
  for (const [index, [step]] of WRITES.entries())
    for (const fault of ['lost', 'late', 'dropped', 'thrown', 500, 400, 403]) {
      const label = `${step}: ${fault}`;
      // Each read lags, so the first reads of the restore show an older account.
      const result = await run(
        t,
        { lagMs: 2000, fault: (number) => number === index + 1 && fault },
        label,
      );
      const { directory, evidence } = result;
      assertRestored(result, label);
      const ends = {
        400: refused[index],
        403: 'http-403',
        500: `${step}-unknown`,
      };
      const outcome = ends[fault] ?? `${step}-without-answer`;
      assert.equal(evidence.outcome, outcome, label);
      const { app } = evidence.steps.find((one) => one.step === step);
      const isRefusal = fault === 400 || fault === 403;
      assert.equal(app.outcome, isRefusal ? 'failed' : 'unknown', label);
      // No later reset leaves. An open short password gets one strong password after it.
      const strongOnes = index === 0 && !isRefusal ? 1 : 0;
      const count = outcome === 'completed' ? 4 : index + 1 + strongOnes;
      assert.equal(sentResets(directory).length, count, label);
    }
});

test('a password of three characters never stays', async (t) => {
  for (const fault of [undefined, 'lost', 'late', 'dropped', 'thrown', 500])
    for (const stops of [false, true]) {
      const label = `${fault} ${stops ? 'with' : 'without'} a stop`;
      const events = new EventEmitter();
      const result = await run(
        t,
        {
          takesShort: true,
          fault: (number) => number === 1 && fault,
          onWrite: (number) => stops && number === 1 && events.emit('SIGTERM'),
          run: { stopSignal: stopOnSignals(events) },
        },
        label,
      );
      const { directory, evidence } = result;
      assertRestored(result, label);
      assert.notEqual(evidence.outcome, 'completed', label);
      // The late one lands after the first strong password, so a second round sends another one.
      const count = fault === 'late' ? 2 : 1;
      const [, ...repairs] = sentResets(directory);
      assert.deepEqual(
        repairs,
        [1, 2]
          .slice(0, count)
          .map((number) => ['PATCH', own, body(strong(number), false)]),
        label,
      );
      assert.equal(directory.state().held, strong(count), label);
    }
  // Google refuses the strong password too, so a person must act.
  const { evidence, warnings } = await run(t, {
    takesShort: true,
    fault: (number, { data }) => number > 1 && data.password && 400,
  });
  assert.equal(evidence.outcome, 'reset-three-characters-done');
  assert.equal(evidence.restored, false);
  assert.match(warnings[0], /Not proven: strong password\./);
});

test('the strong password of the restore counts only with the ID of the test user', async (t) => {
  /** Change the first `most` answers to a strong password of the restore. Its write still lands. */
  const answering = (change, most) => async (options, next) => {
    const answer = await next();
    // The script sends this one itself. Each other reset leaves in a batch of the app.
    if (!options.data?.password || (most -= 1) < 0) return answer;
    return { ...answer, ...change(answer.data) };
  };
  const strongOnes = ({ directory }) => sentResets(directory).length - 1;
  for (const [label, change] of [
    ['no body', () => ({ data: undefined })],
    ['no ID', (data) => ({ data: { ...data, id: undefined } })],
    ['another ID', (data) => ({ data: { ...data, id: 'second-user-id' } })],
    ['the ID in a failure', () => ({ status: 500 })],
  ]) {
    const answers = answering(change, Infinity);
    const result = await run(t, { takesShort: true, answers }, label);
    const { evidence, warnings } = result;
    assert.equal(evidence.restored, false, label);
    assert.equal(evidence.status, 'failed', label);
    assert.match(
      warnings[0],
      /Not proven: strong password\. The password of the test user is not known\./,
      label,
    );
    // Each of the three rounds sends one, and then nothing more leaves.
    assert.equal(strongOnes(result), 3, label);

    let connected;
    const { exitCode } = await runCommand(t, main, passwordCheck(markers()), {
      takesShort: true,
      run: (directory) => {
        connected = connectApp(t, directory, answers);
        return { ...connected.run, warn: () => undefined };
      },
    });
    connected.end();
    assert.equal(exitCode, 1, label);
  }
  // A right answer counts, also in a later round.
  for (const wrong of [0, 1]) {
    const answers = answering(() => ({ data: {} }), wrong);
    const result = await run(t, { takesShort: true, answers });
    assertRestored(result, `${wrong} wrong answers`);
    assert.equal(strongOnes(result), wrong + 1);
  }
  // Another open part says nothing about the password.
  const { warnings } = await run(t, {
    takesShort: true,
    fault: (number, { data }) => data.orgUnitPath && 403,
  });
  assert.match(warnings[0], /Not proven: unit\. Correct the test user/);
});

test('a refused reset that changes a field ends the resets', async (t) => {
  const result = await run(t, {
    view: (user, written) =>
      written === 1 ? { ...user, changePasswordAtNextLogin: true } : user,
  });
  const { outcome, steps } = result.evidence;
  assert.equal(outcome, 'refused-reset-changed-fields');
  assert.deepEqual(steps.at(-1).changedFields, ['changePasswordAtNextLogin']);
  assert.equal(result.directory.writes.length, 1 + RESTORE.length);
  assertRestored(result, 'changed field');
});

test('a forced password change that no read shows ends the resets', async (t) => {
  const result = await run(t, {
    view: (user) => ({ ...user, changePasswordAtNextLogin: false }),
  });
  assert.equal(result.evidence.outcome, 'reset-with-forced-change-not-shown');
  assert.equal(result.directory.writes.length, 2 + RESTORE.length);
});

test('the live read right before a reset decides about the user', async (t) => {
  for (const [reason, change] of [
    ['user-is-administrator', { isAdmin: true }],
    ['user-is-administrator', { isDelegatedAdmin: true }],
    ['user-is-delegated-subject', { aliases: [SUBJECT] }],
    ['user-has-another-address', { primaryEmail: 'other@real-tenant.test' }],
  ]) {
    let reads = 0;
    // The fifth user read is the live read of the second reset.
    const result = await run(t, {
      view: (user) => ((reads += 1) < 5 ? user : { ...user, ...change }),
    });
    assert.equal(result.evidence.outcome, reason);
    assert.equal(result.directory.writes.length, 1 + RESTORE.length, reason);
  }
  // The made-up ID names a person, so its reset stays closed.
  const found = await run(t, {
    answers: (options, next) => {
      const { method, url } = sentRequest(options);
      return method === 'GET' && url === `${unknown}${liveRead}`
        ? reply(200, { ...ACCOUNT, id: UNKNOWN_USER })
        : next();
    },
  });
  assert.equal(found.evidence.outcome, 'unknown-id-exists');
  assert.equal(found.directory.writes.length, 3 + RESTORE.length);
  assertRestored(found, 'a made-up ID that exists');
});

/** Call `act` at the user read with this number. */
const atRead = (number, act) => {
  let reads = 0;
  return ({ method, path }) =>
    method === 'GET' &&
    PLACES.includes(path) &&
    (reads += 1) === number &&
    act();
};
/** The number of user reads in the steps of a complete run, before the first write of the restore. */
async function countReads(t) {
  const { calls, writes } = (await run(t)).directory;
  return calls
    .slice(0, calls.indexOf(writes[WRITES.length]))
    .filter(({ method, path }) => method === 'GET' && PLACES.includes(path))
    .length;
}

test('a 403, a 412, and a 429 end the run at each read of the steps', async (t) => {
  const reads = await countReads(t);
  assert.ok(reads > 20);
  for (const status of [403, 412, 429])
    for (let number = 1; number <= reads; number += 1) {
      const label = `${status} at read ${number}`;
      const readFault = atRead(number, () => status);
      const result = await run(t, { readFault }, label);
      const { outcome, restored, stoppedBy } = result.evidence;
      assert.equal(outcome, `http-${status}`, label);
      assert.equal(stoppedBy.httpStatus, status, label);
      if (restored !== null) assertRestored(result, label);
      else assert.deepEqual(result.directory.writes, [], label);
    }
});

test('a stop in each step sends no later reset and restores the user', async (t) => {
  const stop = async (label, hooks, expected = 'stop-SIGTERM') => {
    const events = new EventEmitter();
    const result = await run(
      t,
      {
        ...hooks(() => events.emit('SIGTERM')),
        run: { stopSignal: stopOnSignals(events) },
      },
      label,
    );
    const { outcome, restored } = result.evidence;
    assert.equal(outcome, expected, label);
    const writes = sentWrites(result.directory);
    if (restored === null) assert.deepEqual(writes, [], label);
    else {
      assertRestored(result, label);
      assert.deepEqual(writes.slice(-RESTORE.length), RESTORE, label);
    }
    return writes.length;
  };
  for (const index of WRITES.keys()) {
    const count = await stop(
      `write ${index + 1}`,
      (emit) => ({ onWrite: (number) => number === index + 1 && emit() }),
      // No step follows the last reset, so a stop during it ends nothing.
      index === WRITES.length - 1 ? 'completed' : undefined,
    );
    assert.equal(count, index + 1 + RESTORE.length);
  }
  // The steps wait 60 seconds once, and one second ten times in each of the two holds.
  for (let at = 1; at <= 21; at += 1)
    await stop(`wait ${at}`, (emit) => ({
      onSleep: (number) => number === at && emit(),
    }));
  const reads = await countReads(t);
  for (let number = 1; number <= reads; number += 1)
    await stop(`read ${number}`, (emit) => ({
      readFault: atRead(number, () => emit() && false),
    }));
});

/** Each form in which an answer or an error can repeat a text. */
const base64 = (text) => Buffer.from(text).toString('base64');
const FORMS = {
  'as it is': (text) => text,
  'escaped by JSON': (text) => JSON.stringify(text).slice(1, -1),
  'in base64': base64,
  'in the base64 of a URL': (text) => Buffer.from(text).toString('base64url'),
  'in base64 behind one byte': (text) => base64(`x${text}`),
  'in base64 behind two bytes': (text) => base64(`xx${text}`),
  'in base64 of its JSON': (text) => base64(JSON.stringify(body(text))),
  'in base64 behind a sign': (text) => `x${base64(text)}`,
  'in base64 behind two signs': (text) => `xx${base64(text)}`,
  'in base64 behind three signs': (text) => `xxx${base64(text)}`,
};
/** Each place of an answer or of an error that the evidence reads. An error holds the request. */
const refusedRequest = (options, extra) =>
  Object.assign(
    new Error(options.body, { cause: { config: options } }),
    { config: options },
    extra,
  );
const REPEATS = {
  'the reason': (text) => reply(400, googleError(text)),
  'the status name': (text) => reply(400, { error: { status: text } }),
  'the reason of a limit': (text) => reply(403, googleError(text)),
  'a key of the answer': (text) => reply(200, { id: ACCOUNT.id, [text]: 1 }),
  'the code of a lost answer': (text, options) => {
    throw refusedRequest(options, { code: text });
  },
  'the reason of the whole batch': (text, options) => {
    const data = googleError(text);
    const response = { status: 400, headers: new Headers(), data };
    throw refusedRequest(options, { response });
  },
};
/** Replace the answer to the reset with this number. */
const repeatAt = (number, answer) => {
  let resets = 0;
  return (options, next) => {
    const { password } = sentRequest(options).data ?? {};
    if (!password || (resets += 1) !== number) return next();
    return answer(password, options);
  };
};

test('an answer or an error that repeats a password leaves no trace of it', async (t) => {
  for (const [form, write] of Object.entries(FORMS)) {
    for (const [place, repeat] of Object.entries(REPEATS))
      for (const number of [1, 2]) {
        const label = `${place}, ${form}, reset ${number}`;
        const answers = repeatAt(number, (password, options) =>
          repeat(write(password), options),
        );
        const { text } = await run(t, { answers }, label);
        assert.ok(text.includes(REMOVED), `${label}: the place is read`);
      }
    // The strong password of the restore, and a field name of the account.
    const { evidence } = await run(
      t,
      {
        takesShort: true,
        answers: repeatAt(2, (password, options) => {
          const data = googleError(write(password));
          throw refusedRequest(options, { response: { status: 400, data } });
        }),
        view: (user, written) =>
          written > 0 ? { ...user, [write(SHORT)]: 1 } : user,
      },
      `the restore, ${form}`,
    );
    const { errorReason } = evidence.cleanup.find(
      ({ part }) => part === 'strong password',
    );
    assert.ok(errorReason.includes(REMOVED), form);
    const names = String(Object.keys(evidence.accountComparison.afterRestore));
    assert.ok(names.includes(REMOVED), form);
  }
});

test('the command line prints no password', async (t) => {
  const repeats = (number, status) =>
    repeatAt(number, (text) => reply(status, googleError(text)));
  /** The answer to the strong password of the restore. The process prints its reason. */
  const refusedRepair = repeatAt(2, (text, options) => {
    const response = { status: 400, data: googleError(text) };
    throw refusedRequest(options, { response });
  });
  for (const [code, answers, takesShort] of [
    [undefined, undefined],
    // A refusal is the expected answer to the first reset, whatever its reason says.
    [undefined, repeats(1, 400)],
    [1, repeats(2, 403)],
    [1, refusedRepair, true],
  ]) {
    printed.length = 0;
    let connected;
    const { exitCode, logged } = await runCommand(
      t,
      main,
      passwordCheck(markers()),
      {
        takesShort,
        run: (directory) => {
          connected = connectApp(t, directory, answers);
          return { ...connected.run, warn: (line) => printed.push(line) };
        },
      },
    );
    connected.end();
    assert.equal(exitCode, code);
    assert.equal(logged[0].includes(REMOVED), takesShort === true);
    const secrets = [SHORT, ...[1, 2, 3, 4, 5].map(strong)];
    assertUnheld([...printed, ...logged], secrets, 'command line');
  }
});

test('the script prints its own usage without arguments', () => {
  const register = '../../libs/application-contracts/test-register.mjs';
  const { status, stderr } = spawnSync(
    process.execPath,
    [
      '--import',
      new URL(register, import.meta.url).href,
      fileURLToPath(new URL('./user-password-live.mjs', import.meta.url)),
    ],
    { encoding: 'utf8' },
  );
  assert.equal(status, 2);
  assert.ok(stderr.includes(usage));
  assert.match(usage, /user-password-live\.mjs <key-file>/);
});
