/**
 * Unit tests of the live account check.
 * The fake Directory of `user-account-fixture.mjs` answers every request, so each test runs
 * without network.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ACCOUNT,
  BASE_URL,
  CLIENT_ID,
  FIRST_UNIT,
  FORBIDDEN_FIELDS,
  OTHER_UNIT,
  REFUSED_ACCOUNTS,
  SUBJECT,
  TEST_USER,
  assertRestored,
  runAgainstFake,
  runCommand,
  stoppedRuns,
  target,
  thrownFault,
} from './user-account-fixture.mjs';

const {
  ATTRIBUTES,
  CATEGORY,
  ORG_UNIT_PARAMS,
  SCOPES,
  UNKNOWN_UNIT,
  accountCheck,
  accountRefusal,
  comparePaths,
  holdsState,
  main,
  requireRequest,
  runCheck,
  sanitize,
  send,
  stopOnSignals,
  usage,
} = await import('./user-account-live.mjs');

const userPath = `${BASE_URL}/users/${encodeURIComponent(TEST_USER)}`;
const schemas = `${BASE_URL}/customer/my_customer/schemas`;
const run = (t, options) => runAgainstFake(t, runCheck, options);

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
    // The name alone admits no other place.
    { ...named(CATEGORY), url: `${BASE_URL}/users` },
    { ...named(CATEGORY), url: `${BASE_URL}/customer/my_customer/orgunits` },
    { ...named(CATEGORY), url: `${schemas}/${CATEGORY}` },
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
  assert.equal(stepOf(evidence, 7).readsWithChangedStatus, 0);
  assert.equal(evidence.accountComparison.afterLastStep.orgUnitPath, 'no');
  assert.equal(evidence.accountComparison.afterRestore.orgUnitPath, 'yes');
  const state = {
    httpStatus: 200,
    active: true,
    unit: '/first-unit',
    forcedPasswordChange: false,
    holdsValue: false,
    categoryHttpStatus: 404,
  };
  assert.deepEqual(evidence.finalRead, {
    ...state,
    heldForSeconds: 65,
    later: { ...state, afterSeconds: 180 },
  });
  // Each second of the restore is in the record of a call or of a wait.
  const restoreMs = evidence.durationMs - directory.writes[9].now;
  const recorded = evidence.cleanup.reduce(
    (sum, { seconds }) => sum + seconds,
    0,
  );
  assert.equal(recorded * 1000, restoreMs);
  assert.deepEqual(
    evidence.cleanup.map(({ part, wait }) => part ?? wait),
    [
      'status',
      'unit',
      'values',
      'category',
      'final read',
      'category read',
      'before the later read',
      'later read',
      'later category read',
    ],
  );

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
  for (const [reason, options] of stoppedRuns()) {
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

test('a 403, a 412, and a 429 end the setup at the category, and the evidence names it', async (t) => {
  for (const status of [403, 412, 429]) {
    const stoppedBy = (request, errorReason) => ({
      at: 'setup',
      request,
      httpStatus: status,
      errorReason,
    });
    // The refusal proves that the run created no category, so the cleanup deletes none.
    const refused = await run(t, { fault: (number) => number === 1 && status });
    assert.equal(refused.evidence.outcome, `http-${status}`);
    assert.equal(refused.evidence.status, 'stopped');
    assert.deepEqual(
      refused.written.stoppedBy,
      stoppedBy('write schemas', 'writeFault'),
    );
    assert.equal(refused.directory.writes.length, 1);

    // The insert is accepted, and a read of the wait for the category meets the limit.
    const waiting = await run(t, {
      lagMs: 3000,
      readFault: (call, written, now) =>
        written === 1 && now === 2000 && status,
    });
    assert.equal(waiting.evidence.outcome, `http-${status}`);
    assert.equal(waiting.evidence.status, 'failed');
    assert.deepEqual(
      waiting.written.stoppedBy,
      stoppedBy('read schemas', 'readFault'),
    );
    assert.deepEqual(
      waiting.directory.writes.map(({ method }) => method),
      ['POST', 'DELETE'],
    );
    assertRestored(waiting, String(status));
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
    ['/users/', 'status, unit, password change, values, final read'],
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
  const result = await run(t, { keepsStatus: true, lagMs: 2000 });
  assertRestored(result, 'kept status');
  const { findings } = result.evidence;
  for (const name of ['patchUnknownUnit', 'updateUnknownUnit']) {
    assert.equal(findings[name].answer, 'HTTP 400 invalid');
    assert.equal(findings[name].statusChanged, true);
    assert.equal(findings[name].unitChanged, false);
  }
  // Each read lags, so the first 2 of the 16 reads still show the active user.
  assert.equal(stepOf(result.evidence, 7).reads, 16);
  assert.equal(stepOf(result.evidence, 7).readsWithChangedStatus, 14);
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

test('a state that no read shows in 120 seconds ends the steps', async (t) => {
  // The slowest change of the live runs needed 61.2 seconds.
  const slow = await run(t, {
    delayMs: (number) => (number === 2 ? 119_500 : 0),
  });
  assert.equal(slow.evidence.status, 'passed');
  assert.equal(stepOf(slow.evidence, 1).shownAfterSeconds, 120);

  const { evidence, directory } = await run(t, { staleUser: true });
  assert.equal(evidence.outcome, 'step-1-not-shown');
  assert.equal(evidence.status, 'failed');
  assert.equal(stepOf(evidence, 1).reads, 121);
  assert.equal(evidence.findings.suspend.answer, 'yes');
  assert.equal(evidence.findings.suspend.shownAfterSeconds, null);
  assert.equal(directory.state().user.suspended, false);
});

/** Change what the reads show, from the time of one write on. */
const viewSince = (write, change) => {
  let since;
  return (user, written, now) => {
    if (written < write) return user;
    since ??= now;
    return { ...user, ...change(now - since) };
  };
};

