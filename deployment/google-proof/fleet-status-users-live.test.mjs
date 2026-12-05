/**
 * Unit tests of the live check L4 of the Fleet Status user counts.
 * The tally, the request guard, the sanitizer, and the leak guard run without network.
 * A stubbed transport drives the production list reader for the wiring check.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JWT, OAuth2Client } from 'google-auth-library';
import '../../libs/application-contracts/test-register.mjs';

const {
  CLIENT_ID_PLACEHOLDER,
  CUSTOMER_PLACEHOLDER,
  DOMAIN_PLACEHOLDER,
  RequestRefused,
  STATUS_CASE,
  SUBJECT_PLACEHOLDER,
  identifiersOf,
  leakReport,
  leakingIdentifiers,
  listRequestAllowed,
  observeReaderRequests,
  runCheck,
  sanitizeEvidence,
  statusOf,
  summarize,
  userIdentifiers,
} = await import('./fleet-status-users-live.mjs');
const { GoogleUserReader, userObservation } = await import(
  '@campus/google-connection'
);
const { userFleetStatusSql, userPageSql } = await import(
  '../../api/src/app/users/user-query.ts'
);

const listUrl = 'https://admin.googleapis.com/admin/directory/v1/users';
const customerId = 'C0FIXTURE01';
/**
 * The fixture credential holds no key material. The stubbed token answers mean the check never
 * signs an assertion, so the fixture needs an address and an ID only.
 */
const credential = {
  subject: 'operator@fixture.example',
  serviceAccount: {
    client_id: '000000000000000000001',
    client_email: 'fixture@project.iam.gserviceaccount.com',
  },
};

function rawUser(overrides) {
  return {
    id: 'user-1001',
    primaryEmail: 'ada@example.org',
    orgUnitPath: '/',
    ...overrides,
  };
}

/** One active user, one suspended user, one archived user, one archived and suspended user. */
const pageOne = {
  users: [
    rawUser({ suspended: false, archived: false }),
    rawUser({
      id: 'user-1002',
      primaryEmail: 'grace@example.org',
      orgUnitPath: '/Staff',
      suspended: true,
      archived: false,
    }),
    rawUser({
      id: 'user-1003',
      primaryEmail: 'alan@example.org',
      orgUnitPath: '/Staff/Office',
      suspended: false,
      archived: true,
    }),
  ],
};
/** A user that is both archived and suspended, a user without the flags, and a repeated user. */
const pageTwo = {
  users: [
    rawUser({
      id: 'user-1004',
      primaryEmail: 'edsger@example.org',
      orgUnitPath: '/Staff Room',
      suspended: true,
      archived: true,
    }),
    rawUser({
      id: 'user-1005',
      primaryEmail: 'barbara@example.org',
      orgUnitPath: '/',
      // The list omits both flags for a user that is neither suspended nor archived.
    }),
    rawUser({ suspended: false, archived: false }),
  ],
};

const pages = [pageOne, pageTwo].map((raw) => ({
  raw,
  observations: (raw.users ?? []).map(userObservation),
}));

