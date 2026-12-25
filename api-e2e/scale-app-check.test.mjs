import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  googleHosts,
  labelled,
  readGateSettings,
} from './google-read-gate-fixture.mjs';
import { MOCK_GOOGLE_HOSTS } from './admin-sdk-mock-fixture.mjs';
import {
  CheckError,
  ROOT,
  bodyOf,
  compareData,
  countUnits,
  differingFields,
  expectedCounts,
  plainError,
  requestsBetween,
  startScaleStack,
  toMiB,
} from './scale-app-check.mjs';
import { districtFixtures } from './scale-app-check-rehearsal.mjs';

const expected = await expectedCounts();
const { people, fixtures } = districtFixtures(expected);
/** The rows that the app gives for the district of the rehearsal. */
const rowOf = ({ primaryEmail, name, ...person }) => ({
  ...{ primaryEmail, ...name, ...person },
});
const rows = [
  ...people.map(rowOf),
  ...Array.from({ length: 12 }, (_, index) => ({
    ...{ primaryEmail: `other-${index}@example.org`, suspended: true },
    orgUnitPath: '/Other unit 1',
  })),
];
const mode = {
  CC_CLIENT_REVIEW: '1',
  CC_CLIENT_REVIEW_GOOGLE: 'read-gate',
  CC_CARD: 't_1',
};
const live = {
  CC_SCALE_KEY_FILE: '/made-up/key.json',
  CC_SCALE_SUBJECT: 'admin@example.org',
  CC_SCALE_DOMAIN: 'example.org',
};

test('only the mode read-gate has settings, and a live run needs all three values', () => {
  assert.equal(readGateSettings({}), null);
  assert.equal(
    readGateSettings({ ...mode, CC_CLIENT_REVIEW_GOOGLE: 'admin-sdk-mock' }),
    null,
  );
  assert.deepEqual(readGateSettings(mode), { card: 't_1', live: null });
  assert.deepEqual(readGateSettings({ ...mode, ...live }).live, {
    keyFile: '/made-up/key.json',
    subject: 'admin@example.org',
    domain: 'example.org',
  });
  for (const name of Object.keys(live)) {
    const some = { ...mode, ...live, [name]: undefined };
    assert.throws(
      () => readGateSettings(some),
      (error) => !/made-up|example/.test(error.message),
      name,
    );
  }
  for (const change of [
    { CC_CARD: undefined },
    { CC_CLIENT_REVIEW: undefined },
    { CC_MOCK_INTEGRATION: '1' },
    { CC_REVIEW_SCENARIO: 'ou-access' },
  ])
    assert.throws(() => readGateSettings({ ...mode, ...change }));
});

test('a label goes on each new container and network of the mode, and on no other command', () => {
  const label = ['--label', 'cc.card=t_1'];
  assert.deepEqual(labelled('t_1', ['run', '-d', 'image']), [
    ...['run', ...label, '-d', 'image'],
  ]);
  assert.deepEqual(labelled('t_1', ['network', 'create', 'one']), [
    ...['network', 'create', ...label, 'one'],
  ]);
  for (const [card, args] of [
    ['t_1', ['rm', '-f', 'one']],
    ['t_1', ['port', 'one']],
    [undefined, ['run', '-d', 'image']],
  ])
    assert.equal(labelled(card, args), args);
});

test('each Google name has the address of the gate', () => {
  const options = googleHosts('172.18.0.2');
  assert.equal(options.length, 10);
  for (const host of MOCK_GOOGLE_HOSTS)
    assert.equal(
      options[options.indexOf(`${host}:172.18.0.2`) - 1],
      '--add-host',
    );
});

test('a live run starts the gate alone, and the gate finds Google by its name and certificate', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cc-scale-'));
  const counts = createServer((_request, response) => response.end('{}'));
  counts.listen(0, '127.0.0.1');
  await once(counts, 'listening');
  t.after(async () => {
    counts.close();
    counts.closeAllConnections();
    await rm(directory, { recursive: true, force: true });
  });
  const commands = [];
  const docker = (...args) => {
    commands.push(args);
    return args[0] === 'port' ? `:${counts.address().port}` : '172.18.0.2';
  };
  const names = [];
  const { gate } = await startScaleStack({
    ...{ docker, directory, names, network: 'run', nodeImage: 'node' },
    live: readGateSettings({ ...mode, ...live }).live,
  });
  const started = commands.filter(([command]) => command === 'run');
  assert.deepEqual([started.length, names], [1, ['run-gate']]);
  // No address and no CA of a mock, and no key path or administrator on a command line.
  assert.doesNotMatch(commands.flat().join(' '), /add-host|CA_CERTS|made-up|@/);
  assert.deepEqual(gate.hosts, googleHosts('172.18.0.2'));
});

