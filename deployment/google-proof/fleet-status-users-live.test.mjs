/**
 * Unit tests of the live check L4 and L5 of the Fleet Status user counts.
 * The tally, the request guard, the sanitizer, and the leak guard run without network.
 * A stubbed transport drives the production list reader for the wiring check.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JWT, OAuth2Client } from 'google-auth-library';
import '../../libs/application-contracts/test-register.mjs';

const {
  ADMIN_ROLE_CASE,
  CLIENT_ID_PLACEHOLDER,
  CUSTOMER_PLACEHOLDER,
  DOMAIN_PLACEHOLDER,
  RequestRefused,
  STATUS_CASE,
  SUBJECT_PLACEHOLDER,
  TWO_STEP_CASE,
  adminRoleOf,
  equalityOf,
  evidencePath,
  identifiersOf,
  leakReport,
  leakingIdentifiers,
  listRequestAllowed,
  observeReaderRequests,
  runCheck,
  sanitizeEvidence,
  selectedByEntries,
  statusOf,
  summarize,
  twoStepOf,
  userIdentifiers,
} = await import('./fleet-status-users-live.mjs');
const { GoogleUserReader, userObservation } = await import(
  '@campus/google-connection'
);
const { userDrillThroughSchema, userFleetStatusLink } = await import(
  '@campus/application-contracts'
);
const { userDescriptor, userFleetStatusSql } = await import(
  '../../api/src/app/users/user-query.ts'
);
const { batchOf } = await import('./user-account-fixture.mjs');
const { FULL_ACCESS } = await import(
  '../../api/src/app/entity-kit/entity-scope.ts'
);
const { entityPageSql } = await import(
  '../../api/src/app/entity-kit/entity-sql.ts'
);

const listUrl = 'https://admin.googleapis.com/admin/directory/v1/users';
const customerId = 'C0FIXTURE01';
/**
 * The list mask that the built reader sends. The test holds the copy, so the script holds none.
 * A live run proves the copy against the parameters that the transport received.
 */
const listFields =
  'nextPageToken,users(id,primaryEmail,name(givenName,familyName,fullName),orgUnitPath,suspended,suspensionReason,archived,lastLoginTime,creationTime,isEnrolledIn2Sv,isAdmin,isDelegatedAdmin,organizations(primary,department,title),aliases,customSchemas)';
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

/**
 * The admin cases of Decision 1 and Decision 5. One user holds each flag alone, one holds both,
 * one is a suspended admin, one is an archived admin, one active admin has no 2-step value, one
 * user has no flag, and one is not an admin.
 */
const adminOne = {
  users: [
    rawUser({
      id: 'admin-2001',
      primaryEmail: 'super@example.org',
      isAdmin: true,
      isEnrolledIn2Sv: true,
      suspended: false,
      archived: false,
    }),
    rawUser({
      id: 'admin-2002',
      primaryEmail: 'delegated@example.org',
      isDelegatedAdmin: true,
      isEnrolledIn2Sv: false,
      suspended: false,
      archived: false,
    }),
    rawUser({
      id: 'admin-2003',
      primaryEmail: 'both@example.org',
      isAdmin: true,
      isDelegatedAdmin: true,
      isEnrolledIn2Sv: false,
      suspended: false,
      archived: false,
    }),
    rawUser({
      id: 'admin-2004',
      primaryEmail: 'suspended@example.org',
      isAdmin: true,
      isEnrolledIn2Sv: true,
      suspended: true,
      archived: false,
    }),
  ],
};
const adminTwo = {
  users: [
    rawUser({
      id: 'admin-2005',
      primaryEmail: 'archived@example.org',
      isDelegatedAdmin: true,
      isEnrolledIn2Sv: true,
      suspended: false,
      archived: true,
    }),
    rawUser({
      id: 'admin-2006',
      primaryEmail: 'noflags@example.org',
      suspended: false,
      archived: false,
    }),
    rawUser({
      id: 'admin-2007',
      primaryEmail: 'plain@example.org',
      isAdmin: false,
      isDelegatedAdmin: false,
      isEnrolledIn2Sv: true,
      suspended: false,
      archived: false,
    }),
    // A delegated admin with no 2-step value maps to false and counts as without 2-step.
    rawUser({
      id: 'admin-2008',
      primaryEmail: 'unknown2sv@example.org',
      isDelegatedAdmin: true,
      suspended: false,
      archived: false,
    }),
  ],
};

