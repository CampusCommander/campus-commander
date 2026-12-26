import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { mockGoogle, mockToken } from './admin-sdk-mock-fixture.mjs';

export const PATCH = 'directory.users.patch';
/** The mock takes one from this count for each `PATCH` of a user, and it shows the rest. */
const COUNT = 1_000_000;
export const outcome = (name, reason = null, refusal = null) => ({
  outcome: name,
  reason,
  refusal,
});
/** The body of one reset with a new request ID. */
export const resetBody = (userId, password) => ({
  requestId: randomUUID(),
  userId,
  password,
  changeAtNextSignIn: true,
});

/** Count the `PATCH` calls of a user at the mock. */
export function patchCounter({ mock, control }) {
  const faults = `/domains/${mock.customerId}/faults`;
  const patches = async () => {
    const [counter] = await control(faults);
    return COUNT - counter.remaining;
  };
  /** Run a body under fault rules. The answer holds its result and the number of its `PATCH` calls. */
  const counted = async (rules, body) => {
    await control(faults, { method: 'DELETE' });
    // The first rule holds each `PATCH` for 1 millisecond, so it only counts them.
    const counter = { kind: 'hang', method: PATCH, ms: 1, count: COUNT };
    for (const rule of [counter, ...rules])
      await control(faults, { method: 'POST', body: rule });
    try {
      return [await body(), await patches()];
    } finally {
      await control(faults, { method: 'DELETE' });
    }
  };
  /** Wait until the mock counted one `PATCH`. */
  const patched = async () => {
    const sent = Date.now() + 15_000;
    while ((await patches()) < 1) {
      assert.ok(Date.now() < sent, 'The write did not reach the mock.');
      await delay(100);
    }
  };
  return { counted, patched };
}

/**
 * The password reset of the Users S4 design on the full mock stack: the public origin, the built API,
 * PostgreSQL, and the write path of the mock. The API sends each reset, so no Kestra flow runs here.
 * `makePassword` makes the password of each case and takes the name of that case.
 */
