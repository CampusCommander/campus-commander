import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  ROLE_DEFINITIONS,
  SEED_REFUSALS,
  SEED_SUBJECTS,
  TIMING_COLLECTION,
  parseSeedArguments,
  seedAccess,
} from './seed-access.mjs';

/** v2 notes state 17: the Building Technician holds Device Export. */
const ROLE_BASELINE = [
  [
    'devices:read',
    'devices:write',
    'devices:bulk-actions',
    'devices:commands',
    'devices:status',
    'devices:export',
    'users:read',
  ],
  ['devices:read', 'users:read', 'jobs:read'],
];

/**
 * The guards of S1 design section 3.12 (scope item 10). Each check states its
 * preconditions first and then asserts the guarded answer, so a scratch copy
 * that drops the guard fails the check.
 */

const ISSUER = 'https://issuer.example';
const CUSTOMER = 'C0example';
const CONTROL = 'http://mock:8080';
const UNITS = [
  { org_unit_path: '/Schools/Smith', org_unit_id: 'ou-smith' },
  {
    org_unit_path: '/Schools/Smith/Students',
    org_unit_id: 'ou-smith-students',
  },
  { org_unit_path: '/Schools/Smith/Staff', org_unit_id: 'ou-smith-staff' },
  { org_unit_path: '/Schools/Jones', org_unit_id: 'ou-jones' },
  {
    org_unit_path: '/Schools/Jones/Students',
    org_unit_id: 'ou-jones-students',
  },
  { org_unit_path: '/District Office', org_unit_id: 'ou-office' },
];
const PAIRS = [
  { issuer: ISSUER, subject: SEED_SUBJECTS[0] },
  { issuer: ISSUER, subject: SEED_SUBJECTS[1] },
];

const rows = (list) => ({ rowCount: list.length, rows: list });
const json = (body, status = 200) => ({
  status,
  json: async () => body,
});
const options = (overrides = {}) => ({
  pairs: PAIRS,
  configuredIssuer: ISSUER,
  phase: 3,
  mockControl: CONTROL,
  fetch: async () => json([{ customerId: CUSTOMER }]),
  ...overrides,
});
const texts = (client) => client.statements.map(({ text }) => text);
const sent = (client, pattern) =>
  client.statements.some(({ text }) => pattern.test(text));

/** A fake client that answers the seed statements and records each one. */
function fakeClient({
  customer = CUSTOMER,
  units = UNITS,
  actor = true,
  existing = false,
  counts = [455, 835],
  failSave = null,
} = {}) {
  const statements = [];
  let saved = 0;
  let counted = 0;
  return {
    statements,
    async query(text, values = []) {
      statements.push({ text, values });
      if (text.includes('cc.google_connection'))
        return rows(customer === null ? [] : [{ customer_id: customer }]);
      if (text.includes('pg_advisory_xact_lock')) return rows([{}]);
      if (text.includes('platform-users:manage'))
        return rows(actor ? [{ id: 'actor-1', permission_version: 4 }] : []);
      if (text.startsWith('SELECT 1 FROM cc.application_principals'))
        return rows(existing ? [{}] : []);
      if (text.includes('FROM cc.org_units')) return rows(units);
      if (text.includes('INSERT INTO cc.application_principals'))
        return rows([{}]);
      if (text.includes('INSERT INTO cc.security_events')) return rows([{}]);
      if (text.includes('cc.create_access_role')) {
        if (failSave === 'role') throw new Error('The role save failed.');
        saved += 1;
        const name = values[2];
        const definition = ROLE_DEFINITIONS.find(
          (entry) => entry.name === name,
        );
        return rows([
          {
            answer: {
              role: {
                roleId: `role-${saved}`,
                name,
                builtin: null,
                revision: 1,
                permissions: definition.permissions,
              },
            },
          },
        ]);
      }
      if (text.includes('cc.create_org_unit_collection')) {
        if (failSave === 'collection')
          throw new Error('The collection save failed.');
        saved += 1;
        const name = values[2];
        const entries = JSON.parse(values[3]);
        return rows([
          {
            answer: {
              collection: {
                collectionId: `collection-${saved}`,
                name,
                revision: 1,
                entries: entries.map((entry) => ({
                  ...entry,
                  lastKnownPath: units.find(
                    (unit) => unit.org_unit_id === entry.orgUnitId,
                  ).org_unit_path,
                })),
              },
            },
          },
        ]);
      }
      if (text.includes('cc.create_access_assignment')) {
        if (failSave === 'assignment')
          throw new Error('The assignment save failed.');
        saved += 1;
        return rows([
          {
            answer: {
              assignment: {
                assignmentId: `assignment-${saved}`,
                principalId: values[2],
                roleId: values[3],
                collectionId: values[4],
              },
            },
          },
        ]);
      }
      if (text.includes('FROM cc.devices')) {
        const devices = counts[counted] ?? 0;
        counted += 1;
        return rows([{ devices }]);
      }
      if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(text)) return rows([{}]);
      throw new Error(`The fake client does not know: ${text}`);
    },
  };
}

