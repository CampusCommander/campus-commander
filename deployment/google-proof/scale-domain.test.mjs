/**
 * Unit tests of the scale domain script.
 * The fake Directory answers every request, so each test runs without network.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BASE_URL,
  CLIENT_ID,
  connect,
  httpError,
  runCommand,
} from './user-account-fixture.mjs';
import {
  DOMAIN,
  ROOT,
  SUBJECT,
  createDomain,
} from './scale-domain-fixture.mjs';

const { SCHEMA_SCOPE, USER_SCOPE } = await import('./user-clear-live.mjs');
const { stopOnSignals } = await import('./user-account-live.mjs');
const {
  CATEGORY,
  fingerprint,
  main,
  personOf,
  requireRequest,
  runScale,
  unitsOf,
} = await import('./scale-domain.mjs');

const users = `${BASE_URL}/users`;
const units = `${BASE_URL}/customer/my_customer/orgunits`;
const schemas = `${BASE_URL}/customer/my_customer/schemas`;
const scope = {
  baseUrl: BASE_URL,
  domain: DOMAIN,
  root: ROOT,
  subject: SUBJECT,
  outside: new Set(['real-7', 'id:real-unit'].map(fingerprint)),
};
/** Each request below is a good one. A test changes the one value that its guard decides on. */
const createUser = (change) => ({
  method: 'POST',
  url: users,
  data: { ...personOf(7, scope), ...change },
});
const deleteUser = (change) => {
  const fresh = {
    id: 'test-7',
    primaryEmail: `cc-test-7@${DOMAIN}`,
    orgUnitPath: `${ROOT}/CC School 1`,
    isAdmin: false,
    isDelegatedAdmin: false,
    suspended: false,
    archived: false,
    ...change,
  };
  const url = `${users}/${encodeURIComponent(fresh.id)}`;
  return { method: 'DELETE', url, fresh };
};
const createUnit = (parentOrgUnitPath, name) => ({
  method: 'POST',
  url: units,
  data: { name, parentOrgUnitPath },
});
const deleteUnit = (orgUnitPath, orgUnitId = 'id:test-unit') => ({
  method: 'DELETE',
  url: `${units}/${orgUnitId}`,
  fresh: { orgUnitId, orgUnitPath },
});
const fields = [
  { fieldName: 'House', fieldType: 'STRING' },
  { fieldName: 'Locker', fieldType: 'INT64' },
  { fieldName: 'Joined', fieldType: 'DATE' },
  { fieldName: 'Bus', fieldType: 'BOOL' },
  { fieldName: 'Clubs', fieldType: 'STRING', multiValued: true },
];
const createCategory = (change) => ({
  method: 'POST',
  url: schemas,
  data: { schemaName: CATEGORY, fields, ...change },
});
const deleteCategory = (change) => ({
  method: 'DELETE',
  url: `${schemas}/${CATEGORY}`,
  fresh: { schemaName: CATEGORY, fields, ...change },
});

const admits = (request, change) =>
  assert.doesNotThrow(
    () => requireRequest(request, { ...scope, ...change }),
    JSON.stringify(request),
  );
const refuses = (request, reason, change) =>
  assert.throws(
    () => requireRequest(request, { ...scope, ...change }),
    { code: `refused-${reason}` },
    JSON.stringify(request),
  );

test('guard: a test user, a test unit, and the category take their writes', () => {
  admits(createUser());
  admits(deleteUser());
  admits(deleteUser({ suspended: true }));
  admits(deleteUser({ archived: true }));
  admits(createUnit(ROOT, 'CC School 1'));
  admits(deleteUnit(`${ROOT}/CC School 1`));
  admits(createCategory());
  admits(deleteCategory());
  for (const url of [users, units, schemas]) admits({ method: 'GET', url });
  admits({ method: 'GET', url: `${users}/test-7` });
  admits({ method: 'GET', url: `${users}/cc-test-7%40${DOMAIN}` });
});

test('guard: an outside ID is refused always, also with a test address inside the root', () => {
  refuses(deleteUser({ id: 'real-7' }), 'outside-id');
  refuses(deleteUnit(`${ROOT}/CC School 1`, 'id:real-unit'), 'outside-id');
  refuses({ method: 'GET', url: `${users}/real-7` }, 'read');
});

test('guard: an address, an alias, or a path in place of an ID takes no delete', () => {
  // Google also finds a user by an address and by an alias, and a unit by its path.
  for (const id of [SUBJECT, `real-alias@${DOMAIN}`, 'a/b', '..', ''])
    refuses(deleteUser({ id }), 'id');
  // Only a plain text is an ID.
  for (const id of [
    'campus-commander-root',
    'Real Staff',
    'id:x/y',
    'id:',
    '',
    ['id:real-unit'],
  ])
    refuses(deleteUnit(`${ROOT}/CC School 1`, id), 'id');
  for (const key of [SUBJECT, `real-alias@${DOMAIN}`, 'test-7/aliases'])
    refuses(
      { method: 'GET', url: `${users}/${encodeURIComponent(key)}` },
      'read',
    );
});

test('guard: an outside address inside the root takes no create and no delete', () => {
  for (const primaryEmail of [
    `real-7@${DOMAIN}`,
    'cc-test-7@other.example.org',
    `cc-test-7@${DOMAIN}.other.example.org`,
    `cc-test-7x@${DOMAIN}`,
    `xcc-test-7@${DOMAIN}`,
    `cc-test-@${DOMAIN}`,
    `cc-test-7@${DOMAIN}@${DOMAIN}`,
    'cc-test-7',
  ]) {
    refuses(createUser({ primaryEmail }), 'address');
    refuses(deleteUser({ primaryEmail }), 'address');
  }
  // Only a text is an address.
  refuses(createUser({ primaryEmail: [`cc-test-7@${DOMAIN}`] }), 'address');
});

test('guard: a test address outside the root takes no create and no delete', () => {
  for (const orgUnitPath of [
    '/Real Staff',
    `/Real Staff${ROOT}/x`,
    `x${ROOT.slice(1)}/x`,
    `/x${ROOT.slice(2)}/x`,
  ]) {
    refuses(createUser({ orgUnitPath }), 'unit');
    refuses(deleteUser({ orgUnitPath }), 'unit');
  }
  // Google puts a user without a unit into the top unit of the domain.
  refuses(createUser({ orgUnitPath: undefined }), 'unit');
});

test('guard: the root itself takes no unit write', () => {
  refuses(deleteUnit(ROOT), 'unit');
  refuses(deleteUnit(ROOT.toUpperCase()), 'unit');
  refuses(createUnit('', 'campus-commander-root'), 'unit');
  refuses(createUnit('', 'campus-commander-root/x'), 'unit');
  for (const method of ['PATCH', 'PUT'])
    for (const path of [ROOT, `${ROOT}/CC School 1`])
      refuses({ ...deleteUnit(path), method, data: { name: 'x' } }, 'kind');
});

test('guard: the unit /campus-commander-root-2 is outside the root', () => {
  for (const near of [`${ROOT}-2`, `${ROOT}-2/CC School 1`]) {
    refuses(createUser({ orgUnitPath: near }), 'unit');
    refuses(deleteUser({ orgUnitPath: near }), 'unit');
    refuses(createUnit(near, 'x'), 'unit');
    refuses(deleteUnit(near), 'unit');
  }
});

