/**
 * Writes the four account bodies through the Google user writer against the pinned
 * admin-sdk-mock, and reads each one back with the masked read. Each write is one batch part with
 * the user write scope; each masked read is one batch part with the read-only user scope. No live
 * Google call. Run the file inside `nx run google-connection:test`.
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { OAuth2Client } from 'google-auth-library';
import { startMock } from '@campuscommander/admin-sdk-mock';
import { GOOGLE_CAPABILITIES } from '@campus/application-contracts';
import { GoogleBatchService } from './batch.ts';
import { validateServiceAccount } from './credential.ts';
import { GoogleUserReader, GoogleUserWriter } from './users.ts';

const scopeOf = (id) =>
  GOOGLE_CAPABILITIES.find((capability) => capability.id === id).scope;
const readScope = scopeOf('user-inventory');
const writeScope = scopeOf('user-changes');
/** A user ID that no seed can hold, for the missing-user part. */
const unknownUserId = '00000000-0000-4000-8000-000000000000';
const statusMask = ['suspended', 'suspensionReason', 'orgUnitPath'];
const flagMask = ['changePasswordAtNextLogin'];
const signal = () => AbortSignal.timeout(60_000);

let mock;
let domain;
let writer;
let readCredential;
let writeCredential;
let users;

/** A delegated credential whose grant holds exactly these scopes. */
function credentialFor(scopes) {
  const key = mock.credential(domain.customerId, scopes);
  return {
    serviceAccount: validateServiceAccount(key, key.client_id),
    subject: domain.adminEmail,
  };
}

const write = (writes, credential = writeCredential) =>
  writer.writeAccounts(credential, writes, signal());
const read = (userIds, mask = statusMask, credential = readCredential) =>
  writer.accountReads(credential, userIds, mask, signal());
/** The masked state of one user on the mock. */
const stateOf = async (userId, mask) =>
  (await read([userId], mask)).values.get(userId);

before(async () => {
  mock = await startMock();
  // The proxy and its CA route every Google client of this process to the mock.
  mock.useInProcess();
  domain = await mock.createDomain({
    tier: 'small',
    seed: 'account-writer-fixture',
  });
  readCredential = credentialFor([readScope]);
  writeCredential = credentialFor([writeScope]);
  const batch = new GoogleBatchService();
  writer = new GoogleUserWriter({ batch });
  users = [];
  for await (const page of new GoogleUserReader({ batch }).userPages(
    readCredential,
    domain.customerId,
    signal(),
  ))
    users.push(
      ...page.filter(
        (user) => !user.suspended && user.primaryEmail !== domain.adminEmail,
      ),
    );
  assert.ok(users.length >= 3, 'the seed holds at least three active users');
});

after(async () => {
  await mock?.close();
});

test('the four account bodies write on the mock and read back with their masks', async () => {
  const { userId, orgUnitPath } = users[0];
  const destination = users.find(
    (user) => user.orgUnitPath !== orgUnitPath,
  ).orgUnitPath;
  const steps = [
    {
      body: { suspended: true },
      state: { suspended: true, suspensionReason: 'ADMIN', orgUnitPath },
    },
    {
      body: { suspended: false },
      state: { suspended: false, suspensionReason: null, orgUnitPath },
    },
    {
      body: { orgUnitPath: destination },
      state: {
        suspended: false,
        suspensionReason: null,
        orgUnitPath: destination,
      },
    },
  ];
  for (const { body, state } of steps) {
    const result = await write([{ userId, body }]);
    assert.deepEqual([...result.failed.keys()], [], JSON.stringify(body));
    assert.deepEqual(result.succeeded.get(userId), [
      { userId, ...state, changePasswordAtNextLogin: false },
    ]);
    assert.deepEqual(await stateOf(userId, statusMask), state);
  }
  assert.deepEqual(await stateOf(userId, flagMask), {
    changePasswordAtNextLogin: false,
  });
  const flagged = await write([
    { userId, body: { changePasswordAtNextLogin: true } },
  ]);
  assert.equal(
    flagged.succeeded.get(userId)[0].changePasswordAtNextLogin,
    true,
  );
  assert.deepEqual(await stateOf(userId, flagMask), {
    changePasswordAtNextLogin: true,
  });
  // The flag write changed no other account field.
  assert.deepEqual(await stateOf(userId, statusMask), steps[2].state);
});