test('the tally counts each user once and applies the built precedence', () => {
  assert.equal(statusOf({ suspended: true, archived: false }), 'suspended');
  assert.equal(statusOf({ suspended: false, archived: true }), 'archived');
  assert.equal(statusOf({ suspended: true, archived: true }), 'archived');
  assert.equal(statusOf({ suspended: false, archived: false }), 'active');

  const tally = summarize(pages, customerId);

  assert.equal(tally.counts.pages, 2);
  assert.equal(tally.counts.listed, 6);
  assert.equal(tally.counts.distinct, 5);
  assert.equal(tally.counts.duplicateIds, 1);
  assert.deepEqual(tally.counts.statuses, {
    active: 2,
    suspended: 1,
    archived: 2,
  });
  // The archived and suspended user counts as archived, so it is no suspended user.
  assert.equal(tally.counts.archivedAndSuspended, 1);
  assert.deepEqual(tally.counts.rawSuspended, {
    true: 2,
    false: 3,
    missing: 1,
  });
  assert.deepEqual(tally.counts.rawArchived, { true: 2, false: 3, missing: 1 });
  assert.equal(tally.counts.treeRows, 4);
  assert.equal(tally.counts.treeTruncated, false);
  assert.equal(tally.counts.rootTotal, 5);
  assert.equal(tally.counts.rootSuspended, 1);
  assert.equal(tally.counts.total, 5);
  assert.equal(tally.counts.totalSuspended, 1);

  assert.deepEqual(tally.equalities.total, {
    total: 5,
    distinct: 5,
    equal: true,
  });
  assert.deepEqual(tally.equalities.suspended, {
    totalSuspended: 1,
    statusCount: 1,
    equal: true,
  });
  assert.deepEqual(tally.equalities.root, {
    rootTotal: 5,
    rootSuspended: 1,
    total: 5,
    totalSuspended: 1,
    equal: true,
  });

  // `/Staff/Office` adds to `/Staff`, and `/Staff Room` stays outside it.
  const totals = Object.fromEntries(
    tally.tree.rows.map((row) => [row.path, row.totalUsers]),
  );
  assert.deepEqual(totals, {
    '/': 5,
    '/Staff': 2,
    '/Staff/Office': 1,
    '/Staff Room': 1,
  });
  assert.equal(tally.suspendedUnits, 1);
  assert.deepEqual(tally.findings, {
    l4Total: 'equal',
    l4Suspended: 'equal',
    statusForms: 'missing-flags-seen',
  });
});

test('an empty list answers no-users, and zero equals zero', () => {
  const tally = summarize([], customerId);

  assert.equal(tally.counts.distinct, 0);
  assert.equal(tally.counts.listed, 0);
  assert.equal(tally.counts.treeRows, 0);
  assert.equal(tally.counts.rootTotal, 0);
  assert.equal(tally.equalities.total.equal, true);
  assert.equal(tally.equalities.suspended.equal, true);
  assert.equal(tally.equalities.root.equal, true);
  assert.equal(tally.suspendedUnits, 0);
  assert.deepEqual(tally.findings, {
    l4Total: 'no-users',
    l4Suspended: 'no-users',
    statusForms: 'every-flag-present',
  });
});

/** Answer every list call from one table. The table records the parameters that it received. */
function transport(t, answer) {
  const requests = [];
  t.mock.method(JWT.prototype, 'getAccessToken', async function () {
    return { token: 'fixture-token' };
  });
  t.mock.method(JWT.prototype, 'getTokenInfo', async function () {
    return { scopes: [...this.scopes], expiry_date: Date.now() + 3_500_000 };
  });
  t.mock.method(OAuth2Client.prototype, 'request', async function (options) {
    requests.push(options);
    return answer(options);
  });
  return requests;
}

async function run(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'cc-fleet-l4-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const output = join(dir, 'evidence.json');
  const result = await runCheck(credential, customerId, {
    output,
    reader: new GoogleUserReader({
      sleep: () => Promise.resolve(1),
      backoff: () => 1,
    }),
    ...options,
  });
  return { result, output };
}