const adminPages = [adminOne, adminTwo].map((raw) => ({
  raw,
  observations: (raw.users ?? []).map(userObservation),
}));

test('the tally counts each user once and applies the built precedence', () => {
  assert.equal(statusOf({ suspended: true, archived: false }), 'suspended');
  assert.equal(statusOf({ suspended: false, archived: true }), 'archived');
  assert.equal(statusOf({ suspended: true, archived: true }), 'archived');
  assert.equal(statusOf({ suspended: false, archived: false }), 'active');

  const tally = summarize(pages, customerId, listFields);

  assert.equal(tally.counts.pages, 2);
  assert.equal(tally.counts.listed, 6);
  assert.equal(tally.counts.distinct, 5);
  assert.equal(tally.counts.duplicateIds, 1);
  assert.deepEqual(tally.counts.statuses, {
    active: 2,
    suspended: 1,
    archived: 2,
  });
  // No fixture user carries an admin flag.
  assert.deepEqual(tally.counts.roles, { super: 0, delegated: 0, none: 5 });
  assert.equal(tally.counts.bothAdminFlags, 0);
  assert.deepEqual(tally.counts.rawIsAdmin, { true: 0, false: 0, missing: 6 });
  assert.deepEqual(tally.counts.rawIsDelegatedAdmin, {
    true: 0,
    false: 0,
    missing: 6,
  });
  assert.deepEqual(tally.counts.rawIsEnrolledIn2Sv, {
    true: 0,
    false: 0,
    missing: 6,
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
  assert.equal(tally.counts.total, 5);
  assert.equal(tally.counts.suspendedSum, 1);

  assert.deepEqual(tally.equalities.total, {
    total: 5,
    distinct: 5,
    equal: true,
  });
  assert.deepEqual(tally.equalities.suspended, {
    suspendedSum: 1,
    statusCount: 1,
    equal: true,
  });
  assert.deepEqual(tally.equalities.root, {
    rootTotal: 5,
    total: 5,
    equal: true,
  });
  assert.deepEqual(tally.equalities.statusSum, {
    active: 2,
    suspended: 1,
    archived: 2,
    total: 5,
    equal: true,
  });
  // A zero count has no link, and the copy with a count of 1 answers no selected user.
  assert.deepEqual(tally.equalities.admins, {
    count: 0,
    selected: 0,
    equal: true,
  });
  assert.deepEqual(tally.equalities.adminsWithoutTwoStep, {
    count: 0,
    selected: 0,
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
  assert.deepEqual(tally.findings, {
    l4Total: 'equal',
    l4Suspended: 'equal',
    statusForms: 'missing-flags-seen',
    adminMask: 'flags-in-mask',
    adminFlagForms: 'missing-flags-seen',
    l5Admins: 'equal',
    l5AdminsWithoutTwoStep: 'equal',
    adminsAtLeastOne: 'no',
  });
});

test('an empty list answers no-users, and zero equals zero', () => {
  const tally = summarize([], customerId, listFields);

  assert.equal(tally.counts.distinct, 0);
  assert.equal(tally.counts.listed, 0);
  assert.equal(tally.counts.treeRows, 0);
  assert.equal(tally.counts.rootTotal, 0);
  assert.equal(tally.equalities.total.equal, true);
  assert.equal(tally.equalities.suspended.equal, true);
  assert.equal(tally.equalities.root.equal, true);
  assert.deepEqual(tally.equalities.statusSum, {
    active: 0,
    suspended: 0,
    archived: 0,
    total: 0,
    equal: true,
  });
  assert.deepEqual(tally.equalities.admins, {
    count: 0,
    selected: 0,
    equal: true,
  });
  assert.deepEqual(tally.equalities.adminsWithoutTwoStep, {
    count: 0,
    selected: 0,
    equal: true,
  });
  assert.deepEqual(tally.findings, {
    l4Total: 'no-users',
    l4Suspended: 'no-users',
    statusForms: 'every-flag-present',
    adminMask: 'flags-in-mask',
    adminFlagForms: 'every-flag-present',
    l5Admins: 'no-users',
    l5AdminsWithoutTwoStep: 'no-users',
    adminsAtLeastOne: 'no',
  });
});

test('the admin tally counts each role, status, flag form, and link selection', () => {
  // Decision 5: both flags read super, a single flag reads its own role, no flag reads none.
  assert.equal(adminRoleOf({ isAdmin: true, isDelegatedAdmin: true }), 'super');
  assert.equal(
    adminRoleOf({ isAdmin: true, isDelegatedAdmin: false }),
    'super',
  );
  assert.equal(
    adminRoleOf({ isAdmin: false, isDelegatedAdmin: true }),
    'delegated',
  );
  assert.equal(
    adminRoleOf({ isAdmin: false, isDelegatedAdmin: false }),
    'none',
  );
  assert.equal(twoStepOf({ twoStepEnrolled: true }), 'enrolled');
  assert.equal(twoStepOf({ twoStepEnrolled: false }), 'not-enrolled');

  const tally = summarize(adminPages, customerId, listFields);
  const text = JSON.stringify(tally);

  assert.equal(tally.counts.distinct, 8);
  assert.deepEqual(tally.counts.statuses, {
    active: 6,
    suspended: 1,
    archived: 1,
  });
  assert.deepEqual(tally.counts.roles, {
    super: 3,
    delegated: 3,
    none: 2,
  });
  assert.equal(tally.counts.bothAdminFlags, 1);
  assert.equal(tally.counts.admins, 4);
  assert.equal(tally.counts.adminsWithoutTwoStep, 3);
  // Each raw flag keeps its three forms over the eight listed users.
  assert.deepEqual(tally.counts.rawIsAdmin, { true: 3, false: 1, missing: 4 });
  assert.deepEqual(tally.counts.rawIsDelegatedAdmin, {
    true: 4,
    false: 1,
    missing: 3,
  });
  assert.deepEqual(tally.counts.rawIsEnrolledIn2Sv, {
    true: 4,
    false: 2,
    missing: 2,
  });
  assert.deepEqual(tally.equalities.statusSum, {
    active: 6,
    suspended: 1,
    archived: 1,
    total: 8,
    equal: true,
  });
  // The link entries select the active super and delegated users, and the second link drops the
  // enrolled ones. A suspended or archived admin falls outside both counts.
  assert.deepEqual(tally.equalities.admins, {
    count: 4,
    selected: 4,
    equal: true,
  });
  assert.deepEqual(tally.equalities.adminsWithoutTwoStep, {
    count: 3,
    selected: 3,
    equal: true,
  });
  assert.deepEqual(tally.findings, {
    l4Total: 'equal',
    l4Suspended: 'equal',
    statusForms: 'every-flag-present',
    adminMask: 'flags-in-mask',
    adminFlagForms: 'missing-flags-seen',
    l5Admins: 'equal',
    l5AdminsWithoutTwoStep: 'equal',
    adminsAtLeastOne: 'yes',
  });
  // The entry text and the user values stay out of the tally that the evidence serializes.
  assert.equal(text.includes('adminRole'), false);
  assert.equal(text.includes('super@example.org'), false);

  // An unsupported entry, an unsupported operator, and no entry list make the side null.
  const users = [...adminPages.flatMap((page) => page.observations)];
  assert.equal(
    selectedByEntries(users, [
      { field: 'department', operator: 'is', values: ['x'] },
    ]),
    null,
  );
  assert.equal(
    selectedByEntries(users, [
      { field: 'status', operator: 'within', path: '/' },
    ]),
    null,
  );
  assert.equal(selectedByEntries(users, null), null);
});

test('an unsupported link entry refuses the side before any user is counted', () => {
  const activeOnly = [{ field: 'status', operator: 'is', values: ['active'] }];
  const unsupported = {
    field: 'orgUnitPath',
    operator: 'within',
    path: '/',
  };
  // The drill-through schema accepts the trailing entry, so only the selection helper refuses it.
  assert.equal(
    userDrillThroughSchema.parse([...activeOnly, unsupported]).length,
    2,
  );

  const suspended = userObservation(
    rawUser({
      id: 'admin-3001',
      primaryEmail: 'suspended@example.org',
      suspended: true,
    }),
  );
  // The first entry fails, so a data-dependent check would stop before the trailing entry.
  assert.equal(selectedByEntries([suspended], activeOnly), 0);
  assert.equal(
    selectedByEntries([suspended], [...activeOnly, unsupported]),
    null,
  );
  assert.deepEqual(
    equalityOf(0, selectedByEntries([suspended], [...activeOnly, unsupported])),
    { count: 0, selected: null, equal: false },
  );

  // An empty collection never enters the user loop, so validation must not depend on users.
  assert.equal(selectedByEntries([], activeOnly), 0);
  assert.equal(selectedByEntries([], [...activeOnly, unsupported]), null);
  assert.deepEqual(
    equalityOf(0, selectedByEntries([], [...activeOnly, unsupported])),
    { count: 0, selected: null, equal: false },
  );

  // The supported link controls keep their equal answer.
  assert.deepEqual(equalityOf(0, selectedByEntries([], activeOnly)), {
    count: 0,
    selected: 0,
    equal: true,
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
  const dir = await mkdtemp(join(tmpdir(), 'cc-fleet-l5-'));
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
  assert.equal(result.evidence.check, 'fleet-status-l5');
  assert.equal(requests.length, 2);
  // The evidence repeats the three list parameters of the first request and no other parameter.
  assert.equal(result.evidence.listParameters.projection, 'full');
  assert.equal(result.evidence.listParameters.maxResults, 500);
  assert.equal(
    result.evidence.listParameters.fields,
    requests[0].params.fields,
  );
  assert.equal(listFields.includes('isAdmin'), true);
  assert.equal(listFields.includes('isDelegatedAdmin'), true);
  assert.equal(requests[0].params.fields.includes('isAdmin'), true);
  assert.equal(requests[0].params.fields.includes('isDelegatedAdmin'), true);
  assert.equal(result.evidence.findings.adminMask, 'flags-in-mask');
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
    'bothAdminFlags',
    'distinct',
    'duplicateIds',
    'listed',
    'pages',
    'rawArchived',
    'rawIsAdmin',
    'rawIsDelegatedAdmin',
    'rawIsEnrolledIn2Sv',
    'rawSuspended',
    'requests',
    'roles',
    'rootTotal',
    'statuses',
    'suspendedSum',
    'total',
    'treeRows',
    'treeTruncated',
  ]);
  assert.deepEqual(result.evidence.findings, {
    l4Total: 'equal',
    l4Suspended: 'equal',
    statusForms: 'missing-flags-seen',
    adminMask: 'flags-in-mask',
    adminFlagForms: 'missing-flags-seen',
    l5Admins: 'equal',
    l5AdminsWithoutTwoStep: 'equal',
    adminsAtLeastOne: 'no',
  });
  // The evidence holds no link and no entry text of the drill-through.
  const text = JSON.stringify(result.evidence);
  assert.equal(text.includes('filters'), false);
  assert.equal(text.includes('/users?'), false);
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
  const fleet = userFleetStatusSql(FULL_ACCESS, customerId);
  const grid = entityPageSql(
    userDescriptor,
    FULL_ACCESS,
    customerId,
    suspended,
  ).count;
  const unfiltered = entityPageSql(
    userDescriptor,
    FULL_ACCESS,
    customerId,
    plain,
  ).count;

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

test('the count statement and both admin link counts use the same admin expressions', () => {
  const fleet = userFleetStatusSql(FULL_ACCESS, customerId);
  // The count statement holds the exact role and 2-step expressions that the script names.
  assert.ok(fleet.text.includes(ADMIN_ROLE_CASE), fleet.text);
  assert.ok(fleet.text.includes(TWO_STEP_CASE), fleet.text);
  assert.ok(
    fleet.text.includes(
      `FILTER (WHERE ${STATUS_CASE}='active' AND ${ADMIN_ROLE_CASE} IN ('super','delegated'))`,
    ),
    fleet.text,
  );
  assert.ok(
    fleet.text.includes(
      `FILTER (WHERE ${STATUS_CASE}='active' AND ${ADMIN_ROLE_CASE} IN ('super','delegated') AND ${TWO_STEP_CASE}='not-enrolled')`,
    ),
    fleet.text,
  );

  // The entries come from the built link function, not a copy of the entry list.
  const linked = { sync: {}, users: { admins: 1, adminsWithoutTwoStep: 1 } };
  const entriesOf = (key) => {
    const link = userFleetStatusLink(linked, { section: 'users', key });
    assert.equal(typeof link, 'string');
    const filters = new URL(link, 'https://example.invalid').searchParams.get(
      'filters',
    );
    return userDrillThroughSchema.parse(JSON.parse(filters));
  };
  const countFor = (predicates) =>
    entityPageSql(userDescriptor, FULL_ACCESS, customerId, {
      predicates,
      sort: { field: 'status', direction: 'asc' },
      offset: 0,
      limit: 100,
    }).count.text;

  const admins = countFor(entriesOf('admins'));
  assert.ok(admins.includes(`${STATUS_CASE}=ANY(`), admins);
  assert.ok(admins.includes(`${ADMIN_ROLE_CASE}=ANY(`), admins);

  const withoutTwoStep = countFor(entriesOf('adminsWithoutTwoStep'));
  assert.ok(withoutTwoStep.includes(`${STATUS_CASE}=ANY(`), withoutTwoStep);
  assert.ok(withoutTwoStep.includes(`${ADMIN_ROLE_CASE}=ANY(`), withoutTwoStep);
  assert.ok(withoutTwoStep.includes(`${TWO_STEP_CASE}=ANY(`), withoutTwoStep);
});

test('the evidence path carries the check and the UTC date of the run', () => {
  assert.equal(
    evidencePath('2026-12-05T23:59:59.000Z'),
    'deployment/evidence/fleet-status-l5-2026-12-05.json',
  );
  assert.equal(
    evidencePath('2026-12-06T00:00:00.000Z'),
    'deployment/evidence/fleet-status-l5-2026-12-06.json',
  );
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

/** Start a local server for the list URL and point every origin of the client to it. */
async function startListServer(t) {
  const received = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    received.push([request.method, decodeURIComponent(request.url), body]);
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close() && server.closeAllConnections());
  const client = new OAuth2Client();
  client.setCredentials({
    access_token: 'fixture',
    expiry_date: Date.now() + 3_600_000,
  });
  client.transporter.defaults.fetchImplementation = (url, init) =>
    fetch(
      `http://127.0.0.1:${server.address().port}${url.pathname}${url.search}`,
      init,
    );
  return { client, received };
}

test('live-guard-rest: the fleet guard refuses each option and query outside the list read', async (t) => {
  const observer = observeReaderRequests();
  t.after(() => observer.stop());
  const { client, received } = await startListServer(t);
  const params = { customer: customerId };
  const valid = { url: listUrl, method: 'GET', params };
  for (const [label, options] of [
    ['a POST method', { ...valid, method: 'POST' }],
    [
      'a POST in a query name',
      { ...valid, params: { ...params, $httpMethod: 'DELETE' } },
    ],
    [
      'a POST in the URL query',
      { url: `${listUrl}?$httpMethod=DELETE`, method: 'GET' },
    ],
    [
      'a method override header',
      { ...valid, headers: { 'x-http-method-override': 'DELETE' } },
    ],
    ['a data body', { ...valid, data: { id: 'user-1001' } }],
    ['a raw body', { ...valid, body: '{}' }],
    ['a changed base URL', { ...valid, baseURL: 'https://other.example.org' }],
    ['an adapter', { ...valid, adapter: (config, next) => next(config) }],
    ['one user', { url: `${listUrl}/user-1001`, method: 'GET' }],
    ['an unknown query name', { ...valid, params: { ...params, extra: '1' } }],
    ['an unknown URL query name', { url: `${listUrl}?extra=1`, method: 'GET' }],
    [
      'a batch with one list GET part',
      batchOf([{ method: 'GET', path: '/admin/directory/v1/users' }]),
    ],
    [
      'a lowercase method with data',
      { url: listUrl, method: 'get', data: { value: 1 } },
    ],
    [
      'a lowercase method with false data',
      { url: listUrl, method: 'get', data: false },
    ],
    ['a string query', { url: listUrl, method: 'GET', params: 'other=1' }],
    [
      'a query as a list of pairs',
      { url: listUrl, method: 'GET', params: [['other', '1']] },
    ],
    ['a Boolean query', { url: listUrl, method: 'GET', params: true }],
  ]) {
    await assert.rejects(
      client.request(options),
      { code: 'request-refused' },
      label,
    );
    assert.deepEqual(received, [], label);
  }
  assert.deepEqual(observer.records, [], 'no call is admitted');
  // Each query name that `userPages` sends passes the guard.
  const allowed = {
    url: listUrl,
    method: 'GET',
    params: {
      customer: customerId,
      projection: 'full',
      maxResults: 500,
      fields: 'nextPageToken,users(id)',
      pageToken: 'page-2',
    },
  };
  await client.request(allowed);
  assert.equal(received.length, 1);
  assert.equal(received[0][0], 'GET');
  const query = new URL(received[0][1], 'https://example.invalid').searchParams;
  assert.deepEqual(
    [...query.keys()].sort(),
    Object.keys(allowed.params).sort(),
  );
});

test('live-guard-rest: a fleet request changed after the call keeps the read values', async (t) => {
  const observer = observeReaderRequests();
  t.after(() => observer.stop());
  const { client, received } = await startListServer(t);
  for (const [label, mutate] of [
    [
      'the URL',
      (options) => {
        options.url = `${listUrl}/user-1001`;
      },
    ],
    [
      'the method',
      (options) => {
        options.method = 'POST';
      },
    ],
    [
      'a query value',
      (options) => {
        options.params.projection = 'minimal';
      },
    ],
    [
      'a new query name',
      (options) => {
        options.params.$httpMethod = 'DELETE';
      },
    ],
  ]) {
    const before = received.length;
    const options = {
      url: listUrl,
      method: 'GET',
      params: { customer: customerId, projection: 'full' },
    };
    const sending = client.request(options);
    mutate(options);
    await sending;
    assert.equal(received.length, before + 1, label);
    assert.equal(received[before][0], 'GET', label);
    const sent = new URL(received[before][1], 'https://example.invalid');
    assert.equal(sent.pathname, '/admin/directory/v1/users', label);
    assert.deepEqual(
      [...sent.searchParams.keys()],
      ['customer', 'projection'],
      label,
    );
    assert.equal(sent.searchParams.get('projection'), 'full', label);
  }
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
    check: 'fleet-status-l5',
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
  assert.deepEqual(leakReport({ ...evidence, check: 'l5' }, identifiers), []);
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
    counts: {
      listed: 1000,
      distinct: 1000,
      total: 1000,
      suspendedSum: 0,
    },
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
  // A failed list answers unknown for every finding, the new ones included.
  assert.deepEqual(
    Object.values(result.evidence.findings),
    Array(8).fill('unknown'),
  );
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
  assert.deepEqual(
    Object.values(result.evidence.findings),
    Array(8).fill('unknown'),
  );
  assert.deepEqual(result.evidence.http, { statuses: [403] });
  assert.deepEqual(result.evidence.listParameters, {
    projection: 'full',
    maxResults: 500,
    fields: requests[0].params.fields,
  });
  assert.equal(result.evidence.counts.pages, 0);
  assert.equal(result.evidence.counts.requests, 1);
});
