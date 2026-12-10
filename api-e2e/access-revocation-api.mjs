import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

export async function qualifyAccessRevocation({
  login,
  setSubject,
  restartReplica,
  restartRedis,
  request,
  publicOrigin,
  replicaOrigin,
  ca,
  migrator,
  observer,
  redis,
  evidenceDirectory,
}) {
  setSubject('invited-platform-user');
  let unrelatedCookie;
  try {
    const result = await login();
    unrelatedCookie = result.finish.headers['set-cookie']
      .find((value) => value.startsWith('__Host-cc-session='))
      .split(';')[0];
  } finally {
    setSubject('administrator');
  }
  const unrelatedResponse = await request(`${publicOrigin}/api/auth/session`, {
    ca,
    cookie: unrelatedCookie,
  });
  assert.equal(unrelatedResponse.status, 200);
  const unrelated = JSON.parse(unrelatedResponse.text).identity;
  const sessions = [];
  for (let index = 0; index < 2; index++) {
    const result = await login();
    const cookie = result.finish.headers['set-cookie']
      .find((value) => value.startsWith('__Host-cc-session='))
      .split(';')[0];
    const response = await request(`${publicOrigin}/api/auth/session`, {
      ca,
      cookie,
    });
    assert.equal(response.status, 200);
    const session = JSON.parse(response.text);
    const key = `cc:auth:session:${createHash('sha256').update(cookie.split('=')[1]).digest('hex')}`;
    sessions.push({ cookie, session, key, stored: await redis.get(key) });
  }
  const { cookie, session } = sessions[0];
  const principalId = session.identity.id;
  const auditCount = async () =>
    Number(
      (
        await migrator.query(
          "SELECT count(*) FROM cc.security_events WHERE actor_id=$1 AND event='preferences-changed'",
          [principalId],
        )
      ).rows[0].count,
    );
  const beforeCount = await auditCount();
  const previous = (
    await migrator.query(
      'SELECT preferences FROM cc.application_principals WHERE id=$1',
      [principalId],
    )
  ).rows[0].preferences;
  const proposed = {
    theme: previous.theme === 'light' ? 'dark' : 'light',
    navigationCollapsed: !previous.navigationCollapsed,
  };
  let pending;
  await migrator.query('BEGIN');
  try {
    await migrator.query(
      'SELECT id FROM cc.application_principals WHERE id=$1 FOR UPDATE',
      [principalId],
    );
    pending = request(`${publicOrigin}/api/auth/preferences`, {
      ca,
      cookie,
      method: 'POST',
      body: proposed,
      headers: { origin: publicOrigin, 'x-csrf-token': session.csrfToken },
    });
    void pending.catch(() => undefined);
    // Observe the blocked write after authentication reads the previous version.
    let blocked = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      const result = await observer.query(
        "SELECT count(*) FROM pg_stat_activity WHERE datname='cc-app' AND wait_event_type='Lock' AND query LIKE 'UPDATE cc.application_principals SET preferences=%'",
      );
      if (Number(result.rows[0].count) > 0) {
        blocked = true;
        break;
      }
      await delay(10);
    }
    assert.equal(
      blocked,
      true,
      'The preference request must reach its database write before revocation.',
    );
    await migrator.query(
      'UPDATE cc.application_principals SET permission_version=permission_version+1 WHERE id=$1',
      [principalId],
    );
    await migrator.query('COMMIT');
  } catch (error) {
    await migrator.query('ROLLBACK');
    await pending?.catch(() => undefined);
    throw error;
  }
  const rejected = await pending;
  // The save holds no commit mark, so the filter names the access change (S1 design 3.9, EC19).
  assert.equal(rejected.status, 409);
  assert.deepEqual(JSON.parse(rejected.text), { reason: 'access-reloaded' });
  assert.deepEqual(
    (
      await migrator.query(
        'SELECT preferences FROM cc.application_principals WHERE id=$1',
        [principalId],
      )
    ).rows[0].preferences,
    previous,
  );
  assert.equal(await auditCount(), beforeCount);
  // The same request continues on the new version (Q1). One row commits and one audit row follows.
  const repeated = await request(`${publicOrigin}/api/auth/preferences`, {
    ca,
    cookie,
    method: 'POST',
    body: proposed,
    headers: { origin: publicOrigin, 'x-csrf-token': session.csrfToken },
  });
  // The preferences route answers a created write (201) as it does without contention.
  assert.equal(repeated.status, 201, repeated.text);
  assert.equal(await auditCount(), beforeCount + 1);
  // The remaining checks read the session refusal, which only a disabled person keeps
  // (S1 design 3.9): a session of an enabled person now continues.
  await migrator.query(
    'UPDATE cc.application_principals SET enabled=false WHERE id=$1',
    [principalId],
  );
  const revokedEntry = async (key) => {
    const value = JSON.parse(await redis.get(key));
    assert.equal(value.accessChanged, true);
    assert.equal(value.csrfToken, undefined);
    assert.equal(value.permissionVersion, undefined);
    const ttl = await redis.ttl(key);
    assert.ok(ttl > 0 && ttl <= 60, `The revoked entry TTL ${ttl} is bounded.`);
  };
  const concurrent = await Promise.all(
    [0, 1].map(() =>
      request(`${publicOrigin}/api/auth/session`, {
        ca,
        cookie: sessions[0].cookie,
      }),
    ),
  );
  for (const response of concurrent) {
    assert.equal(response.status, 401);
    assert.equal(JSON.parse(response.text).code, 'access-changed');
  }
  const sequential = await request(`${publicOrigin}/api/auth/session`, {
    ca,
    cookie: sessions[0].cookie,
  });
  assert.equal(sequential.status, 401);
  assert.equal(JSON.parse(sequential.text).code, 'access-changed');
  await revokedEntry(sessions[0].key);
  for (const [index, origin] of [publicOrigin, replicaOrigin].entries()) {
    const stale = sessions[index];
    for (const restored of [false, true]) {
      if (restored) await redis.set(stale.key, stale.stored, { EX: 60 });
      const response = await request(`${origin}/api/auth/session`, {
        ca,
        cookie: stale.cookie,
      });
      assert.equal(response.status, 401);
      assert.equal(JSON.parse(response.text).code, 'access-changed');
      await revokedEntry(stale.key);
    }
  }
  for (const origin of [publicOrigin, replicaOrigin]) {
    const response = await request(`${origin}/api/auth/session`, {
      ca,
      cookie: unrelatedCookie,
    });
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.text).identity, unrelated);
    const denied = await request(
      `${origin}/api/platform-users/${unrelated.id}`,
      { ca, cookie },
    );
    assert.equal(denied.status, 401);
    assert.equal(denied.text.includes(unrelated.id), false);
  }
  await restartReplica();
  await redis.set(sessions[1].key, sessions[1].stored, { EX: 60 });
  const afterRestart = await request(`${replicaOrigin}/api/auth/session`, {
    ca,
    cookie: sessions[1].cookie,
  });
  assert.equal(afterRestart.status, 401);
  assert.equal(JSON.parse(afterRestart.text).code, 'access-changed');
  await revokedEntry(sessions[1].key);
  redis = await restartRedis();
  for (const [index, origin] of [publicOrigin, replicaOrigin].entries()) {
    const stale = sessions[index];
    let missing;
    for (let attempt = 0; attempt < 100; attempt++) {
      missing = await request(`${origin}/api/auth/session`, {
        ca,
        cookie: stale.cookie,
      });
      if (missing.status !== 503) break;
      await delay(100);
    }
    assert.equal(missing.status, 401);
    await redis.set(stale.key, stale.stored, { EX: 60 });
    const restored = await request(`${origin}/api/auth/session`, {
      ca,
      cookie: stale.cookie,
    });
    assert.equal(restored.status, 401);
    assert.equal(JSON.parse(restored.text).code, 'access-changed');
    await revokedEntry(stale.key);
  }
  await redis.expire(sessions[0].key, 1);
  await delay(1100);
  assert.equal(await redis.get(sessions[0].key), null);
  const afterExpiry = await request(`${publicOrigin}/api/auth/session`, {
    ca,
    cookie: sessions[0].cookie,
  });
  assert.equal(afterExpiry.status, 401);
  assert.equal(JSON.parse(afterExpiry.text).code, 'unauthenticated');
  assert.equal(
    (
      await request(`${publicOrigin}/api/auth/session`, {
        ca,
        cookie: unrelatedCookie,
      })
    ).status,
    401,
  );
  // The person is enabled again for the checks that follow (S1 design 3.9).
  await migrator.query(
    'UPDATE cc.application_principals SET enabled=true WHERE id=$1',
    [principalId],
  );
  setSubject('invited-platform-user');
  try {
    const result = await login();
    const freshCookie = result.finish.headers['set-cookie']
      .find((value) => value.startsWith('__Host-cc-session='))
      .split(';')[0];
    const response = await request(`${publicOrigin}/api/auth/session`, {
      ca,
      cookie: freshCookie,
    });
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.text).identity, unrelated);
  } finally {
    setSubject('administrator');
  }
  await writeFile(
    `${evidenceDirectory}/access-revocation-api.json`,
    JSON.stringify(
      {
        status: 'passed',
        sourceRevision: execFileSync('git', ['rev-parse', 'HEAD'], {
          encoding: 'utf8',
        }).trim(),
        recordedAt: new Date().toISOString(),
        checks: [
          'preference write waits behind a concurrent permission-version change',
          'the refused save answers the access reload, and the same save then commits once',
          'concurrent and later requests of a disabled person read the same access-changed reason',
          'the revoked session entry expires and then reports no session',
          'both API replicas reject previous sessions',
          'restored Redis sessions cannot restore revoked access',
          'direct requests with guessed principal IDs disclose no data',
          'API restart and Redis loss cannot restore revoked access',
          'unrelated users retain access and recover unchanged after Redis loss',
        ],
        limits: [
          'School integration and background Google credential independence require their remaining implementation.',
        ],
      },
      null,
      2,
    ),
  );
}