test('one field alone never shows the whole state', async (t) => {
  // Write 6 is step 5. Its status shows at once, and its unit and its values 3 seconds later.
  const { evidence } = await run(t, {
    view: viewSince(6, (ms) =>
      ms < 3000 ? { orgUnitPath: '/', customSchemas: undefined } : {},
    ),
  });
  assert.equal(stepOf(evidence, 5).shownAfterSeconds, 3);

  // One attribute keeps its value after the restore.
  const left = { customSchemas: { [CATEGORY]: { Two: 'left' } } };
  const kept = await run(t, {
    view: viewSince(RESTORE_WRITES.at(-1), () => left),
  });
  assert.equal(kept.evidence.restored, false);
  assert.equal(kept.evidence.finalRead.holdsValue, true);
  assert.equal(kept.evidence.finalRead.heldForSeconds, 0);
  assert.match(kept.warnings[0], /Not proven: values, final read\./);
});

test('a break of the final read starts the hold again', async (t) => {
  const result = await run(t, {
    view: viewSince(RESTORE_WRITES.at(-1), (ms) =>
      ms === 30_000 ? { suspended: true } : {},
    ),
  });
  assertRestored(result, 'break');
  const { cleanup, finalRead } = result.evidence;
  assert.equal(finalRead.heldForSeconds, 65);
  assert.deepEqual(
    cleanup.find((entry) => entry.wait === 'final read'),
    { wait: 'final read', seconds: 96, reads: 97, shownAfterSeconds: 31 },
  );
});

test('a lost write that lands minutes later never confirms the restore', async (t) => {
  // Write 1 inserts the category. The writes 2, 5, and 6 change the status, the unit, and all.
  for (const at of [1, 2, 5, 6])
    for (const lateMs of [20_000, 90_000, 240_000]) {
      const result = await run(t, {
        lateMs,
        fault: (number) => number === at && 'late',
      });
      const label = `write ${at} after ${lateMs} ms`;
      assertRestored(result, label);
      const rounds = result.evidence.cleanup.filter(
        (entry) => entry.part === 'category',
      ).length;
      assert.equal(rounds, at === 1 ? 2 : 1, label);
    }
});

test('the later read decides at its first answer', async (t) => {
  // From the later read on, the first answer shows a suspended user and the next one does not.
  let answers = 0;
  const { evidence } = await run(t, {
    view: viewSince(RESTORE_WRITES.at(-1), (ms) =>
      ms > 200_000 && (answers += 1) === 1 ? { suspended: true } : {},
    ),
  });
  assert.equal(evidence.restored, true);
  assert.equal(
    evidence.cleanup.filter((entry) => entry.part === 'status').length,
    2,
  );

  // No answer proves nothing. Each later read leaves more than 200 seconds after a write.
  let lastWrite;
  const silent = await run(t, {
    onWrite: (number, call) => (lastWrite = call.now),
    readFault: (call, written, now) =>
      now - lastWrite > 200_000 && call.path.includes('/users/') && 503,
  });
  assert.equal(silent.evidence.restored, false);
  assert.equal(silent.evidence.finalRead.active, true);
  assert.equal(silent.evidence.finalRead.later.active, null);
  assert.match(silent.warnings[0], /later read/);
});

test('the command line passes the stop signal and sets the exit code', async (t) => {
  const passed = await runCommand(t, main, accountCheck);
  assert.equal(passed.exitCode, undefined);
  assert.equal(passed.printed.status, 'passed');
  // Write 4 is step 3.
  const stopped = await runCommand(t, main, accountCheck, {
    onWrite: (number) => number === 4 && process.kill(process.pid, 'SIGTERM'),
  });
  assert.equal(stopped.exitCode, 1);
  assert.equal(stopped.printed.outcome, 'stop-SIGTERM');
  assert.equal(stopped.directory.writes.length, 7);
  assert.equal(stopped.directory.state().user.suspended, false);
});