export async function qualifyUserPasswordResetsOnMock({
  mock,
  migrator,
  customer,
  call,
  headers,
  session,
  control,
  restartApi,
  groupRoleUserIds,
  makePassword,
}) {
  const { counted, patched } = patchCounter({ mock, control });
  const results = [];

  /** Call one API route as the review administrator. The session renews first. */
  const api = async (method, path, { body, status = 200 } = {}) => {
    await session();
    // A held send answers after 10 seconds, so the client waits longer.
    const options = { method, headers: headers(), body, timeout: 40_000 };
    const answer = await call(path, options);
    assert.equal(answer.status, status, `${method} ${path}: ${answer.text}`);
    return JSON.parse(answer.text);
  };
  const post = (body) => api('POST', '/api/users/password-resets', { body });
  const read = (requestId) =>
    api('GET', `/api/users/password-resets/${requestId}`);
  const bodyOf = (userId, name) => resetBody(userId, makePassword(name));
  const googleUser = async (userId) => {
    const answer = await mockGoogle({
      mock,
      host: 'admin.googleapis.com',
      path: `/admin/directory/v1/users/${userId}`,
      token: await mockToken(
        mock,
        'https://www.googleapis.com/auth/admin.directory.user.readonly',
      ),
    });
    assert.equal(answer.status, 200, answer.text);
    const { suspended, changePasswordAtNextLogin } = JSON.parse(answer.text);
    return { suspended, changePasswordAtNextLogin };
  };
  const plainUsers = async (suspended, limit) => {
    const { rows } = await migrator.query(
      `SELECT user_id FROM cc.users
        WHERE customer_id=$1 AND removed_at IS NULL AND suspended=$2
          AND NOT is_admin AND NOT is_delegated_admin AND user_id<>ALL($3)
        ORDER BY user_id DESC LIMIT $4`,
      [customer, suspended, groupRoleUserIds, limit],
    );
    assert.equal(rows.length, limit, 'The mock stack holds the plain users.');
    return rows.map((row) => row.user_id);
  };

  /** The mock writes 15 seconds after the request, and the API ends the request after 10. */
  const held = { kind: 'hang', method: PATCH, ms: 15_000, count: 1 };

  const [suspended] = await plainUsers(true, 1);
  const [hung, stopped] = await plainUsers(false, 2);

  // 1. A suspended user. The mock changes the flag of the next sign-in and nothing else.
  assert.deepEqual(await googleUser(suspended), {
    suspended: true,
    changePasswordAtNextLogin: false,
  });
  const body = bodyOf(suspended, 'accepted, and its repeated request');
  const done = [outcome('done'), 1];
  assert.deepEqual(await counted([], () => post(body)), done);
  assert.deepEqual(await googleUser(suspended), {
    suspended: true,
    changePasswordAtNextLogin: true,
  });
  assert.deepEqual(
    await counted([], () => post(body)),
    [outcome('done'), 0],
    'A repeated request answers the stored reset.',
  );
  const next = { ...body, requestId: randomUUID() };
  assert.deepEqual(await counted([], () => post(next)), done);
  results.push(
    'a reset of a suspended user writes once for each request ID, and the user stays suspended: pass',
  );

  // 2. The job page of the reset, from the built API.
  const { rows: jobs } = await migrator.query(
    `SELECT j.display_id FROM cc.jobs j JOIN cc.user_password_resets r USING(job_id)
      WHERE r.request_id=$1`,
    [body.requestId],
  );
  const job = `/api/jobs/${jobs[0].display_id}`;
  const page = await api('GET', `${job}/account-rows`);
  assert.deepEqual(
    page.rows.map((row) => [row.userId, row.outcome, row.newValue]),
    [[suspended, 'succeeded', null]],
  );
  assert.equal((await api('GET', job)).canCancel, false);
  assert.deepEqual(await api('GET', `${job}/targets`, { status: 409 }), {
    reason: 'job-targets-unavailable',
  });
  results.push(
    'the job page of a reset shows its one row, no targets, and no cancel: pass',
  );

  // 3. Each protected user, and a role read that fails. No write leaves the API.
  for (const [index, userId] of groupRoleUserIds.entries())
    assert.deepEqual(
      await counted([], () =>
        post(bodyOf(userId, `protected user ${index + 1}`)),
      ),
      [outcome('failed', 'account-protected', 'google-administrator'), 0],
    );
  const refusedRead = {
    ...{ kind: 'status', method: 'directory.roleAssignments.list' },
    ...{ status: 403, reason: 'forbidden', count: 100 },
  };
  assert.deepEqual(
    await counted([refusedRead], () => post(bodyOf(hung, 'failed role read'))),
    [outcome('failed', 'permission-denied'), 0],
  );
  results.push(
    'a role through a group and a failed role read stop the reset before a write: pass',
  );

  // 4. A lost answer of Google.
  const lost = await counted([held], async () => {
    const answer = await post(bodyOf(hung, 'unclear answer'));
    // A second write would count at once. The first one ends 5 seconds after the answer.
    await delay(8_000);
    return answer;
  });
  assert.deepEqual(lost, [outcome('unknown', 'network-failure'), 1]);
  const again = bodyOf(hung, 'new reset after the unclear answer');
  assert.deepEqual(await counted([], () => post(again)), done);
  results.push(
    'a lost answer reads Unknown after one write, and a new reset of the user works: pass',
  );

  // 5. The API process ends while Google holds the write. No process holds the reset any more, so only
  // the job timer of the next process can settle it.
  const restarted = await counted([held], async () => {
    const lostBody = bodyOf(stopped, 'API restart after the send');
    const sending = post(lostBody).then(
      () => 'an answer',
      () => 'no answer',
    );
    await patched();
    await restartApi({ kill: true });
    assert.equal(await sending, 'no answer');
    const end = Date.now() + 60_000;
    for (;;) {
      const stored = await read(lostBody.requestId);
      if (stored.outcome !== 'running') return stored;
      assert.ok(Date.now() < end, 'The reset did not end in 60 seconds.');
      await delay(1_000);
    }
  });
  assert.deepEqual(restarted, [outcome('unknown', 'interrupted'), 1]);
  results.push(
    'a reset that an API restart ends reads Unknown within 60 seconds after one write: pass',
  );
  return results;
}