test('the evidence records the parameters of the built list call', async (t) => {
  const requests = transport(t, () => ({
    status: 200,
    data:
      requests.length === 1
        ? { users: pageOne.users, nextPageToken: 'fixture-token-2' }
        : { users: pageTwo.users },
  }));
  const { result, output } = await run(t);
  const written = JSON.parse(await readFile(output, 'utf8'));

  assert.deepEqual(written, result.evidence);
  assert.equal(result.leaked.length, 0);
  assert.equal(result.evidence.status, 'passed');
  assert.equal(result.evidence.failure, null);
  assert.equal(requests.length, 2);
  // The evidence repeats the three list parameters of the first request and no other parameter.
  assert.equal(result.evidence.listParameters.projection, 'full');
  assert.equal(result.evidence.listParameters.maxResults, 500);
  assert.equal(
    result.evidence.listParameters.fields,
    requests[0].params.fields,
  );
  assert.equal(requests[0].params.projection, 'full');
  assert.equal(requests[0].params.maxResults, 500);
  assert.equal(requests[0].params.customer, customerId);
  assert.equal(requests[0].params.pageToken, undefined);
  assert.equal(typeof requests[1].params.pageToken, 'string');
  assert.deepEqual(result.evidence.http, { statuses: [200, 200] });
  assert.equal(result.evidence.counts.pages, 2);
  assert.equal(result.evidence.counts.requests, 2);
  assert.equal(result.evidence.counts.listed, 6);
  assert.equal(result.evidence.counts.distinct, 5);
  assert.deepEqual(Object.keys(result.evidence.counts).sort(), [
    'admins',
    'adminsWithoutTwoStep',
    'archivedAndSuspended',
    'distinct',
    'duplicateIds',
    'listed',
    'pages',
    'rawArchived',
    'rawSuspended',
    'requests',
    'rootSuspended',
    'rootTotal',
    'statuses',
    'total',
    'totalSuspended',
    'treeRows',
    'treeTruncated',
  ]);
  assert.deepEqual(result.evidence.findings, {
    l4Total: 'equal',
    l4Suspended: 'equal',
    statusForms: 'missing-flags-seen',
  });
  assert.equal(result.evidence.suspendedUnits, 1);
  // The evidence holds no user value of the run.
  const text = JSON.stringify(result.evidence);
  for (const entry of userIdentifiers(
    pages.flatMap((page) => page.observations),
  ))
    assert.equal(
      text.includes(entry.value),
      false,
      `the evidence holds ${entry.value.length} characters of a ${entry.kind}`,
    );
});

test('the script holds no copy of the list mask', async () => {
  const source = await readFile(
    new URL('./fleet-status-users-live.mjs', import.meta.url),
    'utf8',
  );
  assert.equal(source.includes('users(id'), false);
});

test('the count statements carry the precedence text', () => {
  const suspended = {
    predicates: [{ field: 'status', operator: 'is', values: ['suspended'] }],
    sort: { field: 'status', direction: 'asc' },
    offset: 0,
    limit: 100,
  };
  const plain = { ...suspended, predicates: [] };
  const fleet = userFleetStatusSql(customerId);
  const grid = userPageSql(customerId, suspended).count;
  const unfiltered = userPageSql(customerId, plain).count;

  assert.ok(fleet.text.includes(STATUS_CASE), fleet.text);
  assert.ok(
    fleet.text.includes(`FILTER (WHERE ${STATUS_CASE}='suspended')`),
    fleet.text,
  );
  assert.ok(grid.text.includes(`${STATUS_CASE}=ANY(`), grid.text);
  // Both statements keep the same base filter of the rows that the sync did not remove.
  for (const statement of [fleet, grid, unfiltered])
    assert.ok(statement.text.includes('u.removed_at IS NULL'), statement.text);
});

test('the request guard refuses every call outside the one list read', async (t) => {
  assert.equal(listRequestAllowed({ url: listUrl, method: 'GET' }), true);
  assert.equal(listRequestAllowed({ url: listUrl }), true);
  assert.equal(listRequestAllowed({ url: listUrl, method: 'POST' }), false);
  assert.equal(
    listRequestAllowed({
      url: 'https://admin.googleapis.com/admin/directory/v1/customer/C0FIXTURE01',
    }),
    false,
  );
  assert.equal(
    listRequestAllowed({
      url: 'https://www.googleapis.com/batch/admin/directory_v1',
      method: 'POST',
    }),
    false,
  );

  const observer = observeReaderRequests();
  t.after(() => observer.stop());
  const client = new OAuth2Client();
  client.setCredentials({
    access_token: 'fixture-token',
    expiry_date: Date.now() + 3_500_000,
  });
  let sent = 0;
  t.mock.method(client.transporter, 'request', async () => {
    sent += 1;
    throw new Error('sent');
  });

  await assert.rejects(
    client.request({ url: listUrl, method: 'POST' }),
    (error) => error instanceof RequestRefused,
  );
  await assert.rejects(
    client.request({ url: `${listUrl}/user-1001` }),
    (error) => error instanceof RequestRefused,
  );
  assert.equal(sent, 0, 'a refused request never reaches the transport');
  assert.equal(observer.records.length, 0);

  // The one allowed call does reach the transport, so the guard is not a blanket refusal.
  await assert.rejects(client.request({ url: listUrl, method: 'GET' }), /sent/);
  assert.equal(sent, 1);
});