test('the rehearsal holds the district of the seed evidence', () => {
  assert.equal(expected.users, 2012);
  // The mock adds its administrator, and the domain root is no unit of the list.
  assert.equal(fixtures.users.length + 1, expected.users);
  const units = fixtures.orgUnits.map(({ path }) => ({ orgUnitPath: path }));
  assert.deepEqual(countUnits([...units, { orgUnitPath: '/' }]), {
    ...{ below: 40, outside: 209 },
    ...{ listsTestRoot: true, listsDomainRoot: true },
  });
});

test('the comparison counts each test user, and only counts the other accounts', () => {
  const domain = 'Example.org';
  assert.deepEqual(compareData(rows, { domain, expected }), {
    ...{ testUsers: 2000, equal: 2000, suspended: 50, otherUsers: 12 },
    ...{ units: 40, unitsWithSeedCount: 40, differing: {} },
  });
  const [first, ...others] = structuredClone(rows);
  first.orgUnitPath = '/Other unit 1';
  first.customSchemas.CcScale.House = 'Changed';
  const data = compareData([first, ...others], { domain, expected });
  assert.deepEqual(data.differing, { unit: 1, House: 1 });
  assert.deepEqual(
    [data.equal, data.units, data.unitsWithSeedCount],
    [1999, 41, 39],
  );
});

test('a number as text and a type in a list are equal, and each other change is a difference', () => {
  const person = people[1];
  const change = (work) => {
    const row = structuredClone(rowOf(person));
    work(row, row.customSchemas.CcScale);
    return differingFields(row, person);
  };
  const same = change((_row, values) => {
    values.Locker = '2';
    values.Clubs = [{ type: 'work', value: 'Choir' }, { value: 'Chess' }];
  });
  assert.deepEqual(same, []);
  for (const [name, work] of Object.entries({
    givenName: (row) => (row.givenName = 'Changed'),
    familyName: (row) => (row.familyName = null),
    unit: (row) => (row.orgUnitPath = ROOT),
    suspended: (row) => (row.suspended = true),
    Locker: (_row, values) => (values.Locker = '3'),
    Joined: (_row, values) => delete values.Joined,
    Bus: (_row, values) => (values.Bus = true),
    Clubs: (_row, values) => values.Clubs.pop(),
    Extra: (_row, values) => (values.Extra = 'one'),
  }))
    assert.deepEqual(change(work), [name]);
});

test('an error gives a status and a code, and no text of an answer', () => {
  const answer = (status, body) => () =>
    bodyOf({
      status,
      text: typeof body === 'string' ? body : JSON.stringify(body),
    });
  assert.deepEqual(answer(201, { page: 1 })(), { page: 1 });
  for (const [run, text] of [
    [answer(503, { reason: 'busy', user: 'a@example.org' }), 'busy'],
    [answer(500, { reason: 'user a@example.org' }), 'none'],
    [answer(500, 'a@example.org'), 'none'],
    [answer(200, 'a@example.org'), 'none'],
  ])
    assert.throws(run, (error) => {
      assert.match(
        plainError(error),
        new RegExp(`^status \\d+, code ${text}$`),
      );
      return true;
    });
  for (const [error, text] of [
    [
      Object.assign(new Error('/made-up/key.json'), { code: 'ENOENT' }),
      'ENOENT',
    ],
    [new TypeError('a@example.org'), 'TypeError'],
    [new CheckError('a fixed text'), 'a fixed text'],
    [undefined, 'unknown'],
  ])
    assert.equal(plainError(error), text);
});

test('the requests of a step are the difference of two counts', () => {
  const tally = (sent, statuses) => ({ sent, refused: 0, statuses });
  assert.deepEqual(
    requestsBetween(
      { token: tally(2, { 200: 2 }), tokeninfo: tally(2, { 200: 2 }) },
      {
        token: tally(3, { 200: 2, 429: 1 }),
        tokeninfo: tally(2, { 200: 2 }),
        'read users': tally(5, { 200: 5 }),
      },
    ),
    {
      token: tally(1, { 200: 0, 429: 1 }),
      'read users': tally(5, { 200: 5 }),
    },
  );
});

test('the memory of docker stats reads in MiB', () => {
  assert.equal(toMiB('98.53MiB / 31.2GiB'), 98.5);
  assert.equal(toMiB('1.5GiB / 31.2GiB'), 1536);
  assert.equal(toMiB('512KiB / 31.2GiB'), 0.5);
  assert.throws(() => toMiB('-- / --'), CheckError);
});