test('guard: other letter case changes no decision', () => {
  const path = '/Campus-Commander-ROOT/cc school 1';
  const primaryEmail = `CC-Test-7@${DOMAIN.toUpperCase()}`;
  admits(createUser({ orgUnitPath: path, primaryEmail }));
  admits(deleteUser({ orgUnitPath: path, primaryEmail }));
  admits(createUnit('/CAMPUS-commander-root', 'x'));
  admits(deleteUnit(path));
  admits(deleteUnit(`${ROOT}/x`), { root: ROOT.toUpperCase() });
  refuses(deleteUser({ orgUnitPath: '/REAL STAFF' }), 'unit');
  // An outside ID in other letters stays an outside ID.
  refuses(deleteUser({ id: 'REAL-7' }), 'outside-id');
  refuses(deleteUnit(path, 'id:Real-Unit'), 'outside-id');
  refuses({ method: 'GET', url: `${users}/Real-7` }, 'read');
});

test('guard: an encoded path takes no write', () => {
  for (const path of [
    `${ROOT}%2FCC School 1`,
    `${ROOT}/%2e%2e/Real Staff`,
    `${ROOT}/..%2FReal Staff`,
    `${ROOT}/../Real Staff`,
    `${ROOT}/./x`,
    `${ROOT}/..\\Real Staff`,
  ]) {
    refuses(createUser({ orgUnitPath: path }), 'unit');
    refuses(deleteUser({ orgUnitPath: path }), 'unit');
    refuses(createUnit(path, 'x'), 'unit');
    refuses(deleteUnit(path), 'unit');
  }
  for (const name of ['..', '%2e%2e', '../../Real Staff', 'a/b'])
    refuses(createUnit(ROOT, name), 'unit');
  // The URL of a delete holds the ID of the read, and never a path.
  for (const path of [
    '/campus-commander-root/CC%20School%201',
    '/Real%20Staff',
    '/campus-commander-root%2F..%2FReal%20Staff',
    '',
  ])
    refuses(
      { ...deleteUnit(`${ROOT}/CC School 1`), url: `${units}${path}` },
      'kind',
    );
});

test('guard: an empty path takes no write', () => {
  for (const path of ['/', '//', `${ROOT}/`, `${ROOT}//x`, `/${ROOT}/x`]) {
    refuses(createUser({ orgUnitPath: path }), 'unit');
    refuses(deleteUser({ orgUnitPath: path }), 'unit');
    refuses(deleteUnit(path), 'unit');
  }
  for (const path of ['', null, undefined])
    refuses(createUser({ orgUnitPath: path }), 'unit');
  refuses(createUnit(ROOT, ''), 'unit');
  // An empty root admits nothing. It never admits the whole domain.
  for (const root of ['', '/', undefined]) {
    refuses(createUser(), 'unit', { root });
    refuses(deleteUser(), 'unit', { root });
    refuses(deleteUnit(`${ROOT}/CC School 1`), 'unit', { root });
  }
});

test('guard: a delete needs a fresh read of the same user', () => {
  refuses({ ...deleteUser(), fresh: undefined }, 'kind');
  refuses({ ...deleteUser(), url: `${users}/test-8` }, 'kind');
  refuses({ ...deleteUnit(`${ROOT}/x`), fresh: undefined }, 'kind');
  refuses({ ...deleteCategory(), fresh: undefined }, 'category');
});

test('guard: an administrator, the subject, and an incomplete read take no delete', () => {
  refuses(deleteUser({ isAdmin: true }), 'user-is-administrator');
  refuses(deleteUser({ isDelegatedAdmin: true }), 'user-is-administrator');
  refuses(deleteUser({ aliases: [SUBJECT] }), 'user-is-delegated-subject');
  for (const name of ['primaryEmail', 'orgUnitPath', 'isAdmin', 'suspended'])
    refuses(deleteUser({ [name]: undefined }), 'account-read-incomplete');
});

test('guard: no administrator, alias, group, role, domain, or change request leaves', () => {
  const user = `${users}/test-7`;
  const customer = `${BASE_URL}/customer/my_customer`;
  const { fresh } = deleteUser();
  for (const [method, url] of [
    ['PATCH', user],
    ['PUT', user],
    ['POST', `${user}/makeAdmin`],
    ['POST', `${user}/undelete`],
    ['POST', `${user}/signOut`],
    ['POST', `${user}/aliases`],
    ['DELETE', `${user}/aliases/x`],
    ['PUT', `${user}/photos/thumbnail`],
    ['DELETE', users],
    ['POST', `${BASE_URL}/groups`],
    ['POST', `${BASE_URL}/groups/x/members`],
    ['POST', `${customer}/roleassignments`],
    ['POST', `${customer}/roles`],
    ['POST', `${customer}/domains`],
    ['PUT', `${schemas}/${CATEGORY}`],
    ['DELETE', schemas],
  ])
    refuses({ method, url, fresh, data: { suspended: true } }, 'kind');
  for (const url of [
    `${BASE_URL}/groups`,
    `${BASE_URL}/group/test-7`,
    `${user}/aliases`,
    `${units}/x`,
  ])
    refuses({ method: 'GET', url }, 'read');
});

test('guard: a create holds only the fields of a made-up person', () => {
  const values = personOf(7, scope).customSchemas[CATEGORY];
  for (const change of [
    { recoveryEmail: 'x@example.org' },
    { recoveryPhone: '+15550100' },
    { phones: [] },
    { emails: [] },
    { isAdmin: true },
    { name: { givenName: 'x', familyName: 'x', displayName: 'x' } },
    { customSchemas: { RealCategory: { x: 1 } } },
    { customSchemas: { [CATEGORY]: values, RealCategory: { x: 1 } } },
    { customSchemas: { [CATEGORY]: { ...values, Other: 'x' } } },
  ])
    refuses(createUser(change), 'body');
  refuses({ ...createUnit(ROOT, 'x'), data: { parentOrgUnitId: 'x' } }, 'body');
  // This parameter lets Google replace an account that exists.
  const params = { resolveConflictAccount: true };
  refuses({ ...createUser(), params }, 'parameter');
});

test('guard: only the category CcScale with its own five fields takes a write', () => {
  assert.equal(CATEGORY, 'CcScale');
  for (const change of [
    { schemaName: 'RealCategory' },
    { fields: fields.slice(1) },
    { fields: [...fields, { fieldName: 'Real', fieldType: 'STRING' }] },
    { fields: fields.map((field) => ({ ...field, fieldType: 'STRING' })) },
  ]) {
    refuses(createCategory(change), 'category');
    refuses(deleteCategory(change), 'category');
  }
  const url = `${schemas}/RealCategory`;
  refuses({ ...deleteCategory(), url }, 'kind');
  // The order of the fields in an answer decides nothing.
  admits(deleteCategory({ fields: [...fields].reverse() }));
});

const numbers = (length) => Array.from({ length }, (_, index) => index + 1);