test('the sanitizer clears every tenant value, and the guard names a hit', async (t) => {
  const identifiers = {
    customerId,
    subject: credential.subject,
    subjectDomain: 'fixture.example',
    clientId: credential.serviceAccount.client_id,
    users: [
      { kind: 'user-id', value: 'user-1001' },
      { kind: 'primary-email', value: 'ada@example.org' },
      { kind: 'org-unit-path', value: '/Staff' },
      { kind: 'full-name', value: 'Ada Lovelace' },
    ],
    extra: [],
  };
  assert.deepEqual(identifiersOf(identifiers), [
    customerId,
    credential.subject,
    'fixture.example',
    credential.serviceAccount.client_id,
    'user-1001',
    'ada@example.org',
    '/Staff',
    'Ada Lovelace',
  ]);
  const evidence = {
    command:
      'node deployment/google-proof/fleet-status-users-live.mjs <key-file>',
    values: [
      customerId,
      credential.subject,
      'fixture.example',
      credential.serviceAccount.client_id,
      'user-1001',
      'ada@example.org',
      '/Staff',
      'Ada Lovelace',
    ],
  };
  const sanitized = sanitizeEvidence(evidence, identifiers);
  assert.deepEqual(sanitized.values, [
    CUSTOMER_PLACEHOLDER,
    SUBJECT_PLACEHOLDER,
    DOMAIN_PLACEHOLDER,
    CLIENT_ID_PLACEHOLDER,
    'user-1001',
    'ada@example.org',
    '/Staff',
    'Ada Lovelace',
  ]);
  // A short value is skipped, so the guard holds no hit for it.
  assert.deepEqual(
    identifiersOf({ customerId: 'C0A', subject: '', extra: ['abc'] }),
    [],
  );
  // A tenant value that survives the write is a hit.
  assert.deepEqual(leakingIdentifiers(sanitized, identifiers), [
    'user-1001',
    'ada@example.org',
    '/Staff',
    'Ada Lovelace',
  ]);
  // The guard report names the field and the evidence path, never the value.
  assert.deepEqual(leakReport(sanitized, identifiers), [
    { kind: 'user-id', path: 'values[4]' },
    { kind: 'primary-email', path: 'values[5]' },
    { kind: 'org-unit-path', path: 'values[6]' },
    { kind: 'full-name', path: 'values[7]' },
  ]);

  transport(t, () => ({ status: 200, data: { users: pageOne.users } }));
  const clean = await run(t);
  const written = await readFile(clean.output, 'utf8');
  assert.equal(clean.result.leaked.length, 0);
  const runIdentifiers = identifiersOf({
    ...identifiers,
    users: userIdentifiers(pageOne.users.map(userObservation)),
  });
  assert.ok(runIdentifiers.length >= 8);
  for (const value of runIdentifiers)
    assert.equal(written.includes(value), false, `${value.length} characters`);

  // One identifier that survives the sanitizer stops the write.
  const forced = await run(t, { extraIdentifiers: ['fleet-status'] });
  assert.deepEqual(forced.result.leaked, ['fleet-status']);
  assert.deepEqual(forced.result.report, [{ kind: 'extra', path: 'check' }]);
  await assert.rejects(
    readFile(forced.output, 'utf8'),
    (error) => error.code === 'ENOENT',
  );
});

