import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { mockGoogle, mockToken } from './admin-sdk-mock-fixture.mjs';

const directoryScope = (name) =>
  `https://www.googleapis.com/auth/admin.directory.${name}`;

/**
 * The account actions of the Users S4 design on the full mock stack. Each check previews and
 * confirms through the public origin, the real Kestra flow runs the job, and the real worker
 * writes to the mock. The mock counts the sign-outs of each user.
 */
export async function qualifyUserAccountsOnMock({
  mock,
  migrator,
  customer,
  call,
  headers,
  session,
  control,
  groupRoleUserIds,
}) {
  // The repository test loader resolves the extensionless imports of the contracts.
  await import('../libs/application-contracts/test-register.mjs');
  const {
    GOOGLE_HEALTH_CAPABILITY_IDS,
    googleHealthResponseSchema,
    jobAccountRowsPageSchema,
    jobListSchema,
    userAccountFailureText,
    userAccountJobReceiptSchema,
    userAccountPreviewSchema,
    userAccountTargetsPageSchema,
  } = await import('../libs/application-contracts/src/index.ts');
  const domain = `/domains/${mock.customerId}`;
  const results = [];

  /** Call one API route as the review administrator. The session renews first. */
  const api = async (method, path, body, status = 200) => {
    await session();
    const answer = await call(path, { method, headers: headers(), body });
    assert.equal(answer.status, status, `${method} ${path}: ${answer.text}`);
    return JSON.parse(answer.text);
  };
  const cachedUser = async (userId) =>
    (await api('GET', `/api/users/${userId}`)).user;
  const googleUser = async (userId) => {
    const answer = await mockGoogle({
      mock,
      host: 'admin.googleapis.com',
      path: `/admin/directory/v1/users/${userId}`,
      token: await mockToken(mock, directoryScope('user.readonly')),
    });
    assert.equal(answer.status, 200, answer.text);
    return JSON.parse(answer.text);
  };
  /** The sign-out count of each user that has one. */
  const signOuts = async () =>
    Object.fromEntries(
      (await control(`${domain}/sign-outs`))
        .filter((user) => user.signOutCount > 0)
        .map((user) => [user.id, user.signOutCount]),
    );
  const addFault = (body) =>
    control(`${domain}/faults`, { method: 'POST', body });
  const clearFaults = () => control(`${domain}/faults`, { method: 'DELETE' });

  /** Preview and confirm one action. */
  const start = async (action, source, typedPhrase = null) => {
    const preview = userAccountPreviewSchema.parse(
      await api(
        'POST',
        '/api/users/account-previews',
        { ...source, action, destination: null },
        201,
      ),
    );
    const { displayId } = userAccountJobReceiptSchema.parse(
      await api(
        'POST',
        `/api/users/account-previews/${preview.previewId}/confirm`,
        { digest: preview.digest, typedPhrase },
        201,
      ),
    );
    return { action, preview, displayId };
  };
  /** Wait for the end of one started job, and read its rows. */
  const ended = async ({ action, preview, displayId }) => {
    // The worker runs on its real clock, and its last read-back can leave 90 seconds after the write.
    const deadline = Date.now() + 240_000;
    for (;;) {
      const [job] = jobListSchema.parse(
        await api('GET', `/api/jobs?jobId=${displayId}&limit=1`),
      ).jobs;
      if (job?.finishedAt) {
        const { rows, totals } = jobAccountRowsPageSchema.parse(
          await api('GET', `/api/jobs/${displayId}/account-rows`),
        );
        return { preview, job, rows, totals };
      }
      assert.ok(
        Date.now() < deadline,
        `The ${action} job did not end: ${JSON.stringify(job ?? null)}`,
      );
      await delay(500);
    }
  };
  const run = async (...values) => await ended(await start(...values));
  /** A read at second 40 or later proves the change. */
  const assertReadBack = (job) =>
    assert.ok(
      Date.parse(job.finishedAt) - Date.parse(job.startedAt) >= 40_000,
      `The job ended before second 40: ${JSON.stringify(job)}`,
    );

  const plainUsers = async (count) => {
    const { rows } = await migrator.query(
      `SELECT user_id FROM cc.users
        WHERE customer_id=$1 AND removed_at IS NULL AND NOT suspended
          AND NOT is_admin AND NOT is_delegated_admin AND user_id<>ALL($2)
        ORDER BY user_id LIMIT $3`,
      [customer, groupRoleUserIds, count],
    );
    assert.equal(rows.length, count, `The stack holds ${count} plain users.`);
    return rows.map((row) => row.user_id);
  };
  const plain = await plainUsers(14);
  const [suspended, hung] = plain;
  const several = plain.slice(2, 5);
  const { rows: connection } = await migrator.query(
    'SELECT user_id FROM cc.users WHERE customer_id=$1 AND lower(primary_email)=lower($2)',
    [customer, mock.adminEmail],
  );
  assert.equal(connection.length, 1, 'The cache holds the connection account.');

  // 1. Suspend one user, then Reactivate. Google, the details, and the job row agree each time.
  for (const [action, after] of [
    ['suspend', true],
    ['reactivate', false],
  ]) {
    const { job, rows } = await run(action, { userId: suspended });
    assert.equal(job.status, 'completed', JSON.stringify([job, rows]));
    assertReadBack(job);
    assert.deepEqual(
      rows.map((row) => [
        ...[row.userId, row.outcome, row.failureText],
        ...[row.currentValue, row.newValue],
      ]),
      [[suspended, 'succeeded', null, !after, after]],
    );
    assert.equal((await googleUser(suspended)).suspended, after, action);
    assert.equal((await cachedUser(suspended)).suspended, after, action);
  }
  assert.deepEqual(await signOuts(), {}, 'No action signed a user out.');
  results.push(
    'Suspend and Reactivate of one user reach the mock, the user details, and the job row: pass',
  );

  // 2. Sign out a selection that holds the connection account.
  const key = { gridId: 'users', tabId: randomUUID() };
  await api('POST', '/api/users/selection/ops', {
    ...key,
    ops: [{ op: 'select', ids: [...several, connection[0].user_id] }],
  });
  const selection = await run('sign-out', key, 'SIGN OUT');
  assert.deepEqual(
    [
      ...[selection.preview.selected, selection.preview.proposed],
      ...[selection.job.status, selection.totals.succeeded],
    ],
    [4, 3, 'completed', 3],
    JSON.stringify(selection),
  );
  const { targets } = userAccountTargetsPageSchema.parse(
    await api(
      'GET',
      `/api/users/account-previews/${selection.preview.previewId}/targets?view=excluded`,
    ),
  );
  assert.deepEqual(
    targets.map((target) => [target.userId, target.reason]),
    [[connection[0].user_id, 'connection-account']],
  );
  const counts = Object.fromEntries(several.map((userId) => [userId, 1]));
  assert.deepEqual(await signOuts(), counts);
  results.push(
    'Sign out of a selection signs three users out once and leaves the connection account: pass',
  );

  // 3. A lost answer. The request ends after 10 seconds, and the mock signs the user out at 15.
  // The fault holds one request, so a second request would count at once.
  await addFault({
    ...{ kind: 'hang', method: 'directory.users.signOut' },
    ...{ ms: 15_000, count: 1 },
  });
  const lost = await run('sign-out', { userId: hung });
  assert.deepEqual(
    [lost.job.status, lost.totals.unknown, lost.rows[0].outcome],
    ['needs-review', 1, 'unknown'],
    JSON.stringify(lost),
  );
  await delay(8_000);
  counts[hung] = 1;
  assert.deepEqual(await signOuts(), counts, 'The mock counts one sign-out.');
  await clearFaults();
  results.push(
    'a lost sign-out answer reads Unknown, ends the job needs-review, and never repeats: pass',
  );

  // 4. No token for the scope of the sign-out. No request leaves the worker.
  await addFault({
    ...{ kind: 'remove-scope', clientId: mock.key.client_id },
    scope: directoryScope('user.security'),
  });
  const refused = await run('sign-out', { userId: several[0] });
  await clearFaults();
  assert.deepEqual(
    [refused.job.status, refused.rows[0].outcome, refused.rows[0].failureText],
    ['failed', 'failed', userAccountFailureText('delegation-not-authorized')],
    JSON.stringify(refused),
  );
  assert.deepEqual(await signOuts(), counts, 'The refusal signed nobody out.');
  results.push(
    'a sign-out without its scope reads Failed with delegation-not-authorized: pass',
  );

  // 5. The health check of every capability. It signs nobody out.
  const healthPath = '/api/google-connection/health';
  const { health } = googleHealthResponseSchema.parse(
    await api('GET', healthPath),
  );
  const checked = googleHealthResponseSchema.parse(
    await api(
      'POST',
      `${healthPath}/check`,
      {
        customerId: mock.customerId,
        generation: health.generation,
        capabilities: GOOGLE_HEALTH_CAPABILITY_IDS,
      },
      201,
    ),
  );
  assert.equal(GOOGLE_HEALTH_CAPABILITY_IDS.length, 13);
  assert.deepEqual(
    checked.health.capabilities
      .map((item) => [item.capability, item.scopeVerified, item.failure])
      .toSorted(),
    GOOGLE_HEALTH_CAPABILITY_IDS.map((id) => [id, true, null]).toSorted(),
  );
  assert.deepEqual(await signOuts(), counts, 'The check signed nobody out.');
  results.push('a health check passes for all 13 capabilities: pass');

  // 6. A lost answer of a Suspend. The request ends after 10 seconds, and the mock applies the
  // change at 15. The second fault delays nothing. Its count shows how many requests arrived.
  for (const fault of [
    { ms: 15_000, count: 1 },
    { ms: 1, count: 10 },
  ])
    await addFault({
      ...{ kind: 'hang', method: 'directory.users.patch' },
      ...fault,
    });
  const late = await run('suspend', { userId: suspended });
  const faults = await control(`${domain}/faults`);
  await clearFaults();
  assert.deepEqual(
    [late.job.status, late.rows[0].outcome, late.rows[0].failureText],
    ['completed', 'succeeded', null],
    JSON.stringify(late),
  );
  assert.deepEqual(
    faults.map((fault) => fault.remaining),
    [0, 9],
    'One request left, and it met the hang.',
  );
  assert.equal((await googleUser(suspended)).suspended, true);
  assert.equal((await cachedUser(suspended)).suspended, true);
  results.push(
    'a lost Suspend answer reads Succeeded from the read-back, and the request never repeats: pass',
  );

  // 7. Eight people each change one user. Then an administrator suspends a ninth one. The wait of
  // the eight jobs holds no place of the pool, so the ninth write leaves at once.
  const settingsPath = '/api/job-settings';
  const saveSettings = async (settings) => {
    const { customerId, revision } = await api('GET', settingsPath);
    const input = { customerId, expectedRevision: revision, settings };
    await api('POST', settingsPath, { requestId: randomUUID(), ...input }, 201);
  };
  const stored = await api('GET', settingsPath);
  await saveSettings({ ...stored.effective, batchConcurrency: 4 });
  try {
    const started = [];
    for (const userId of plain.slice(5))
      started.push(await start('suspend', { userId }));
    const confirmed = Date.now();
    while (!(await googleUser(plain.at(-1))).suspended) {
      assert.ok(Date.now() - confirmed < 120_000, 'The Suspend never left.');
      await delay(50);
    }
    const milliseconds = Date.now() - confirmed;
    assert.ok(
      milliseconds < 3_000,
      `The Suspend left after ${milliseconds} ms`,
    );
    for (const one of started) {
      const { job, rows } = await ended(one);
      assert.equal(job.status, 'completed', JSON.stringify([job, rows]));
      assertReadBack(job);
    }
    results.push(
      `a Suspend behind eight single changes reaches the mock ${milliseconds} ms after its confirm: pass`,
    );

    // 8. A job of four batches loses its last batch in each attempt. The errors branch reads each
    // sent user back, and no user gets a second write.
    await saveSettings({ ...stored.effective, jobBatchSize: 1 });
    const stopped = userAccountFailureText('interrupted');
    for (const [place, fault, writes] of [
      ['before its request', `NEW.status='running' AND NEW.attempt<3`, 3],
      ['after its request', `NEW.status='succeeded'`, 4],
    ]) {
      const key = { gridId: 'users', tabId: randomUUID() };
      const ids = await plainUsers(4);
      await api('POST', '/api/users/selection/ops', {
        ...key,
        ops: [{ op: 'select', ids }],
      });
      await migrator.query(
        `CREATE FUNCTION cc.mock_lost_batch() RETURNS trigger LANGUAGE plpgsql
           AS $$ BEGIN RAISE EXCEPTION 'The batch is lost.'; END $$;
         CREATE TRIGGER mock_lost_batch BEFORE UPDATE ON cc.job_execution_batches FOR EACH ROW
           WHEN (NEW.step_name='updateApiData' AND NEW.batch=3 AND ${fault})
           EXECUTE FUNCTION cc.mock_lost_batch()`,
      );
      try {
        // This fault delays nothing. Its count shows how many requests arrived.
        await addFault({
          ...{ kind: 'hang', method: 'directory.users.patch' },
          ...{ ms: 1, count: 10 },
        });
        const { job, rows } = await run('suspend', key, 'SUSPEND');
        const [{ remaining }] = await control(`${domain}/faults`);
        const label = `${place}: ${JSON.stringify([job, rows])}`;
        const lost = writes === 4 ? ['succeeded', null] : ['failed', stopped];
        assert.deepEqual(
          rows.map(({ outcome, failureText }) => [outcome, failureText]),
          [...Array(3).fill(['succeeded', null]), lost],
          label,
        );
        assert.deepEqual(
          [job.status, 10 - remaining],
          ['failed', writes],
          label,
        );
        for (const { userId, outcome } of rows) {
          const changed = outcome === 'succeeded';
          assert.equal((await googleUser(userId)).suspended, changed, label);
          assert.equal((await cachedUser(userId)).suspended, changed, label);
        }
        assertReadBack(job);
        const seconds =
          (Date.parse(job.finishedAt) - Date.parse(job.startedAt)) / 1000;
        results.push(
          `a job that loses one of four batches ${place} shows each sent user Succeeded after ${writes} writes and ${seconds} s: pass`,
        );
      } finally {
        await migrator.query('DROP FUNCTION cc.mock_lost_batch() CASCADE');
        await clearFaults();
      }
    }
  } finally {
    // A null value takes the number of the installer again.
    await saveSettings(
      stored.settings ?? { ...stored.effective, batchConcurrency: null },
    );
  }

  // The cached flags show no role of these two users. Each one holds its role through a group.
  for (const userId of groupRoleUserIds) {
    const user = await cachedUser(userId);
    assert.deepEqual([user.isAdmin, user.isDelegatedAdmin], [false, false]);
  }
  return results;
}