test('a write takes the write scope alone, and a wrong scope sends nothing', async () => {
  const { userId } = users[1];
  const before = await stateOf(userId, statusMask);
  await assert.rejects(
    write([{ userId, body: { suspended: true } }], readCredential),
    { name: 'GoogleConnectionError', code: 'delegation-not-authorized' },
  );
  assert.deepEqual(await stateOf(userId, statusMask), before);
  assert.equal(before.suspended, false);
});

test('a masked account read takes the read-only scope alone', async () => {
  const { userId } = users[1];
  await assert.rejects(read([userId], statusMask, writeCredential), {
    name: 'GoogleConnectionError',
    code: 'delegation-not-authorized',
  });
  assert.deepEqual(Object.keys(await stateOf(userId, statusMask)), statusMask);
});

test('a missing user and an unknown destination fail only their part', async () => {
  const [, moved, kept] = users;
  const destination = users.find(
    (user) => user.orgUnitPath !== moved.orgUnitPath,
  ).orgUnitPath;
  const result = await write([
    { userId: moved.userId, body: { orgUnitPath: destination } },
    { userId: unknownUserId, body: { orgUnitPath: destination } },
    { userId: kept.userId, body: { orgUnitPath: '/No such unit' } },
  ]);
  assert.deepEqual([...result.succeeded.keys()], [moved.userId]);
  assert.equal(result.failed.get(unknownUserId).kind, 'not-found');
  assert.equal(result.failed.get(unknownUserId).status, 404);
  const refused = result.failed.get(kept.userId);
  assert.equal(refused.kind, 'rejected');
  assert.equal(refused.status, 400);
  const reads = await read([moved.userId, kept.userId, unknownUserId]);
  assert.equal(reads.values.get(moved.userId).orgUnitPath, destination);
  assert.equal(reads.values.get(kept.userId).orgUnitPath, kept.orgUnitPath);
  assert.deepEqual(reads.missing, [unknownUserId]);
});

/** The sign-out record of the mock, for the users that it signed out. */
const signedOut = async () =>
  Object.fromEntries(
    (await mock.control('GET', `/domains/${domain.customerId}/sign-outs`))
      .filter((user) => user.signOutCount > 0)
      .map((user) => [user.id, user.signOutCount]),
  );

/** An unmodified Google client whose token holds these scopes. */
async function rawClient(scopes) {
  const client = new OAuth2Client();
  client.setCredentials({
    access_token: await mock.token(domain.customerId, { scopes }),
  });
  return client;
}

/** Every user resource of the mock, as Google answers it. */
async function rawUsers() {
  const client = await rawClient([readScope]);
  const found = [];
  let pageToken;
  do {
    const { data } = await client.request({
      url: 'https://admin.googleapis.com/admin/directory/v1/users',
      params: {
        customer: domain.customerId,
        projection: 'full',
        maxResults: 500,
        ...(pageToken ? { pageToken } : {}),
      },
    });
    found.push(...data.users);
    pageToken = data.nextPageToken;
  } while (pageToken);
  return found;
}

test('a sign-out counts once for each user, changes no user field, and takes its own scope', async () => {
  const targets = users.slice(0, 3).map((user) => user.userId);
  const before = await rawUsers();
  // The write scope of a user does not sign a user out.
  await assert.rejects(
    writer.signOutUsers(writeCredential, targets, signal()),
    {
      name: 'GoogleConnectionError',
      code: 'delegation-not-authorized',
    },
  );
  assert.deepEqual(await signedOut(), {});
  const result = await writer.signOutUsers(
    credentialFor([scopeOf('user-sign-out')]),
    [...targets, unknownUserId],
    signal(),
  );
  assert.deepEqual([...result.succeeded.keys()].sort(), [...targets].sort());
  assert.deepEqual([...result.failed.keys()], [unknownUserId]);
  assert.equal(result.failed.get(unknownUserId).kind, 'not-found');
  assert.deepEqual(
    await signedOut(),
    Object.fromEntries(targets.map((userId) => [userId, 1])),
  );
  assert.deepEqual(await rawUsers(), before);
});

test('a token of the user write scope alone gets 403 for a sign-out', async () => {
  const before = await signedOut();
  const client = await rawClient([writeScope]);
  await assert.rejects(
    client.request({
      url: `https://admin.googleapis.com/admin/directory/v1/users/${users[0].userId}/signOut`,
      method: 'POST',
    }),
    (error) => error.response.status === 403,
  );
  assert.deepEqual(await signedOut(), before);
});