test('the guard skips only the three fixed strings of the card', () => {
  const evidence = {
    check: 'fleet-status-l4',
    scope: 'https://www.googleapis.com/auth/admin.directory.user.readonly',
    command:
      'node --import ./libs/application-contracts/test-register.mjs deployment/google-proof/fleet-status-users-live.mjs <key-file> <subject> <client-id> <customer-id>',
    listParameters: {
      projection: 'full',
      maxResults: 500,
      fields:
        'nextPageToken,users(id,primaryEmail,name(givenName,familyName,fullName),orgUnitPath,suspended,archived,title,department)',
    },
  };
  const identifiers = {
    customerId: 'C0FIXTURE01',
    subject: 'operator@fixture.example',
    subjectDomain: 'fixture.example',
    clientId: '000000000000000000001',
    users: ['user', 'admin', 'title', 'live', 'fleet'].map((value) => ({
      kind: 'family-name',
      value,
    })),
    extra: [],
  };

  // `user`, `admin`, `title`, and `live` sit inside the scope, the command, or the mask alone.
  // `fleet` sits in the command and in the `check` value, so that data field refuses the write.
  assert.deepEqual(leakReport(evidence, identifiers), [
    { kind: 'family-name', path: 'check' },
  ]);
  // Remove the one data-field occurrence, and every remaining hit sits in a fixed string.
  assert.deepEqual(leakReport({ ...evidence, check: 'l4' }, identifiers), []);
});

test('a family name in a fixed string writes the file, a data-field hit refuses it', async (t) => {
  let familyName = 'user';
  transport(t, () => ({
    status: 200,
    data: {
      users: [
        rawUser({
          id: `user-20${familyName === 'user' ? '01' : '02'}`,
          primaryEmail: 'sandbox@example.org',
          orgUnitPath: '/',
          name: { givenName: 'Test', familyName },
          suspended: false,
          archived: false,
        }),
      ],
    },
  }));

  // `user` sits in the scope, the command, and the mask, and in no count, name, status, or key.
  const allowed = await run(t);
  assert.deepEqual(allowed.result.leaked, []);
  const written = JSON.parse(await readFile(allowed.output, 'utf8'));
  assert.equal(allowed.result.evidence.status, 'passed');
  assert.equal(written.counts.distinct, 1);

  // `fleet` sits in the command and in the `check` value of the evidence, a data field.
  familyName = 'fleet';
  const refused = await run(t);
  assert.deepEqual(refused.result.leaked, ['fleet']);
  assert.deepEqual(refused.result.report, [
    { kind: 'family-name', path: 'check' },
  ]);
  await assert.rejects(
    readFile(refused.output, 'utf8'),
    (error) => error.code === 'ENOENT',
  );
});

test('the guard covers serialized scalars and the evidence keys', () => {
  const evidence = {
    sourceDirty: false,
    scope: 'https://www.googleapis.com/auth/admin.directory.user.readonly',
    command:
      'node --import ./libs/application-contracts/test-register.mjs deployment/google-proof/fleet-status-users-live.mjs <key-file> <subject> <client-id> <customer-id>',
    listParameters: {
      projection: 'full',
      maxResults: 500,
      fields:
        'nextPageToken,users(id,primaryEmail,name(givenName,familyName,fullName),orgUnitPath,suspended,archived,title,department)',
    },
    counts: { listed: 1000, distinct: 1000, total: 1000, totalSuspended: 0 },
    failure: null,
    equalities: { total: { equal: true } },
  };
  const identifiersFor = (...values) => ({
    customerId: 'C0FIXTURE01',
    subject: 'operator@fixture.example',
    subjectDomain: 'fixture.example',
    clientId: '000000000000000000001',
    users: values.map((value) => ({ kind: 'family-name', value })),
    extra: [],
  });

  // A count of 1000 answers the identifier though the evidence holds it as a number.
  assert.deepEqual(leakReport(evidence, identifiersFor('1000')), [
    { kind: 'family-name', path: 'counts.listed' },
  ]);
  // A boolean and a null answer too.
  assert.deepEqual(leakReport(evidence, identifiersFor('false')), [
    { kind: 'family-name', path: 'sourceDirty' },
  ]);
  assert.deepEqual(leakReport(evidence, identifiersFor('null')), [
    { kind: 'family-name', path: 'failure' },
  ]);
  // The three key names are hits, though each value at the path stays exempt.
  assert.deepEqual(leakReport(evidence, identifiersFor('scope')), [
    { kind: 'family-name', path: 'scope' },
  ]);
  assert.deepEqual(leakReport(evidence, identifiersFor('command')), [
    { kind: 'family-name', path: 'command' },
  ]);
  assert.deepEqual(leakReport(evidence, identifiersFor('fields')), [
    { kind: 'family-name', path: 'listParameters.fields' },
  ]);
  // A word that sits inside the three fixed string values alone still passes.
  assert.deepEqual(
    leakReport(evidence, identifiersFor('user', 'admin', 'title', 'live')),
    [],
  );
});