test('E1 a mock domain list without the stored customer refuses', async () => {
  const client = fakeClient();
  await assert.rejects(
    seedAccess(
      client,
      options({ fetch: async () => json([{ customerId: 'C0other' }]) }),
    ),
    { message: SEED_REFUSALS.mock },
  );
  assert.equal(client.statements.length, 1);
  assert.equal(sent(client, /BEGIN/), false);
});

test('E2 a failed call, a non-200 answer, and a non-list answer refuse', async () => {
  const cases = [
    [
      'the call fails',
      async () => {
        throw new Error('The mock control is unreachable.');
      },
    ],
    // The stored customer is present, so only the status check refuses it.
    [
      'the answer is not 200',
      async () => json([{ customerId: CUSTOMER }], 503),
    ],
    ['the answer is not a list', async () => json({ domains: [] })],
  ];
  for (const [name, fetchImpl] of cases) {
    const client = fakeClient();
    await assert.rejects(seedAccess(client, options({ fetch: fetchImpl })), {
      message: SEED_REFUSALS.mock,
    });
    assert.equal(sent(client, /BEGIN/), false, name);
  }
});

test('E3 no stored customer refuses before the mock call', async () => {
  const client = fakeClient({ customer: null });
  let called = false;
  await assert.rejects(
    seedAccess(
      client,
      options({
        fetch: async () => {
          called = true;
          return json([]);
        },
      }),
    ),
    { message: SEED_REFUSALS.connection },
  );
  assert.equal(called, false);
});

test('I1 a pair with another issuer refuses before any statement', async () => {
  const client = fakeClient();
  await assert.rejects(
    seedAccess(
      client,
      options({ pairs: [{ issuer: 'https://other.example', subject: 'x' }] }),
    ),
    { message: SEED_REFUSALS.issuer },
  );
  assert.equal(client.statements.length, 0);
});

test('I2 a phase 2 profile refuses before any statement', async () => {
  const client = fakeClient();
  await assert.rejects(seedAccess(client, options({ phase: 2 })), {
    message: SEED_REFUSALS.phase,
  });
  assert.equal(client.statements.length, 0);
});

test('P1 the pair list refuses a missing, extra, or empty pair', async () => {
  const cases = [
    ['zero pairs', []],
    ['three pairs', [...PAIRS, { issuer: ISSUER, subject: 'review-observer' }]],
    ['an issuer without its subject', [{ issuer: ISSUER }]],
    ['an empty subject', [{ issuer: ISSUER, subject: '  ' }]],
    ['two equal pairs', [PAIRS[0], { ...PAIRS[0] }]],
  ];
  for (const [name, pairs] of cases) {
    const client = fakeClient();
    await assert.rejects(seedAccess(client, options({ pairs })), {
      message: SEED_REFUSALS.pairs,
    });
    assert.equal(client.statements.length, 0, name);
  }
});