test('the district has 40 units, 1,850 students, and 150 staff with made-up names', () => {
  const tree = unitsOf(ROOT);
  const people = numbers(2000).map((number) => personOf(number, scope));
  const distinct = (values) => new Set(values).size;
  assert.equal(distinct(tree), 40);
  assert.deepEqual(
    [tree[1], tree[2], tree.at(-1)],
    ['1/Staff', '1/Kindergarten', '4/Grade 7'].map(
      (name) => `${ROOT}/CC School ${name}`,
    ),
  );
  assert.deepEqual(people[4], {
    primaryEmail: `cc-test-5@${DOMAIN}`,
    name: { givenName: 'José', familyName: 'Ash-Birch' },
    orgUnitPath: `${ROOT}/CC School 1`,
    suspended: true,
    customSchemas: {
      CcScale: {
        House: 'Red',
        Locker: 5,
        Joined: '2023-09-01',
        Bus: true,
        Clubs: [{ value: 'Chess' }, { value: 'Choir' }],
      },
    },
  });
  assert.deepEqual(
    new Set(people.map((one) => one.orgUnitPath)),
    new Set(tree),
  );
  assert.equal(distinct(people.map((one) => one.primaryEmail)), 2000);
  const isStudent = (one) => /\/(Kindergarten|Grade \d)$/.test(one.orgUnitPath);
  assert.equal(people.filter(isStudent).length, 1850);
  assert.equal(people.filter((one) => one.suspended).length, 50);
  // Two people share one name. No other two do.
  const names = people.map(
    ({ name }) => `${name.givenName} ${name.familyName}`,
  );
  assert.equal(distinct(names), 1999);
  assert.equal(names[0], names[1]);
  const longest = Math.max(
    ...people.flatMap(({ name }) =>
      Object.values(name).map((part) => part.length),
    ),
  );
  assert.equal(longest, 40);

  // The seed of the first five users needs one unit and holds each special case.
  const first = people.slice(0, 5);
  assert.equal(distinct(first.map((one) => one.orgUnitPath)), 1);
  assert.deepEqual(first.map((one) => one.suspended).filter(Boolean), [true]);
  const text = names.slice(0, 5).join(' ');
  for (const part of [/ë/, /ú/, /'/, /\w-\w/, /\S{40}/])
    assert.match(text, part);
});

/** A fake domain and the commands against it. The clock goes on from one command to the next. */
async function setUp(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'cc-scale-domain-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = {
    output: join(dir, 'evidence.json'),
    baseline: join(dir, 'folder', 'outside.json'),
  };
  const domain = createDomain(options);
  const before = domain.outside();
  const printed = [];
  const run = async (command, limit, change) => {
    const result = await runScale(
      command,
      { subject: SUBJECT, serviceAccount: { client_id: CLIENT_ID } },
      {
        ...connect(domain, files),
        domain: DOMAIN,
        root: ROOT,
        limit,
        random: () => 0.5,
        log: (line) => printed.push(line),
        ...change,
      },
    );
    printed.push(JSON.stringify(result));
    return result;
  };
  return { domain, run, files, printed, before, options };
}

/** No request names an outside account, unit, or category, and none of them differs. */
function assertOutsideKept({ domain, before }, label) {
  assert.deepEqual(domain.outside(), before, label);
  const names = [
    ...before.users.flatMap((one) => [
      one.id,
      one.primaryEmail,
      ...(one.aliases ?? []),
    ]),
    ...before.units.flatMap((one) =>
      one.orgUnitPath === ROOT
        ? one.orgUnitId
        : [one.orgUnitId, one.orgUnitPath],
    ),
    ...before.categories.flatMap((one) => [one.schemaId, one.schemaName]),
  ];
  // A random password can hold any text, so it stays out of the search.
  const hide = (key, value) => (key === 'password' ? null : value);
  const sent = domain.calls
    .map(
      ({ url, params, data }) =>
        decodeURIComponent(url) + JSON.stringify([params, data], hide),
    )
    .join('\n');
  for (const name of names)
    assert.ok(!sent.includes(name), `${label}: no request names ${name}`);
}

const sentTo = ({ domain }, method, place) =>
  domain.writes.filter(
    (call) => call.method === method && call.path.includes(place),
  );
/** The largest number of calls that left in one second. */
const mostPerSecond = (calls) =>
  Math.max(
    ...calls.map(
      ({ now }, index) =>
        calls.slice(index).filter((call) => call.now < now + 1000).length,
    ),
  );
const none = { users: 0, units: 0, categories: 0 };

test('a seed against late lists, quota answers, and lost answers makes 2,000 test users', async (t) => {
  const faults = ['lost', 'late', 'dropped', 429, [403, 'quotaExceeded'], 503];
  const readFaults = [429, 'lost', [403, 'userRateLimitExceeded'], 500];
  let reads = 0;
  // Each eleventh write and each seventh read meets a fault, from the first write on.
  // A new category needed 43 seconds to show in a live run (2026-12-25).
  const setup = await setUp(t, {
    listLagMs: 90_000,
    unitLagMs: 43_000,
    fault: (number) => number % 11 === 1 && faults[Math.floor(number / 11) % 6],
    readFault: () =>
      (reads += 1) % 7 === 3 && readFaults[Math.floor(reads / 7) % 4],
  });
  const { domain, run, files, printed } = setup;
  const saved = [];
  const log = (line) => {
    printed.push(line);
    if (existsSync(files.output))
      saved.push(JSON.parse(readFileSync(files.output, 'utf8')).runs[0].status);
  };
  const result = await run('seed', 2000, { log });
  assert.equal(result.outcome, 'completed');
  assert.equal(result.status, 'passed');
  assertOutsideKept(setup, 'full seed');

  const made = new Map(
    domain.testUsers().map((one) => [one.primaryEmail, one]),
  );
  assert.equal(made.size, 2000);
  assert.equal(domain.everMade().length, 2000, 'no double user');
  for (const number of numbers(2000)) {
    const person = personOf(number, scope);
    const { primaryEmail, name, orgUnitPath, suspended, customSchemas } =
      made.get(person.primaryEmail);
    assert.deepEqual(
      { primaryEmail, name, orgUnitPath, suspended, customSchemas },
      person,
    );
  }
  assert.deepEqual(new Set(domain.testUnits()), new Set(unitsOf(ROOT)));

  // Google permits 10 new users and 1 new unit for each second.
  const creates = sentTo(setup, 'POST', '/users');
  assert.ok(mostPerSecond(creates) < 10);
  assert.equal(mostPerSecond(sentTo(setup, 'POST', '/orgunits')), 1);
  const lastUnit = sentTo(setup, 'POST', '/orgunits').at(-1);
  assert.ok(creates[0].now - lastUnit.now >= 43_000, 'all units show first');
  assert.equal(domain.mostOpen(), 1, 'one request at a time');
  for (const { scope: asked, method, path, params } of domain.calls) {
    assert.equal(
      asked,
      path.includes('/orgunits')
        ? 'https://www.googleapis.com/auth/admin.directory.orgunit'
        : path.includes('/schemas')
          ? SCHEMA_SCOPE
          : USER_SCOPE,
    );
    if (method === 'GET' && path.includes('/users'))
      assert.equal(params.projection, 'full');
  }

  // Each password is random, and it stays in its one request.
  const passwords = creates.map(({ data }) => data.password);
  assert.equal(new Set(passwords).size, creates.length);
  assert.ok(passwords.every((password) => password.length === 32));
  const written = await readFile(files.output, 'utf8');
  const texts = [
    written,
    await readFile(files.baseline, 'utf8'),
    ...printed,
  ].join();
  assert.ok(!passwords.some((password) => texts.includes(password)));

  assert.deepEqual(JSON.parse(written).runs, [result]);
  assert.equal(
    Object.keys(JSON.parse(written)).join(' '),
    'schemaVersion check customerId subject clientId scopes command limitations runs',
  );
  assert.equal(
    Object.keys(result).join(' '),
    'command status outcome recordedAt sourceRevision nodeVersion limit counts outside requests quotaWaitMs createUsersSeconds untilListShowsAllSeconds stoppedBy durationMs',
  );
  const { counts, outside, requests, untilListShowsAllSeconds } = result;
  assert.equal(counts.users, 2000);
  assert.equal(counts.units, 40);
  assert.deepEqual(counts.byState, { active: 1950, suspended: 50 });
  assert.deepEqual(counts.byCategory, { CcScale: 2000 });
  assert.deepEqual(outside, {
    users: 12,
    units: 209,
    categories: 2,
    comparedWith: result.recordedAt,
    differences: none,
  });
  assert.ok(result.createUsersSeconds >= 249);
  assert.ok(untilListShowsAllSeconds >= 89 && untilListShowsAllSeconds <= 101);
  const answers = requests['create user'];
  assert.equal(answers.sent, creates.length);
  assert.ok(answers.quotaAnswers > 50 && answers.withoutAnswer > 50);
  assert.ok(result.quotaWaitMs > 0);
  // A process that somebody kills leaves this status in the file.
  assert.deepEqual([...new Set(saved)], ['unfinished']);

  // A second seed creates only what is missing.
  setup.options.fault = setup.options.readFault = undefined;
  await domain.sleep(90_000);
  const sentBefore = domain.writes.length;
  const again = await run('seed', 2000);
  assert.equal(again.status, 'passed');
  assert.equal(domain.writes.length, sentBefore, 'nothing is missing');
  assert.equal(again.durationMs, 0, 'and nothing waits');
  assert.equal(again.untilListShowsAllSeconds, null);
});

test('a second seed creates the missing users only, and the evidence keeps both runs', async (t) => {
  const setup = await setUp(t);
  const { domain, run, files } = setup;
  assert.equal((await run('seed', 30)).status, 'passed');
  const [gone] = domain.testUsers();
  await domain.request('', { method: 'DELETE', url: `${users}/${gone.id}` });
  const before = domain.writes.length;
  assert.equal((await run('seed', 32)).status, 'passed');
  assert.deepEqual(
    domain.writes.slice(before).map(({ data }) => data.primaryEmail),
    [gone.primaryEmail, `cc-test-31@${DOMAIN}`, `cc-test-32@${DOMAIN}`],
  );
  const { runs } = JSON.parse(await readFile(files.output, 'utf8'));
  assert.deepEqual(
    runs.map((one) => one.limit),
    [30, 32],
  );
  // Each run compares with the fingerprint from before the first write.
  assert.equal(runs[1].outside.comparedWith, runs[0].recordedAt);
});

test('a stopped seed continues without a double user', async (t) => {
  // Write 1 creates the category, the writes 2 to 9 the units, and the writes 10 to 69 the users.
  for (const at of [1, 2, 9, 10, 37, 69])
    for (const fault of [undefined, 'lost', 'late', 'dropped'])
      for (const how of ['signal', 'kill']) {
        const label = `${how} at write ${at}: ${fault}`;
        const events = new EventEmitter();
        let killed = false;
        const setup = await setUp(t, {
          listLagMs: 90_000,
          unitLagMs: 43_000,
          fault: (number) => number === at && fault,
          onWrite: (number) => {
            if (number !== at) return;
            if (how === 'signal') events.emit('SIGTERM');
            else killed = true;
          },
        });
        const { domain, run } = setup;
        const sleep = async (ms) => {
          if (killed) throw new Error('killed');
          await domain.sleep(ms);
        };
        const stopSignal = stopOnSignals(events);
        const first = await run('seed', 60, { sleep, stopSignal });
        assert.equal(first.status, 'failed', label);
        assert.equal(domain.writes.length, at, label);
        // The list still misses the last users.
        const second = await run('seed', 60);
        domain.settle();
        assert.equal(second.status, 'passed', label);
        const made = domain.everMade().map((one) => one.primaryEmail);
        assert.equal(made.length, 60, label);
        assert.equal(new Set(made).size, 60, label);
        assert.equal(domain.testUnits().length, 8, label);
        assertOutsideKept(setup, label);
      }
});

test('the live order: five users and one unit, the remove, the check, the seed, the check', async (t) => {
  const setup = await setUp(t, { listLagMs: 40_000, unitLagMs: 5000 });
  const { domain, run, files } = setup;
  const first = await run('seed', 5);
  assert.equal(first.status, 'passed');
  assert.equal(domain.testUsers().length, 5);
  assert.deepEqual(domain.testUnits(), [`${ROOT}/CC School 1`]);
  assert.ok(domain.categories().includes(CATEGORY));
  assert.deepEqual(first.requests['create user'], {
    sent: 5,
    accepted: 5,
    quotaAnswers: 0,
    withoutAnswer: 0,
  });
  const [category, unit, user] = domain.writes;
  assert.deepEqual(category.data, {
    schemaName: 'CcScale',
    displayName: 'CC scale',
    fields: fields.map(({ fieldName, fieldType, multiValued = false }) => ({
      fieldName,
      fieldType,
      displayName: `CC ${fieldName}`,
      multiValued,
      readAccessType: 'ADMINS_AND_SELF',
    })),
  });
  assert.ok(user.now - unit.now >= 5000, 'the late list shows the unit first');

  assert.equal((await run('remove', 5)).status, 'passed');
  assert.deepEqual([...domain.testUsers(), ...domain.testUnits()], []);
  assert.ok(!domain.categories().includes(CATEGORY));

  const written = domain.writes.length;
  const empty = await run('verify');
  assert.equal(empty.status, 'passed');
  assert.deepEqual(empty.counts, {
    users: 0,
    units: 0,
    byUnit: {},
    byState: { active: 0, suspended: 0 },
    byCategory: { CcScale: 0 },
  });
  assert.equal(domain.writes.length, written, 'verify writes nothing');
  assert.equal(empty.durationMs, 0, 'and waits for nothing');

  assert.equal((await run('seed', 200)).status, 'passed');
  const { status, counts, outside } = await run('verify');
  assert.equal(status, 'passed');
  assert.deepEqual([counts.users, counts.units], [200, 40]);
  assert.equal(counts.byUnit['/CC School 1'], 5);
  assert.equal(counts.byUnit['/CC School 1/Staff'], 33);
  assert.deepEqual(counts.byState, { active: 195, suspended: 5 });
  assert.deepEqual(outside, {
    users: 12,
    units: 209,
    categories: 2,
    comparedWith: first.recordedAt,
    differences: none,
  });
  assertOutsideKept(setup, 'live order');
  // Only a seed writes to the evidence file.
  const { runs } = JSON.parse(await readFile(files.output, 'utf8'));
  assert.deepEqual(
    runs.map((one) => one.command),
    ['seed', 'seed'],
  );
});

test('test users that the app changed inside the root still count and still go', async (t) => {
  // Google can also hold no category at all.
  const { domain, run } = await setUp(t, { categories: [] });
  await run('seed', 8);
  const change = (number, values) =>
    domain.change('users', `cc-test-${number}@${DOMAIN}`, values);
  change(1, { orgUnitPath: ROOT, suspended: true });
  change(2, {
    orgUnitPath: `${ROOT}/CC School 2`,
    customSchemas: undefined,
  });
  const { status, counts, outside } = await run('verify');
  assert.equal(status, 'passed');
  assert.equal(outside.categories, 0);
  assert.deepEqual(counts, {
    users: 8,
    units: 2,
    byUnit: { 'another unit': 1, '/CC School 1': 3, '/CC School 2': 4 },
    byState: { active: 6, suspended: 2 },
    byCategory: { CcScale: 7 },
  });
  assert.equal((await run('remove', 8)).status, 'passed');
  assert.deepEqual(
    [...domain.testUsers(), ...domain.testUnits(), ...domain.categories()],
    [],
  );
});

test('a remove keeps the units while the list still shows a deleted user', async (t) => {
  const { domain, run, options } = await setUp(t);
  await run('seed', 5);
  await domain.sleep(3_600_000);
  options.listLagMs = 3_600_000;
  assert.equal((await run('remove', 5)).outcome, 'delete-user-not-shown');
  assert.equal(domain.testUsers().length, 0);
  assert.equal(domain.testUnits().length, 1);
});

test('a remove deletes no more users than its limit and keeps their units', async (t) => {
  const setup = await setUp(t, { listLagMs: 90_000, unitLagMs: 5000 });
  const { domain, run, options } = setup;
  await run('seed', 60);
  const part = await run('remove', 7);
  assert.equal(part.status, 'passed');
  assert.equal(part.requests['delete user'].accepted, 7);
  assert.equal(domain.testUsers().length, 53);
  assert.equal(domain.testUnits().length, 8);
  assert.ok(domain.categories().includes(CATEGORY));

  // The list still shows three users that are gone. They do not count as deleted.
  const byAddress = (left, right) =>
    left.primaryEmail < right.primaryEmail ? -1 : 1;
  for (const { id } of domain.testUsers().sort(byAddress).slice(0, 3)) {
    await domain.request('', { method: 'DELETE', url: `${users}/${id}` });
    await domain.sleep(1000);
  }
  const next = await run('remove', 7);
  assert.equal(next.requests['delete user'].accepted, 7);
  assert.equal(domain.testUsers().length, 43);

  const faults = ['lost', 'late', 'dropped', 429, 503];
  options.fault = (number) => number % 5 === 0 && faults[(number / 5) % 5];
  assert.equal((await run('remove', 1000)).status, 'passed');
  assert.deepEqual([...domain.testUsers(), ...domain.testUnits()], []);
  assert.ok(!domain.categories().includes(CATEGORY));
  assert.ok(mostPerSecond(sentTo(setup, 'DELETE', '/users/')) <= 5);
  assert.equal(mostPerSecond(sentTo(setup, 'DELETE', '/orgunits/')), 1);
  assertOutsideKept(setup, 'remove');
});

test('a stopped remove continues', async (t) => {
  // The writes 1 to 69 are the seed. Then 60 users, 8 units, and the category go.
  for (const at of [70, 100, 129, 130, 137, 138])
    for (const fault of [undefined, 'lost', 'late']) {
      const label = `write ${at}: ${fault}`;
      const events = new EventEmitter();
      const setup = await setUp(t, {
        listLagMs: 70_000,
        fault: (number) => number === at && fault,
        onWrite: (number) => number === at && events.emit('SIGINT'),
      });
      const { domain, run } = setup;
      await run('seed', 60);
      const stopSignal = stopOnSignals(events);
      const first = await run('remove', 100, { stopSignal });
      assert.equal(first.status, 'failed', label);
      assert.equal(domain.writes.length, at, label);
      // No request follows the open one, until the last look 65 seconds later.
      const stoppedAt = domain.writes[at - 1].now;
      const next = domain.calls.find(({ now }) => now > stoppedAt);
      assert.ok(next.now - stoppedAt >= 65_000, label);
      assert.deepEqual(first.outside.differences, none, label);
      assert.equal((await run('remove', 100)).status, 'passed', label);
      assert.deepEqual(
        [...domain.testUsers(), ...domain.testUnits()],
        [],
        label,
      );
      assert.ok(!domain.categories().includes(CATEGORY), label);
      assertOutsideKept(setup, label);
    }
});

test('a stop signal in the read before a delete keeps the user', async (t) => {
  const events = new EventEmitter();
  let isRemove = false;
  const { domain, run } = await setUp(t, {
    readFault: ({ path }) => {
      if (isRemove && /\/users\/./.test(path)) events.emit('SIGTERM');
    },
  });
  await run('seed', 3);
  isRemove = true;
  const stopSignal = stopOnSignals(events);
  const { outcome } = await run('remove', 3, { stopSignal });
  assert.equal(outcome, 'stop-SIGTERM');
  assert.equal(domain.testUsers().length, 3);
});

test('a stopped run shows a difference outside the root, and an unread domain proves nothing', async (t) => {
  for (const [how, outcome] of [
    ['signal', 'stop-SIGTERM'],
    [412, 'http-412'],
  ]) {
    const events = new EventEmitter();
    let setup = null;
    setup = await setUp(t, {
      fault: (number) => number === 5 && how === 412 && 412,
      onWrite: (number) => {
        if (number !== 5) return;
        setup.domain.change('users', 'real-5', { suspended: true });
        if (how === 'signal') events.emit('SIGTERM');
      },
    });
    const stopSignal = stopOnSignals(events);
    const result = await setup.run('seed', 5, { stopSignal });
    assert.equal(result.outcome, outcome);
    assert.deepEqual(result.outside.differences, { ...none, users: 1 });
  }
  // The first look of a later run finds no difference. A last look that fails takes this back.
  const { domain, run, options } = await setUp(t);
  await run('seed', 5);
  const before = domain.writes.length;
  options.readFault = (call, written) => written > before && 500;
  const { status, outside } = await run('seed', 9);
  assert.equal(status, 'failed');
  assert.equal(outside.differences, null);
});

test('a wrong root, a wrong domain, and a strange root stop each command before its first write', async (t) => {
  const real = (change) => (domain) => domain.change('users', 'real-5', change);
  const inRoot = { orgUnitPath: ROOT };
  const cases = [
    ...[
      '',
      '/',
      '/Real Staff',
      `${ROOT}-2`,
      `${ROOT}/`,
      `${ROOT}/CC School 1`,
      `${ROOT}/../Real Staff`,
      `/Real Staff${ROOT}`,
      ROOT.slice(1),
      undefined,
    ].map((root) => ['wrong-root', { root }]),
    ...['', 'other.example.org', `${DOMAIN}@x`, `x.${DOMAIN}`, undefined].map(
      (domain) => ['wrong-domain', { domain }],
    ),
    [
      'root-not-found',
      {},
      (domain) => domain.change('orgunits', ROOT, { orgUnitPath: '/moved' }),
    ],
    [
      'subject-not-outside',
      {},
      (domain) => domain.change('users', 'real-1', inRoot),
    ],
    ['root-holds-another-user', {}, real(inRoot)],
    [
      'root-holds-another-user',
      {},
      real({ orgUnitPath: `${ROOT.toUpperCase()}/x` }),
    ],
    [
      'test-address-outside-root',
      {},
      real({ primaryEmail: `cc-test-9@${DOMAIN}` }),
    ],
    [
      'test-address-outside-root',
      {},
      real({ aliases: [`cc-test-9@${DOMAIN}`] }),
    ],
    [
      'test-address-outside-root',
      {},
      real({ nonEditableAliases: [`cc-test-9@${DOMAIN}`] }),
    ],
    ...['id', 'primaryEmail', 'orgUnitPath'].map((name) => [
      'user-list-incomplete',
      {},
      real({ [name]: undefined }),
    ]),
    [
      'root-holds-another-unit',
      {},
      (domain) =>
        domain.change('orgunits', '/Real Unit 9', {
          orgUnitPath: `${ROOT}/Real Unit 9`,
        }),
    ],
    [
      'category-differs',
      {},
      (domain) =>
        domain.add('schemas', {
          schemaId: 'x',
          schemaName: 'ccscale',
          fields: [],
        }),
    ],
  ];
  for (const [outcome, change, prepare] of cases)
    for (const command of ['seed', 'remove']) {
      const { domain, run } = await setUp(t);
      prepare?.(domain);
      const result = await run(command, 5, change);
      assert.equal(result.outcome, outcome, JSON.stringify(change));
      assert.equal(result.status, 'failed');
      assert.deepEqual(domain.writes, [], outcome);
      if (outcome.startsWith('wrong')) assert.deepEqual(domain.calls, []);
    }
  // The same unit in other letter case is no other root.
  const { run } = await setUp(t);
  const root = ROOT.toUpperCase();
  assert.equal((await run('seed', 5, { root })).status, 'passed');
});

test('a page of the user list that fails stops the command before its first write', async (t) => {
  for (const [status, outcome] of [
    [500, 'read-failed'],
    [403, 'http-403'],
    [412, 'http-412'],
    [429, 'quota-time-limit'],
  ]) {
    const { domain, run } = await setUp(t, { readFault: () => status });
    assert.equal((await run('seed', 5)).outcome, outcome);
    assert.deepEqual(domain.writes, [], outcome);
  }
});

test('a real account that somebody moves into the root during a run keeps its state', async (t) => {
  for (const change of [
    { orgUnitPath: `${ROOT}/CC School 1` },
    {
      orgUnitPath: `${ROOT}/CC School 1`,
      primaryEmail: `cc-test-61@${DOMAIN}`,
    },
  ])
    for (const at of [30, 100]) {
      const label = `write ${at}: ${JSON.stringify(change)}`;
      let setup = null;
      const onWrite = (number) =>
        number === at && setup.domain.change('users', 'real-5', change);
      setup = await setUp(t, { onWrite });
      const { domain, run } = setup;
      const seeded = await run('seed', 60);
      const removed = await run('remove', 1000);
      const { outcome, outside } = at === 30 ? seeded : removed;
      assert.equal(outcome, 'root-holds-another-user', label);
      assert.deepEqual(outside.differences, { ...none, users: 1 }, label);
      assert.equal(removed.outcome, 'root-holds-another-user', label);
      const kept = domain.outside().users.find((one) => one.id === 'real-5');
      assert.deepEqual(kept, { ...setup.before.users[4], ...change }, label);
      const sent = JSON.stringify(domain.calls.map(({ url }) => url));
      assert.ok(!sent.includes('real-5'), label);
    }
});

test('a real account that takes a test address as an alias during a seed ends it', async (t) => {
  let setup = null;
  // Write 4 creates the user 1. Google then refuses the user 5 and answers the real account.
  const onWrite = (number) =>
    number === 4 &&
    setup.domain.change('users', 'real-5', {
      aliases: [`cc-test-5@${DOMAIN}`],
    });
  setup = await setUp(t, { onWrite });
  const { outcome } = await setup.run('seed', 6);
  assert.equal(outcome, 'test-address-outside-root');
  // Write 8 is the refused create, and the user 6 never leaves.
  assert.equal(setup.domain.writes.length, 8);
});

test('a test user that somebody moves out or renames takes no delete', async (t) => {
  for (const [change, outcome] of [
    [{ orgUnitPath: '/Real Staff' }, 'refused-unit'],
    [{ orgUnitPath: `${ROOT}-2/CC School 1` }, 'refused-unit'],
    [{ primaryEmail: `real-new@${DOMAIN}` }, 'refused-address'],
    [{ isAdmin: true }, 'refused-user-is-administrator'],
  ]) {
    let setup = null;
    // The list of the remove shows the user inside the root. Its own read then shows the change.
    const onWrite = (number) =>
      number === 12 &&
      setup.domain.change('users', `cc-test-7@${DOMAIN}`, change);
    setup = await setUp(t, { onWrite });
    const { domain, run } = setup;
    await run('seed', 8);
    const { id } = domain
      .testUsers()
      .find((one) => /-7@/.test(one.primaryEmail));
    assert.equal((await run('remove', 100)).outcome, outcome);
    const deletes = sentTo(setup, 'DELETE', '/users/').map(({ path }) => path);
    assert.ok(deletes.length > 0 && !deletes.some((path) => path.endsWith(id)));
    assertOutsideKept(setup, outcome);
  }
});

test('an answer that shows another account admits no delete', async (t) => {
  const setup = await setUp(t);
  const { run, options, before } = setup;
  await run('seed', 3);
  for (const [seen, outcome] of [
    [before.users[4], 'refused-kind'],
    [{ id: 'real-5' }, 'refused-kind'],
    [{ id: before.users[4].primaryEmail }, 'refused-kind'],
    [{ aliases: [SUBJECT] }, 'refused-user-is-delegated-subject'],
    [{ orgUnitPath: undefined }, 'refused-account-read-incomplete'],
  ]) {
    options.view = (user) => ({ ...user, ...seen });
    const removed = await run('remove', 3);
    assert.equal(removed.outcome, outcome);
    assert.deepEqual(sentTo(setup, 'DELETE', ''), []);
    // The record counts no request that the guard refused.
    assert.equal(removed.requests['delete user'].sent, 0);
  }
});

test('a real unit that somebody moves into the root stops each command', async (t) => {
  // The seed sends the writes 1 to 7. Write 2 creates the unit, and write 12 deletes the last user.
  for (const at of [2, 12])
    for (const name of ['CC School 2', 'CC School 1/Real']) {
      const orgUnitPath = `${ROOT}/${name}`;
      let setup = null;
      const onWrite = (number) =>
        number === at &&
        setup.domain.change('orgunits', '/Real Unit 9', { orgUnitPath });
      setup = await setUp(t, { onWrite });
      const { domain, run, before } = setup;
      const outcomes = [];
      for (const command of ['seed', 'remove', 'seed'])
        outcomes.push((await run(command, 5)).outcome);
      const stopped = 'root-holds-another-unit';
      const first = at === 2 ? stopped : 'completed';
      assert.deepEqual(outcomes, [first, stopped, stopped], name);
      assert.equal(domain.writes.length, at, 'no later write');
      assert.equal(domain.outside().units.length, before.units.length);
    }
});

test('a 412 and a 403 without a quota reason stop the run at each kind of request', async (t) => {
  const kinds = [
    [1, 'create category'],
    [2, 'create unit'],
    [9, 'create user'],
    [14, 'delete user'],
    [17, 'delete unit'],
    [18, 'delete category'],
  ];
  for (const [fault, httpStatus] of [
    [412, 412],
    [[403, 'forbidden'], 403],
    [[403, 'dailyLimitExceeded'], 403],
    // The app repeats this answer. It names no quota, so it ends this script.
    [[403, 'backendError'], 403],
    [401, 401],
  ])
    for (const [at, kind] of kinds) {
      const setup = await setUp(t, {
        fault: (number) => number === at && fault,
      });
      const { domain, run } = setup;
      const results = [await run('seed', 6)];
      if (at > 9) results.push(await run('remove', 6));
      const { outcome, status, stoppedBy } = results.at(-1);
      assert.equal(outcome, `http-${httpStatus}`, `write ${at}`);
      assert.equal(status, 'failed');
      assert.equal(stoppedBy.httpStatus, httpStatus);
      assert.equal(stoppedBy.request, kind);
      assert.equal(domain.writes.length, at, 'no later write');
      assertOutsideKept(setup, `${httpStatus} at write ${at}`);
    }
});

test('a quota answer that does not end stops the run after 15 minutes', async (t) => {
  const { domain, run } = await setUp(t, {
    fault: (number) => number >= 5 && 429,
  });
  const { outcome, requests } = await run('seed', 5);
  assert.equal(outcome, 'quota-time-limit');
  assert.ok(requests['create user'].quotaAnswers > 5);
  const [first, last] = [domain.writes[4], domain.writes.at(-1)];
  assert.ok(last.now - first.now <= 900_000);
  assert.ok(last.now - first.now > 800_000);
});

test('a quota answer that names a time waits for this time', async (t) => {
  // Write 5 creates the third user.
  const { domain, run } = await setUp(t, {
    fault: (number) => number === 5 && [429, 'rateLimitExceeded', '40'],
  });
  assert.equal((await run('seed', 5)).status, 'passed');
  const [refused, next] = domain.writes.slice(4);
  assert.equal(next.data.primaryEmail, refused.data.primaryEmail);
  assert.ok(next.now - refused.now >= 40_000);
});

test('an address that Google keeps after a delete comes after all others', async (t) => {
  for (const [addressHoldMs, outcome, present] of [
    [300_000, 'completed', 60],
    [Infinity, 'address-in-use', 55],
  ]) {
    const setup = await setUp(t, { addressHoldMs });
    const { domain, run } = setup;
    await run('seed', 5);
    await run('remove', 5);
    assert.equal((await run('seed', 60)).outcome, outcome);
    assert.equal(domain.testUsers().length, present);
    assertOutsideKept(setup, outcome);
  }
});

test('a seed gives the addresses that Google keeps half an hour, also when there are many', async (t) => {
  const { run } = await setUp(t, { addressHoldMs: Infinity });
  await run('seed', 100);
  await run('remove', 100);
  const { outcome, durationMs } = await run('seed', 100);
  assert.equal(outcome, 'address-in-use');
  assert.ok(durationMs > 30 * 60_000 && durationMs < 35 * 60_000);
});

test('lost answers and old reads of single users make no double user', async (t) => {
  // A read that shows the user makes a second create needless.
  const prompt = await setUp(t, {
    fault: (number) => ({ 5: 'lost', 6: 429 })[number],
  });
  const { status, requests } = await prompt.run('seed', 5);
  assert.equal(status, 'passed');
  assert.deepEqual(requests['create user'], {
    sent: 6,
    accepted: 4,
    quotaAnswers: 1,
    withoutAnswer: 1,
  });

  const setup = await setUp(t, {
    readLagMs: 60_000,
    listLagMs: 60_000,
    fault: (number) => number % 3 === 0 && 'lost',
  });
  const { domain, run } = setup;
  assert.equal((await run('seed', 40)).status, 'passed');
  assert.equal(domain.everMade().length, 40);
  assert.equal((await run('remove', 40)).status, 'passed');
  assert.deepEqual([...domain.testUsers(), ...domain.testUnits()], []);
  assertOutsideKept(setup, 'old reads');
});

test('a run that outlasts a token takes a new one, and a long remove still waits for a late list', async (t) => {
  const { domain, run } = await setUp(t, { listLagMs: 90_000 });
  let tokens = 0;
  const clientFor = async (asked) => {
    const since = domain.clock();
    tokens += 1;
    return {
      request: async (options) => {
        if (domain.clock() - since >= 3_600_000)
          throw httpError(401, 'authError');
        return domain.request(asked, options);
      },
    };
  };
  const sleep = (ms) => domain.sleep(ms * 150);
  const result = await run('seed', 60, { clientFor, sleep });
  assert.equal(result.status, 'passed');
  assert.ok(result.durationMs > 3_600_000);
  // The deletes take 37 minutes. The half an hour for the list starts after them.
  const removed = await run('remove', 60, { clientFor, sleep });
  assert.equal(removed.outcome, 'completed');
  // A short run takes one token for each scope.
  tokens = 0;
  assert.equal((await run('seed', 5, { clientFor })).outcome, 'completed');
  assert.equal(tokens, 3);
});

test('a create that Google refuses again and again stops the run', async (t) => {
  const { run } = await setUp(t, { fault: (number) => number >= 5 && 400 });
  const { outcome, stoppedBy } = await run('seed', 5);
  assert.equal(outcome, 'create-user-failed');
  assert.deepEqual(stoppedBy, {
    request: 'create user',
    httpStatus: 400,
    errorReason: 'writeFault',
  });
});

test('a user that the list never shows ends the seed', async (t) => {
  const { run } = await setUp(t, {
    fault: (number) => number === 5 && 'ignored',
  });
  const { outcome, status } = await run('seed', 5);
  assert.equal(outcome, 'user-list-not-complete');
  assert.equal(status, 'failed');
});

test('a difference outside the root stops each command and shows counts only', async (t) => {
  for (const [kind, key, change, differences] of [
    ['users', 'real-5', { suspended: true }, { ...none, users: 1 }],
    ['users', 'real-5', { recoveryPhone: '+15550100' }, { ...none, users: 1 }],
    ['orgunits', '/Real Unit 9', { name: 'x' }, { ...none, units: 1 }],
    ['orgunits', ROOT, { orgUnitId: 'id:another' }, { ...none, units: 2 }],
    ['schemas', 'RealOther', { displayName: 'x' }, { ...none, categories: 1 }],
  ]) {
    const { domain, run, printed } = await setUp(t);
    assert.equal((await run('seed', 5)).status, 'passed');
    domain.change(kind, key, change);
    const written = domain.writes.length;
    for (const command of ['seed', 'remove', 'verify']) {
      const result = await run(command, 9);
      assert.equal(result.outcome, 'outside-differs', `${command} ${key}`);
      assert.equal(result.status, 'failed');
      assert.deepEqual(result.outside.differences, differences);
    }
    assert.equal(domain.writes.length, written, 'no command wrote');
    assert.ok(!printed.join().toLowerCase().includes('real'));
  }
});

test('a change outside the root during a run fails the run, also when an old list hides it', async (t) => {
  let setup = null;
  // Write 7 creates the last user. The unit list then shows an old copy for one more minute.
  const onWrite = (number) =>
    number === 7 &&
    setup.domain.change('orgunits', '/Real Unit 9', { name: 'x' });
  setup = await setUp(t, { onWrite, unitLagMs: 60_000 });
  const { outcome, status, counts, outside } = await setup.run('seed', 5);
  assert.deepEqual([outcome, status], ['outside-differs', 'failed']);
  assert.equal(counts.users, 5);
  assert.deepEqual(outside.differences, { ...none, units: 1 });
});

test('a sign-in, a new photo link, and another order of a list are no difference', async (t) => {
  const { domain, run } = await setUp(t);
  const emails = [{ address: 'a@example.org' }, { address: 'b@example.org' }];
  domain.change('users', 'real-5', { emails });
  await run('seed', 5);
  domain.change('users', 'real-5', {
    lastLoginTime: 'later',
    etag: 'other',
    thumbnailPhotoUrl: 'other',
    thumbnailPhotoEtag: 'other',
    emails: [...emails].reverse(),
  });
  assert.equal((await run('verify')).status, 'passed');
  assert.equal(
    fingerprint({ a: null, b: [1, 2] }),
    fingerprint({ b: [2, 1], a: null }),
  );
});

test('a verify and a remove need the fingerprint from before the first write', async (t) => {
  for (const command of ['verify', 'remove']) {
    const { domain, run } = await setUp(t);
    const { outcome, status, outside } = await run(command, 5);
    assert.deepEqual([outcome, status], ['no-baseline', 'failed']);
    assert.deepEqual([outside.users, outside.units], [12, 209]);
    assert.deepEqual(domain.writes, []);
  }
});

test('a fingerprint file without its content stops each command', async (t) => {
  for (const text of ['{}', '{"outside":{}}', '{"outside":{"users":{}}}'])
    for (const command of ['seed', 'remove', 'verify']) {
      const { domain, run, files } = await setUp(t);
      await run('seed', 5);
      await writeFile(files.baseline, text);
      const written = domain.writes.length;
      const { outcome, outside } = await run(command, 9);
      assert.equal(outcome, 'outside-differs', `${command} ${text}`);
      assert.deepEqual(outside.differences, {
        users: 12,
        units: 210,
        categories: 2,
      });
      assert.equal(domain.writes.length, written);
      assert.equal(await readFile(files.baseline, 'utf8'), text, 'file kept');
    }
  const { domain, run, files } = await setUp(t);
  await run('seed', 5);
  assert.equal((await stat(files.baseline)).mode & 0o777, 0o600);
  await writeFile(files.baseline, '{');
  assert.equal((await run('seed', 9)).outcome, 'SyntaxError');
  assert.equal(await readFile(files.baseline, 'utf8'), '{', 'file kept');
  assert.equal(domain.writes.length, 7);
});

test('the evidence and the fingerprint have the paths that the doc names', async (t) => {
  const { run, files } = await setUp(t);
  const here = process.cwd();
  process.chdir(dirname(files.output));
  try {
    await run('seed', 5, { output: undefined, baseline: undefined });
    for (const path of [
      'deployment/evidence/scale-domain-seed-1970-01-01.json',
      'dist/google-proof/scale-domain-outside.json',
    ])
      assert.ok(existsSync(path), path);
  } finally {
    process.chdir(here);
  }
});

test('a token that Google refuses names its collection and stops before the first write', async (t) => {
  for (const [part, name] of [
    ['directory.user', 'users'],
    ['directory.orgunit', 'units'],
    ['directory.userschema', 'schemas'],
  ]) {
    const { domain, run } = await setUp(t);
    const clientFor = async (asked) => {
      if (asked.endsWith(part)) throw new Error('unauthorized_client');
      return { request: (options) => domain.request(asked, options) };
    };
    const { outcome } = await run('seed', 5, { clientFor });
    assert.equal(outcome, `client-${name}-refused`);
    assert.deepEqual(domain.writes, []);
  }
});

test('no password, no real ID, address, or path reaches a file or the output', async (t) => {
  let echo = (call) => call.data.password;
  const setup = await setUp(t, {
    // An error of Google can repeat a part of the request or name an account.
    fault: (number, call) =>
      number >= 9 && [number < 12 ? 400 : 403, echo(call)],
  });
  const { domain, run, files, printed, before } = setup;
  await run('seed', 12);
  echo = () => `quota of ${SUBJECT}`;
  const { outcome, stoppedBy } = await run('seed', 12);
  assert.equal(outcome, 'http-403');
  assert.equal(stoppedBy.errorReason, 'other');
  const texts = [
    await readFile(files.output, 'utf8'),
    await readFile(files.baseline, 'utf8'),
    ...printed,
  ].join();
  const secrets = [
    ...sentTo(setup, 'POST', '/users').map(({ data }) => data.password),
    ...before.users.flatMap((one) => [
      one.id,
      one.primaryEmail,
      one.name.familyName,
    ]),
    ...before.units.slice(0, 40).map((one) => one.orgUnitId),
    ...domain.testUsers().map(({ id }) => id),
    '/Real',
    DOMAIN,
    CLIENT_ID,
  ];
  for (const secret of secrets) assert.ok(!texts.includes(`${secret}`), secret);
  assert.ok(texts.includes('admin@example.org'));
});

test('the command line prints the counts, sets the exit code, and takes a stop signal', async (t) => {
  const command = (options, ...values) =>
    runCommand(
      t,
      (check, [keyFile], passed) =>
        main(
          [values[0], keyFile, SUBJECT, CLIENT_ID, DOMAIN, ROOT, values[1]],
          {
            ...passed,
            baseline: `${passed.output}.outside`,
            log: () => undefined,
          },
        ),
      null,
      options,
    );
  const options = {};
  const { before } = await setUp(t, options);
  const seeded = await command(options, 'seed', '5');
  assert.equal(seeded.exitCode, undefined);
  assert.equal(seeded.printed.counts.users, 5);
  assert.equal(seeded.printed.outside.users, before.users.length);
  // Each run of the command has its own folder, so this one finds no fingerprint.
  assert.equal((await command(options, 'verify')).exitCode, 1);

  const stopping = {
    onWrite: (number) => number === 3 && process.emit('SIGTERM'),
  };
  await setUp(t, stopping);
  const stopped = await command(stopping, 'seed', '5');
  assert.equal(stopped.exitCode, 1);
  assert.equal(stopped.printed.outcome, 'stop-SIGTERM');
  assert.equal(stopped.directory.writes.length, 3);
});

test('the script prints the usage for a wrong command and no part of a broken key file', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-scale-domain-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const keyFile = join(dir, 'key.json');
  await writeFile(keyFile, 'KEYTEXT is not JSON');
  const script = (command, ...values) =>
    spawnSync(
      process.execPath,
      [
        '--import',
        new URL(
          '../../libs/application-contracts/test-register.mjs',
          import.meta.url,
        ).href,
        fileURLToPath(new URL('./scale-domain.mjs', import.meta.url)),
        ...[
          command,
          keyFile,
          SUBJECT,
          CLIENT_ID,
          DOMAIN,
          ROOT,
          ...values,
        ].slice(0, command ? undefined : 0),
      ],
      { encoding: 'utf8', cwd: dir },
    );
  for (const values of [
    [undefined],
    ['delete', '5'],
    ['seed'],
    ['remove'],
    ['seed', '0'],
    ['seed', '2.5'],
    ['seed', '2001'],
    ['remove', 'all'],
  ]) {
    const { status, stderr } = script(...values);
    assert.equal(status, 2, values.join(' '));
    assert.match(stderr, /^Usage: /m);
  }
  // Each good command reaches the key file.
  for (const values of [
    ['seed', '1'],
    ['seed', '2000'],
    ['remove', '1'],
    ['verify'],
  ]) {
    const { status, stdout, stderr } = script(...values);
    assert.equal(status, 1, values.join(' '));
    assert.match(stderr, /The check failed: SyntaxError/);
    assert.ok(!`${stdout}${stderr}`.includes('KEYTEXT'));
  }
});