test('a numeric family name that matches a count refuses the write', async (t) => {
  const pageOf = (from, to) =>
    Array.from({ length: to - from }, (_, index) => {
      const number = from + index;
      return rawUser({
        id: `user-${number}`,
        primaryEmail: `member-${number}@example.org`,
        name: {
          givenName: 'Test',
          familyName: number === 1 ? '1000' : `family-${number}`,
        },
        suspended: false,
        archived: false,
      });
    });
  const requests = transport(t, () => ({
    status: 200,
    data:
      requests.length === 1
        ? { users: pageOf(1, 501), nextPageToken: 'fixture-token-2' }
        : { users: pageOf(501, 1001) },
  }));
  const { result, output } = await run(t);

  // The evidence holds 1000 as a number and holds no other 1000 text but the identifier.
  assert.ok(result.leaked.includes('1000'));
  assert.equal(result.report.length, 1);
  assert.equal(result.report[0].kind, 'family-name');
  await assert.rejects(
    readFile(output, 'utf8'),
    (error) => error.code === 'ENOENT',
  );
});

test('a family name that matches an evidence key refuses the write', async (t) => {
  transport(t, () => ({
    status: 200,
    data: {
      users: [
        rawUser({
          id: 'user-3001',
          primaryEmail: 'sandbox@example.org',
          name: { givenName: 'Test', familyName: 'scope' },
          suspended: false,
          archived: false,
        }),
      ],
    },
  }));
  const { result, output } = await run(t);

  // `scope` sits in the `scope` key name, which the fixed-string rule never exempts.
  assert.deepEqual(result.leaked, ['scope']);
  assert.deepEqual(result.report, [{ kind: 'family-name', path: 'scope' }]);
  await assert.rejects(
    readFile(output, 'utf8'),
    (error) => error.code === 'ENOENT',
  );
});

test('a schema failure records the issue path and code of the built page schema', async (t) => {
  let page = 0;
  transport(t, () => {
    page += 1;
    return page === 1
      ? {
          status: 200,
          data: { users: pageOne.users, nextPageToken: 'fixture-token-2' },
        }
      : {
          status: 200,
          data: {
            users: [
              {
                id: 'user-2001',
                primaryEmail: 'not-an-email',
                orgUnitPath: '/',
              },
            ],
          },
        };
  });
  const { result } = await run(t);

  assert.equal(result.evidence.status, 'failed');
  assert.deepEqual(result.evidence.failure, {
    code: 'invalid-response',
    page: 2,
    issues: [{ path: 'users.0.primaryEmail', code: 'invalid_format' }],
  });
  // The evidence holds no value of the malformed page.
  assert.equal(JSON.stringify(result.evidence).includes('not-an-email'), false);
  assert.equal(result.evidence.counts.pages, 1);
  assert.deepEqual(result.evidence.http, { statuses: [200, 200] });
});

test('a failed first list request keeps its observed list parameters', async (t) => {
  const forbidden = Object.assign(new Error('forbidden'), {
    response: {
      status: 403,
      data: { error: { errors: [{ reason: 'forbidden' }] } },
    },
  });
  const requests = transport(t, () => {
    throw forbidden;
  });
  const { result } = await run(t);

  assert.equal(result.evidence.status, 'failed');
  assert.deepEqual(result.evidence.failure, {
    code: 'permission-denied',
    page: 1,
  });
  assert.deepEqual(result.evidence.http, { statuses: [403] });
  assert.deepEqual(result.evidence.listParameters, {
    projection: 'full',
    maxResults: 500,
    fields: requests[0].params.fields,
  });
  assert.equal(result.evidence.counts.pages, 0);
  assert.equal(result.evidence.counts.requests, 1);
});