test('P2 an unknown option refuses and the strict form parses one or two pairs', () => {
  const base = ['profile.json', 'operator.json', '--mock-control', CONTROL];
  const one = [...base, '--issuer', ISSUER, '--subject', SEED_SUBJECTS[0]];
  // The seed takes no email. Each forbidden option refuses beside a valid form.
  for (const option of ['--email', '--tier'])
    assert.throws(() => parseSeedArguments([...one, option, 'value']), {
      message: SEED_REFUSALS.arguments,
    });
  assert.throws(
    () => parseSeedArguments([...base, '--subject', SEED_SUBJECTS[0]]),
    { message: SEED_REFUSALS.pairs },
  );
  assert.throws(() => parseSeedArguments([...base, '--issuer', ISSUER]), {
    message: SEED_REFUSALS.pairs,
  });
  assert.deepEqual(parseSeedArguments(one).pairs, [PAIRS[0]]);
  assert.deepEqual(
    parseSeedArguments([
      ...one,
      '--issuer',
      ISSUER,
      '--subject',
      SEED_SUBJECTS[1],
    ]).pairs,
    PAIRS,
  );
});

test('A1 no enabled actor refuses and rolls back', async () => {
  const client = fakeClient({ actor: false });
  await assert.rejects(seedAccess(client, options()), {
    message: SEED_REFUSALS.actor,
  });
  assert.equal(sent(client, /^BEGIN$/), true);
  assert.equal(texts(client).at(-1), 'ROLLBACK');
  assert.equal(sent(client, /^COMMIT$/), false);
});

test('A2 an existing identity refuses before any save call', async () => {
  const client = fakeClient({ existing: true });
  await assert.rejects(seedAccess(client, options()), {
    message: SEED_REFUSALS.identity,
  });
  assert.equal(sent(client, /create_access_role/), false);
  assert.equal(sent(client, /INSERT INTO cc\.application_principals/), false);
  assert.equal(texts(client).at(-1), 'ROLLBACK');
});

test('W1 a missing baseline unit refuses with the refresh text', async () => {
  const client = fakeClient({ units: UNITS.slice(0, 5) });
  await assert.rejects(seedAccess(client, options()), (error) => {
    assert.equal(error.message, SEED_REFUSALS.units);
    assert.match(error.message, /Refresh the OrgUnit hierarchy first/);
    return true;
  });
  assert.equal(sent(client, /INSERT INTO cc\.application_principals/), false);
  assert.equal(texts(client).at(-1), 'ROLLBACK');
});

test('W2 a failed save rolls back and sends no COMMIT', async () => {
  const client = fakeClient({ failSave: 'assignment' });
  await assert.rejects(seedAccess(client, options()), /assignment save failed/);
  assert.equal(sent(client, /INSERT INTO cc\.application_principals/), true);
  assert.equal(sent(client, /create_access_role/), true);
  assert.equal(sent(client, /^COMMIT$/), false);
  assert.equal(texts(client).at(-1), 'ROLLBACK');
});

test('W3 the calls name the two roles, three collections, and two assignments', async () => {
  const client = fakeClient();
  const answer = await seedAccess(client, options());
  const roleCalls = client.statements.filter(({ text }) =>
    text.includes('cc.create_access_role'),
  );
  assert.deepEqual(
    roleCalls.map(({ values }) => [values[2], values[3]]),
    [
      ['Building Technician', ROLE_BASELINE[0]],
      ['Tech Lead', ROLE_BASELINE[1]],
    ],
  );
  assert.deepEqual(
    answer.roles.map(({ permissions }) => permissions),
    ROLE_BASELINE,
  );
  const collectionCalls = client.statements.filter(({ text }) =>
    text.includes('cc.create_org_unit_collection'),
  );
  assert.deepEqual(
    collectionCalls.map(({ values }) => [
      values[2],
      JSON.parse(values[3]).map((entry) => entry.orgUnitId),
    ]),
    [
      ['Smith Elementary', ['ou-smith']],
      ['Jones Middle', ['ou-jones']],
      ['North Cluster', ['ou-smith', 'ou-jones']],
    ],
  );
  for (const { values } of collectionCalls)
    for (const entry of JSON.parse(values[3]))
      assert.equal(entry.includeDescendants, true);
  const assignmentCalls = client.statements.filter(({ text }) =>
    text.includes('cc.create_access_assignment'),
  );
  assert.deepEqual(
    assignmentCalls.map(({ values }) => values.slice(2, 5)),
    [
      [answer.people[0].principalId, 'role-1', 'collection-3'],
      [answer.people[1].principalId, 'role-2', 'collection-5'],
    ],
  );
  assert.deepEqual(
    answer.assignments.map(({ role, collection }) => [role, collection]),
    [
      ['Building Technician', 'Smith Elementary'],
      ['Tech Lead', 'North Cluster'],
    ],
  );
  assert.deepEqual(answer.counts, [
    { principalId: answer.people[0].principalId, devices: 455 },
    { principalId: answer.people[1].principalId, devices: 835 },
  ]);
});

