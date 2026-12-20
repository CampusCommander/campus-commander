import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

/**
 * S1 design 3.7: the direct asset grant refusals of S1 design 3.7 and OU design Q8.
 *
 * The review refuses a proposed set with an asset action unless the set is every action at
 * platform scope. The invitation check refuses every asset action at create and at confirm.
 * Every check states its preconditions first. The suite reads the stored connection as
 * `access-routes.integration.mjs` does, and creates one example connection when the run holds
 * none. It deletes every row that it adds and restores every row that it changes.
 */
export async function qualifyDirectGrants({
  runtime,
  migrator,
  connect,
  close,
  issuer,
  password,
}) {
  let connection = (await migrator.query('SELECT * FROM cc.google_connection'))
    .rows[0];
  const results = [];
  const failures = [];
  const principals = [];
  const invitations = [];
  const correlations = [];
  const credentials = [];
  const connections = [];
  const subjects = [];
  const platform = { kind: 'platform' };
  const sql = (text, values = []) => migrator.query(text, values);
  let customer = connection?.customer_id;
  const answer = async (client, text, values) =>
    (await client.query(text, values)).rows[0]?.result;
  const rejects = async (promise, expected = {}) => {
    try {
      await promise;
    } catch (error) {
      if (expected.code && error.code !== expected.code)
        throw new Error(
          `error ${error.code} instead of ${expected.code}: ${error.message}`,
        );
      if (expected.detail && error.detail !== expected.detail)
        throw new Error(
          `detail ${error.detail} instead of ${expected.detail}: ${error.message}`,
        );
      if (expected.message && !expected.message.test(error.message))
        throw new Error(
          `message ${error.message} does not match ${expected.message}`,
        );
      return error;
    }
    throw new Error(`expected a rejection ${JSON.stringify(expected)}`);
  };
  const check = async (name, body) => {
    try {
      await body();
      results.push(`${name}: pass`);
    } catch (error) {
      failures.push(name);
      results.push(`${name}: FAIL ${error.message}`);
    }
    process.stderr.write(`check ${results.at(-1)}\n`);
  };
  const count = async (table, where = '', values = []) =>
    (
      await sql(
        `SELECT count(*)::int AS count FROM cc.${table} ${where}`,
        values,
      )
    ).rows[0].count;
  const principal = async (label, { enabled = true } = {}) => {
    const id = randomUUID();
    const subject = `s1b11-${label}-${randomUUID()}`;
    await sql(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled) VALUES($1,$2,$3,$4,$5)',
      [id, issuer, subject, `S1B11 ${label}`, enabled],
    );
    principals.push(id);
    subjects.push(subject);
    return id;
  };
  const grant = async (principalId, action, scope = platform) =>
    sql(
      'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
      [principalId, action, JSON.stringify(scope)],
    );
  const platformAdmin = async (label) => {
    const id = await principal(label);
    const actions = (
      await sql('SELECT action FROM cc.application_actions ORDER BY action')
    ).rows;
    for (const { action } of actions) await grant(id, action);
    return id;
  };
  const fullPlatformSet = async () =>
    (
      await sql(
        `SELECT jsonb_agg(jsonb_build_object('action',action,'scope','{"kind":"platform"}'::jsonb) ORDER BY action) AS grants
           FROM cc.application_actions`,
      )
    ).rows[0].grants;
  const versionOf = async (principalId) =>
    (
      await sql(
        'SELECT permission_version,scope_revision,enabled FROM cc.application_principals WHERE id=$1',
        [principalId],
      )
    ).rows[0];
  const grantsOf = async (principalId) =>
    (
      await sql(
        'SELECT action,scope FROM cc.application_grants WHERE principal_id=$1 ORDER BY action,scope',
        [principalId],
      )
    ).rows;
  const review = (
    actor,
    version,
    target,
    targetVersion,
    enabled,
    grants,
    client = runtime,
  ) =>
    answer(
      client,
      'SELECT cc.review_platform_access($1,$2,$3,$4,$5,$6) AS result',
      [actor, version, target, targetVersion, enabled, JSON.stringify(grants)],
    );
  const change = (
    actor,
    version,
    target,
    targetVersion,
    enabled,
    grants,
    client = runtime,
  ) => {
    const correlation = randomUUID();
    correlations.push(correlation);
    return answer(
      client,
      'SELECT cc.change_platform_access($1,$2,$3,$4,$5,$6,$7,$8) AS result',
      [
        actor,
        version,
        target,
        targetVersion,
        enabled,
        JSON.stringify(grants),
        correlation,
        '[]',
      ],
    );
  };

  const cleanupOwned = async ({
    principals: ownedPrincipals,
    invitations: ownedInvitations,
    credentials: ownedCredentials,
    connections: ownedConnections,
  }) => {
    const errors = [];
    const attempt = async (label, text, values) => {
      try {
        await sql(text, values);
      } catch (error) {
        errors.push(`${label}: ${error.message}`);
      }
    };
    await attempt(
      'access changes',
      'DELETE FROM cc.application_access_changes WHERE actor_id=ANY($1::uuid[]) OR principal_id=ANY($1::uuid[])',
      [ownedPrincipals],
    );
    await attempt(
      'invitations',
      'DELETE FROM cc.application_invitations WHERE created_by=ANY($1::uuid[]) OR id=ANY($2::uuid[])',
      [ownedPrincipals, ownedInvitations],
    );
    await attempt(
      'grants',
      'DELETE FROM cc.application_grants WHERE principal_id=ANY($1::uuid[])',
      [ownedPrincipals],
    );
    if (ownedConnections.length)
      await attempt(
        'connections',
        'DELETE FROM cc.google_connection WHERE customer_id=ANY($1::text[])',
        [ownedConnections],
      );
    if (ownedCredentials.length)
      await attempt(
        'credentials',
        'DELETE FROM cc.google_credentials WHERE id=ANY($1::uuid[])',
        [ownedCredentials],
      );
    // Audit card 3: security events stay, and so do the principals they name (eng-lead ruling
    // P4).
    await attempt(
      'principals',
      `DELETE FROM cc.application_principals p
        WHERE p.id=ANY($1::uuid[]) AND NOT EXISTS (
          SELECT 1 FROM cc.security_events e
            WHERE e.actor_id=p.id OR e.target_id=p.id)`,
      [ownedPrincipals],
    );
    return errors;
  };
  const leftovers = async () => {
    const problems = [];
    const expectZero = async (label, text, values) => {
      try {
        const count = (await sql(text, values)).rows[0].count;
        if (count !== 0) problems.push(`${label}: ${count} rows remain`);
      } catch (error) {
        problems.push(`${label}: ${error.message}`);
      }
    };
    await expectZero(
      'principals',
      `SELECT count(*)::int AS count FROM cc.application_principals p
        WHERE p.id=ANY($1::uuid[]) AND NOT EXISTS (
          SELECT 1 FROM cc.security_events e
            WHERE e.actor_id=p.id OR e.target_id=p.id)`,
      [principals],
    );
    await expectZero(
      'principal subjects',
      `SELECT count(*)::int AS count FROM cc.application_principals p
        WHERE p.subject=ANY($1::text[]) AND NOT EXISTS (
          SELECT 1 FROM cc.security_events e
            WHERE e.actor_id=p.id OR e.target_id=p.id)`,
      [subjects],
    );
    await expectZero(
      'grants',
      'SELECT count(*)::int AS count FROM cc.application_grants WHERE principal_id=ANY($1::uuid[])',
      [principals],
    );
    await expectZero(
      'invitations',
      'SELECT count(*)::int AS count FROM cc.application_invitations WHERE id=ANY($1::uuid[]) OR created_by=ANY($2::uuid[])',
      [invitations, principals],
    );
    await expectZero(
      'access changes',
      'SELECT count(*)::int AS count FROM cc.application_access_changes WHERE actor_id=ANY($1::uuid[]) OR principal_id=ANY($1::uuid[])',
      [principals],
    );
    if (connections.length)
      await expectZero(
        'connections',
        'SELECT count(*)::int AS count FROM cc.google_connection WHERE customer_id=ANY($1::text[])',
        [connections],
      );
    if (credentials.length)
      await expectZero(
        'credentials',
        'SELECT count(*)::int AS count FROM cc.google_credentials WHERE id=ANY($1::uuid[])',
        [credentials],
      );
    return problems;
  };

  let failure = null;
  try {
    if (!connection) {
      // The suite alone runs after the migrations and no other suite. It takes the connection of
      // the run, and creates one example connection when the run holds none. Each write is owned
      // as it succeeds, so a later setup failure still restores the database.
      const customerId = 'C0s1b11fixture';
      const credential = randomUUID();
      const confirmer = await principal('fixture');
      await sql(
        'INSERT INTO cc.google_credentials(id,generation,customer_id,envelope,client_id,delegated_subject) VALUES($1,1,$2,NULL,$3,$4)',
        [credential, customerId, '123456', 'admin@example.org'],
      );
      credentials.push(credential);
      connection = (
        await sql(
          `INSERT INTO cc.google_connection(customer_id,credential_id,generation,observation,observed_at,confirmed_by,encryption_key_id)
           VALUES($1,$2,1,$3::jsonb,clock_timestamp(),$4,$5) RETURNING *`,
          [
            customerId,
            credential,
            JSON.stringify({
              customerId,
              primaryDomain: 'example.org',
              domains: [
                {
                  name: 'example.org',
                  primary: true,
                  verified: true,
                  aliases: [],
                },
              ],
            }),
            confirmer,
            'fixture-key',
          ],
        )
      ).rows[0];
      connections.push(customerId);
      customer = connection.customer_id;
    }

    await check(
      'P1 the review refuses an asset action at platform or district scope, alone or beside customer:read',
      async () => {
        // Preconditions: actor P1 is a full platform administrator; target P1 holds no grant.
        const actor = await platformAdmin('p1-actor');
        const target = await principal('p1-target');
        const proposals = [
          [{ action: 'devices:read', scope: platform }],
          [{ action: 'users:write', scope: platform }],
          [{ action: 'jobs:manage', scope: platform }],
          [
            { action: 'customer:read', scope: platform },
            { action: 'devices:read', scope: platform },
          ],
          [
            { action: 'customer:read', scope: platform },
            { action: 'users:write', scope: platform },
          ],
          [
            { action: 'customer:read', scope: platform },
            { action: 'jobs:manage', scope: platform },
          ],
          [
            {
              action: 'devices:read',
              scope: { kind: 'district', customerId: customer },
            },
          ],
        ];
        for (const grants of proposals) {
          const error = await rejects(
            review(actor, 1, target, 1, true, grants),
            { code: '22023', detail: 'asset-grant-refused' },
          );
          assert.equal(
            error.message,
            'Device, user, and job permissions come from access assignments.',
          );
        }
      },
    );

    await check(
      'P2 the full platform set reviews as at the base, a partial set refuses, and the full set disabled reaches the last administrator rule',
      async () => {
        // Preconditions: actor P2 is a full platform administrator; target P2 holds no grant.
        const actor = await platformAdmin('p2-actor');
        const target = await principal('p2-target');
        const full = await fullPlatformSet();
        const reviewed = await review(actor, 1, target, 1, true, full);
        assert.deepEqual(
          reviewed.proposed.grants.map((entry) => entry.action),
          full.map((entry) => entry.action),
        );
        assert.equal(reviewed.proposed.enabled, true);
        // The full set without customer:read is a partial set, so it refuses.
        await rejects(
          review(
            actor,
            1,
            target,
            1,
            true,
            full.filter((entry) => entry.action !== 'customer:read'),
          ),
          { code: '22023', detail: 'asset-grant-refused' },
        );
        // The full set with enabled false reaches the last administrator rule. One transaction on
        // the migrator connection disables every other full administrator, and the review runs on
        // that connection so it sees the change. The rule then raises before the call returns.
        await sql('BEGIN');
        try {
          await sql(
            'UPDATE cc.application_principals p SET enabled=false WHERE p.id<>$1 AND cc.full_platform_administrator(p.id)',
            [actor],
          );
          await rejects(review(actor, 1, actor, 1, false, full, migrator), {
            code: '42501',
            detail: 'last-administrator',
          });
        } finally {
          await sql('ROLLBACK');
        }
      },
    );

    await check(
      'P3 a refused save writes no grant, receipt, or event and keeps the target state',
      async () => {
        // Preconditions: actor P3 is a full platform administrator; target P3 holds no grant,
        // no receipt, and no event.
        const actor = await platformAdmin('p3-actor');
        const target = await principal('p3-target');
        const proposals = [
          [{ action: 'devices:read', scope: platform }],
          [{ action: 'users:write', scope: platform }],
          [{ action: 'jobs:manage', scope: platform }],
          [
            { action: 'customer:read', scope: platform },
            { action: 'devices:read', scope: platform },
          ],
          [
            { action: 'customer:read', scope: platform },
            { action: 'users:write', scope: platform },
          ],
          [
            { action: 'customer:read', scope: platform },
            { action: 'jobs:manage', scope: platform },
          ],
          [
            {
              action: 'devices:read',
              scope: { kind: 'district', customerId: customer },
            },
          ],
        ];
        for (const grants of proposals) {
          const before = await versionOf(target);
          const grantsBefore = await grantsOf(target);
          const receiptsBefore = await count(
            'application_access_changes',
            'WHERE principal_id=$1',
            [target],
          );
          const eventsBefore = await count(
            'security_events',
            'WHERE target_id=$1',
            [target],
          );
          await rejects(change(actor, 1, target, 1, true, grants), {
            code: '22023',
            detail: 'asset-grant-refused',
          });
          assert.deepEqual(await versionOf(target), before);
          assert.deepEqual(await grantsOf(target), grantsBefore);
          assert.equal(
            await count('application_access_changes', 'WHERE principal_id=$1', [
              target,
            ]),
            receiptsBefore,
          );
          assert.equal(
            await count('security_events', 'WHERE target_id=$1', [target]),
            eventsBefore,
          );
        }
      },
    );

    await check(
      'P4 a stale target answers conflict and an actor without the action answers delegation before the asset refusal',
      async () => {
        // Preconditions: actor P4 is a full platform administrator; actor P4 limited holds
        // platform-users:read and platform-users:manage only; target P4 holds no grant.
        const actor = await platformAdmin('p4-actor');
        const limited = await principal('p4-limited');
        await grant(limited, 'platform-users:read');
        await grant(limited, 'platform-users:manage');
        const target = await principal('p4-target');
        await rejects(
          review(actor, 1, target, 2, true, [
            { action: 'devices:read', scope: platform },
          ]),
          { code: 'P0001', detail: 'conflict' },
        );
        await rejects(
          review(limited, 1, target, 1, true, [
            { action: 'devices:read', scope: platform },
          ]),
          { code: '42501', detail: 'delegation' },
        );
      },
    );

    await check(
      'P5 a target with fixture district asset grants takes a proposal without asset actions',
      async () => {
        // Preconditions: actor P5 is a full platform administrator; target P5 holds fixture
        // devices:read and devices:write grants at the stored connection district.
        const actor = await platformAdmin('p5-actor');
        const target = await principal('p5-target');
        const district = { kind: 'district', customerId: customer };
        await grant(target, 'devices:read', district);
        await grant(target, 'devices:write', district);
        const first = await change(actor, 1, target, 1, true, [
          { action: 'customer:read', scope: platform },
        ]);
        assert.equal(first.principal.permissionVersion, 2);
        assert.deepEqual(first.principal.grants, [
          { action: 'customer:read', scope: platform },
        ]);
        const second = await change(actor, 1, target, 2, true, [
          { action: 'customer:read', scope: platform },
          { action: 'security-events:read', scope: platform },
        ]);
        assert.equal(second.principal.permissionVersion, 3);
        assert.deepEqual(second.principal.grants, [
          { action: 'customer:read', scope: platform },
          { action: 'security-events:read', scope: platform },
        ]);
        assert.equal(
          await count('application_access_changes', 'WHERE principal_id=$1', [
            target,
          ]),
          2,
        );
      },
    );

    await check(
      'P6 the invitation create refuses an asset action and accepts customer:read',
      async () => {
        // Preconditions: actor P6 is a full platform administrator; no invitation of this check
        // exists.
        const actor = await platformAdmin('p6-actor');
        for (const action of ['devices:read', 'users:read', 'jobs:read']) {
          const correlation = randomUUID();
          const label = `P6 ${action}`;
          await rejects(
            sql('SELECT cc.create_invitation($1,$2,$3,$4,$5,$6,$7,$8)', [
              actor,
              1,
              label,
              null,
              'a'.repeat(64),
              JSON.stringify([{ action, scope: platform }]),
              24,
              correlation,
            ]),
            { code: '42501' },
          );
          assert.equal(
            await count('application_invitations', 'WHERE label=$1', [label]),
            0,
          );
          assert.equal(
            await count('security_events', 'WHERE correlation_id=$1', [
              correlation,
            ]),
            0,
          );
        }
        const created = (
          await sql(
            'SELECT cc.create_invitation($1,$2,$3,$4,$5,$6,$7,$8) AS id',
            [
              actor,
              1,
              'P6 customer read',
              null,
              'a'.repeat(64),
              JSON.stringify([{ action: 'customer:read', scope: platform }]),
              24,
              randomUUID(),
            ],
          )
        ).rows[0].id;
        invitations.push(created);
        assert.equal(
          await count('application_invitations', 'WHERE id=$1', [created]),
          1,
        );
      },
    );

    await check(
      'P7 the invitation confirm refuses a stored asset grant and accepts customer:read',
      async () => {
        // Preconditions: actor P7 is a full platform administrator; one pending invitation holds
        // devices:read, and one holds customer:read. The fixture sets both rows as the migrator.
        const actor = await platformAdmin('p7-actor');
        const pending = async (label, grants) => {
          const id = randomUUID();
          await sql(
            `INSERT INTO cc.application_invitations(id,created_by,issuer,label,expected_subject,intended_grants,status,candidate_subject,candidate_name,version,expires_at)
             VALUES($1,$2,$3,$4,$5,$6::jsonb,'pending',$5,$7,1,now()+interval '1 hour')`,
            [
              id,
              actor,
              issuer,
              label,
              `s1b11-${label}`,
              JSON.stringify(grants),
              `S1B11 ${label}`,
            ],
          );
          invitations.push(id);
          subjects.push(`s1b11-${label}`);
          return id;
        };
        const adopt = async (subject) => {
          const row = (
            await sql(
              'SELECT id FROM cc.application_principals WHERE subject=$1',
              [subject],
            )
          ).rows[0];
          if (row) principals.push(row.id);
        };
        const assetId = await pending('p7-asset', [
          { action: 'devices:read', scope: platform },
        ]);
        const before = (
          await sql(
            'SELECT status,version,principal_id FROM cc.application_invitations WHERE id=$1',
            [assetId],
          )
        ).rows[0];
        try {
          await rejects(
            sql('SELECT cc.confirm_invitation($1,$2,$3,$4,$5,$6)', [
              actor,
              1,
              assetId,
              1,
              `s1b11-p7-asset`,
              randomUUID(),
            ]),
            { code: '42501' },
          );
        } finally {
          // An unexpected success still names its principal, so cleanup owns it.
          await adopt('s1b11-p7-asset');
        }
        assert.equal(
          await count('application_principals', 'WHERE subject=$1', [
            's1b11-p7-asset',
          ]),
          0,
        );
        assert.equal(
          (
            await sql(
              `SELECT count(*)::int AS count FROM cc.application_grants g
                 JOIN cc.application_principals p ON p.id=g.principal_id
                WHERE p.subject=$1`,
              ['s1b11-p7-asset'],
            )
          ).rows[0].count,
          0,
        );
        assert.deepEqual(
          (
            await sql(
              'SELECT status,version,principal_id FROM cc.application_invitations WHERE id=$1',
              [assetId],
            )
          ).rows[0],
          before,
        );
        const controlId = await pending('p7-control', [
          { action: 'customer:read', scope: platform },
        ]);
        const principalId = (
          await sql(
            'SELECT cc.confirm_invitation($1,$2,$3,$4,$5,$6) AS principal',
            [actor, 1, controlId, 1, 's1b11-p7-control', randomUUID()],
          )
        ).rows[0].principal;
        principals.push(principalId);
        subjects.push('s1b11-p7-control');
        assert.deepEqual(await grantsOf(principalId), [
          { action: 'customer:read', scope: platform },
        ]);
        assert.equal(
          (
            await sql(
              'SELECT status FROM cc.application_invitations WHERE id=$1',
              [controlId],
            )
          ).rows[0].status,
          'accepted',
        );
      },
    );

    await check(
      'T1 the review of the full set keeps p95 under 1,000 ms',
      async () => {
        // Preconditions: actor T1 is a full platform administrator; target T1 holds no grant.
        const actor = await platformAdmin('t1-actor');
        const target = await principal('t1-target');
        const full = await fullPlatformSet();
        const call = () => review(actor, 1, target, 1, true, full);
        for (let warmUp = 0; warmUp < 3; warmUp++) await call();
        const samples = [];
        for (let sample = 0; sample < 40; sample++) {
          const start = process.hrtime.bigint();
          await call();
          samples.push(Number(process.hrtime.bigint() - start) / 1e6);
        }
        samples.sort((left, right) => left - right);
        const p50 = samples[Math.ceil(0.5 * samples.length) - 1];
        const p95 = samples[Math.ceil(0.95 * samples.length) - 1];
        const measurement = `T1 review of the full set: p50 ${p50.toFixed(1)} ms, p95 ${p95.toFixed(1)} ms`;
        assert.ok(p95 < 1000, `${measurement}: p95 is 1,000 ms or more`);
        results.push(`${measurement}: pass`);
        process.stderr.write(`check ${results.at(-1)}\n`);
      },
    );

    await check(
      'C1 a failed check still clears the rows that it wrote',
      async () => {
        const own = {
          principals: [],
          invitations: [],
          credentials: [],
          connections: [],
        };
        let rehearsed = null;
        const id = randomUUID();
        const subject = `s1b11-c1-${randomUUID()}`;
        principals.push(id);
        subjects.push(subject);
        try {
          await sql(
            'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
            [id, issuer, subject, 'S1B11 C1'],
          );
          own.principals.push(id);
          throw new Error('rehearsed assertion failure');
        } catch (error) {
          rehearsed = error;
        }
        assert.match(rehearsed?.message ?? '', /rehearsed assertion failure/);
        const errors = await cleanupOwned(own);
        assert.deepEqual(errors, []);
        assert.equal(
          (
            await sql(
              'SELECT count(*)::int AS count FROM cc.application_principals WHERE id=ANY($1::uuid[])',
              [own.principals],
            )
          ).rows[0].count,
          0,
        );
      },
    );
  } catch (error) {
    failure = error;
  }
  const cleanupErrors = await cleanupOwned({
    principals,
    invitations,
    credentials,
    connections,
  });
  const leftoverProblems = await leftovers();
  if (!cleanupErrors.length && !leftoverProblems.length) {
    results.push(
      'C2 the suite leaves no fixture principal, grant, invitation, receipt, event, connection, or credential: pass',
    );
    process.stderr.write(`check ${results.at(-1)}\n`);
  }
  const cleanupProblems = [
    ...cleanupErrors.map((line) => `CLEANUP FAILED ${line}`),
    ...leftoverProblems.map((line) => `LEFTOVER ${line}`),
  ];
  const assertionProblems = failures.map((name) => `FAILED ${name}`);
  const problems = [...assertionProblems, ...cleanupProblems];
  if (failure) {
    if (problems.length)
      throw new AggregateError(
        [failure, ...problems.map((line) => new Error(line))],
        `Direct grant qualification failed and cleanup reported: ${problems.join('; ')}`,
      );
    throw failure;
  }
  if (problems.length)
    throw new Error(
      `Direct grant qualification failed:\n${[...results, ...problems].join('\n')}`,
    );
  return results;
}