test('N1 no statement text and no bound value holds email or at-sign', async () => {
  const client = fakeClient();
  await seedAccess(client, options());
  for (const { text, values } of client.statements) {
    assert.doesNotMatch(text, /email|@/i);
    for (const value of values)
      assert.doesNotMatch(JSON.stringify(value), /email|@/i);
  }
});

test('G1 each image context admits the one operations runtime file', async () => {
  for (const file of [
    'deployment/images/api.Dockerfile.dockerignore',
    'deployment/images/worker.Dockerfile.dockerignore',
  ]) {
    const lines = (await readFile(file, 'utf8'))
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('!deployment/operations/'));
    assert.deepEqual(lines, [
      '!deployment/operations/google-runtime.entry.mjs',
    ]);
  }
});

test('T2 a collection path seeds one person, one role, one collection, and one assignment', async () => {
  const client = fakeClient();
  const answer = await seedAccess(
    client,
    options({
      pairs: [PAIRS[0]],
      collectionPath: '/Schools/Smith/Students',
    }),
  );
  assert.equal(answer.people.length, 1);
  assert.deepEqual(
    answer.roles.map((role) => role.name),
    ['Building Technician'],
  );
  assert.deepEqual(
    answer.collections.map((collection) => collection.name),
    [TIMING_COLLECTION],
  );
  assert.equal(answer.assignments.length, 1);
  assert.equal(answer.assignments[0].role, 'Building Technician');
  assert.equal(answer.assignments[0].collection, TIMING_COLLECTION);
  const unitQuery = client.statements.find(({ text }) =>
    text.includes('FROM cc.org_units'),
  );
  assert.deepEqual(unitQuery.values[1], ['/Schools/Smith/Students']);
  const collections = client.statements.filter(({ text }) =>
    text.includes('cc.create_org_unit_collection'),
  );
  assert.equal(collections.length, 1);
  assert.deepEqual(JSON.parse(collections[0].values[3]), [
    { orgUnitId: 'ou-smith-students', includeDescendants: true },
  ]);
  assert.equal(
    client.statements.filter(({ text }) =>
      text.includes('cc.create_access_role'),
    ).length,
    1,
  );
});

test('T2 a timing seed refuses two pairs, and a missing path writes no access row', async () => {
  const twoPairs = fakeClient();
  await assert.rejects(
    seedAccess(
      twoPairs,
      options({ collectionPath: '/Schools/Smith/Students' }),
    ),
    (error) => error.message === SEED_REFUSALS.pairs,
  );
  assert.equal(sent(twoPairs, /cc\.create_access_role/), false);

  const missing = fakeClient();
  await assert.rejects(
    seedAccess(
      missing,
      options({ pairs: [PAIRS[0]], collectionPath: '/Schools/Unknown' }),
    ),
    (error) => error.message === SEED_REFUSALS.units,
  );
  assert.equal(sent(missing, /cc\.create_access_role/), false);
  assert.equal(sent(missing, /cc\.create_org_unit_collection/), false);
  assert.equal(sent(missing, /cc\.create_access_assignment/), false);
  assert.equal(
    texts(missing).includes('COMMIT'),
    false,
    'A refused seed sends no COMMIT.',
  );
});

test('T2 the command line takes one optional collection path', () => {
  const base = [
    'profile.json',
    'operator.json',
    '--mock-control',
    CONTROL,
    '--issuer',
    ISSUER,
    '--subject',
    SEED_SUBJECTS[0],
  ];
  assert.equal(parseSeedArguments(base).collectionPath, undefined);
  assert.equal(
    parseSeedArguments([...base, '--collection-path', '/Schools/Smith'])
      .collectionPath,
    '/Schools/Smith',
  );
  assert.throws(
    () => parseSeedArguments([...base, '--collection-path']),
    (error) => error.message === SEED_REFUSALS.arguments,
  );
});
