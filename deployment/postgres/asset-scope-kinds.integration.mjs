import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import {
  ASSET_ACTIONS,
  actionScopeKinds,
  isAuthorized,
  platformPrincipalPageSchema,
  sessionResponseSchema,
} from '@campus/application-contracts';
import { loadMigrations, migrate } from './index.mjs';

const NON_ASSET_DISTRICT = [
  'customer:read',
  'customer:write',
  'connection:read',
  'connection:diagnose',
  'schools:read',
  'schools:manage',
  'security-events:read',
  'job-settings:read',
  'job-settings:manage',
];

const DISTRICT_GRANT_FUNCTIONS = [
  'access_grants_allowed',
  'actions_held',
  'begin_job_execution',
  'create_job',
  'google_connection_actor',
  'school_allowed',
].sort();

const quote = (identifier) => `"${identifier.replaceAll('"', '""')}"`;
const stripComments = (sql) =>
  sql.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--[^\n]*/g, '');

/**
 * OU access S3-B6: asset actions lose the district grant kind (design section 3.12 step 4).
 * The suite proves the catalog and trigger, the removed coverage branch, the review refusal, the
 * live function bodies, a stored grant in a development database, and the lockout table people.
 */
export async function qualifyAssetScopeKinds({
  runtime,
  migrator,
  issuer,
  password,
}) {
  const connection = (
    await migrator.query('SELECT * FROM cc.google_connection LIMIT 1')
  ).rows[0];
  assert.ok(
    connection,
    'The asset scope kinds suite needs a Google connection.',
  );
  const customer = connection.customer_id;
  const results = [];
  const failures = [];
  const principals = [];
  const roles = [];
  const collections = [];
  const assignmentIds = [];

  const admin = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows);
  const adminRow = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows[0]);
  const runtimeRow = (text, values = []) =>
    runtime.query(text, values).then((answer) => answer.rows[0]);
  const value = (text, values = []) =>
    runtimeRow(text, values).then((row) => row?.result);
  const check = async (name, body) => {
    try {
      await body();
      results.push(`${name}: pass`);
    } catch (error) {
      failures.push(name);
      results.push(
        `${name}: FAIL ${error.code ? `${error.code} ` : ''}${error.message}`,
      );
    }
    process.stderr.write(`check ${results.at(-1)}\n`);
  };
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
      if (expected.message && error.message !== expected.message)
        throw new Error(
          `message ${error.message} instead of ${expected.message}`,
        );
      return error;
    }
    throw new Error(`expected a rejection ${JSON.stringify(expected)}`);
  };

  const savedUnits =
    (
      await adminRow(
        "SELECT COALESCE(jsonb_agg(to_jsonb(u)),'[]'::jsonb) AS rows FROM cc.org_units u WHERE u.customer_id=$1",
        [customer],
      )
    )?.rows ?? [];
  const savedHierarchy =
    (
      await adminRow(
        'SELECT to_jsonb(h) AS row FROM cc.org_unit_hierarchy h WHERE h.customer_id=$1',
        [customer],
      )
    )?.row ?? null;

  const principal = async (label) => {
    const id = randomUUID();
    await admin(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
      [id, issuer, `s3b6-${label}-${randomUUID()}`, `S3B6 ${label}`],
    );
    principals.push(id);
    return id;
  };
  const platform = { kind: 'platform' };
  const district = { kind: 'district', customerId: customer };
  const grant = async (principalId, action, scope = platform) => {
    await admin(
      'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
      [principalId, action, JSON.stringify(scope)],
    );
  };
  const platformAdmin = async (label) => {
    const id = await principal(label);
    for (const { action } of await admin(
      'SELECT action FROM cc.application_actions ORDER BY action',
    ))
      await grant(id, action);
    return id;
  };
  const coverage = async (principalId, action, version = 1) =>
    value('SELECT cc.asset_coverage($1,$2,$3) AS result', [
      principalId,
      version,
      action,
    ]);
  const coversDomain = async (principalId, action, version = 1) =>
    value('SELECT cc.asset_covers_domain($1,$2,$3) AS result', [
      principalId,
      version,
      action,
    ]);
  const review = async (actor, target, grants, enabled = true) =>
    value('SELECT cc.review_platform_access($1,$2,$3,$4,$5,$6) AS result', [
      actor,
      1,
      target,
      1,
      enabled,
      JSON.stringify(grants.map(([action, scope]) => ({ action, scope }))),
    ]);
  const sessionCandidate = async (client, principalId) => {
    const row = (
      await client.query(
        `SELECT p.id,p.display_name,p.permissions,p.permission_version,p.scope_revision,p.preferences,
          COALESCE((SELECT jsonb_agg(jsonb_build_object('action',g.action,'scope',g.scope) ORDER BY g.action,g.scope)
            FROM cc.application_grants g WHERE g.principal_id=p.id),'[]'::jsonb) AS grants,
          COALESCE((SELECT jsonb_agg(jsonb_build_object('action',c.action,'coverage',c.coverage))
            FROM (SELECT a.action,cc.asset_coverage(p.id,p.permission_version,a.action) AS coverage
              FROM cc.asset_actions a) c WHERE c.coverage IS NOT NULL),'[]'::jsonb) AS asset_coverage
        FROM cc.application_principals p WHERE p.id=$1 AND p.enabled`,
        [principalId],
      )
    ).rows[0];
    return {
      identity: {
        id: row.id,
        displayName: row.display_name,
        permissions: row.permissions,
        permissionVersion: row.permission_version,
        grants: row.grants,
        assetCoverage: row.asset_coverage,
        scopeRevision: row.scope_revision,
        preferences: row.preferences,
      },
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      csrfToken: 'a'.repeat(64),
    };
  };
  const platformPage = async (client, actor, offset, limit) =>
    (
      await client.query(
        'SELECT cc.list_platform_principals($1,$2,$3,$4) AS result',
        [actor, 1, offset, limit],
      )
    ).rows[0].result;

  const scratchClients = [];
  const openScratch = async () => {
    const parameters = migrator.connectionParameters;
    const name = `cc-s3b6-${randomUUID()}`;
    const options = (user, database) => ({
      host: parameters.host,
      port: parameters.port,
      user,
      database,
      password,
      connectionTimeoutMillis: 5000,
    });
    const scratchAdminClient = new pg.Client(options('postgres', 'postgres'));
    await scratchAdminClient.connect();
    await scratchAdminClient.query(
      `CREATE DATABASE ${quote(name)} OWNER "cc-migrator" ENCODING 'UTF8' TEMPLATE template0`,
    );
    await scratchAdminClient.query(
      `GRANT CONNECT ON DATABASE ${quote(name)} TO "cc-app"`,
    );
    const scratchMigrator = new pg.Client(options('cc-migrator', name));
    await scratchMigrator.connect();
    const scratchRuntime = new pg.Client(options('cc-app', name));
    await scratchRuntime.connect();
    scratchClients.push(scratchAdminClient, scratchMigrator, scratchRuntime);
    return {
      admin: scratchAdminClient,
      migrator: scratchMigrator,
      runtime: scratchRuntime,
      name,
    };
  };
  const closeScratch = async (scratch) => {
    await scratch.runtime.end().catch(() => undefined);
    await scratch.migrator.end().catch(() => undefined);
    await scratch.admin
      .query(`DROP DATABASE IF EXISTS ${quote(scratch.name)} WITH (FORCE)`)
      .catch(() => undefined);
    await scratch.admin.end().catch(() => undefined);
    const index = scratchClients.indexOf(scratch.admin);
    if (index >= 0) scratchClients.splice(index, 1);
  };

  try {
    await check(
      'catalog: cc.application_actions equals actionScopeKinds for all 29 actions and cc.asset_actions holds the 15',
      async () => {
        const rows = await admin(
          'SELECT action,scope_kinds FROM cc.application_actions ORDER BY action',
        );
        assert.equal(rows.length, 29);
        const expected = Object.keys(actionScopeKinds).sort();
        assert.deepEqual(
          rows.map((row) => row.action),
          expected,
        );
        for (const row of rows)
          assert.deepEqual(
            row.scope_kinds,
            actionScopeKinds[row.action],
            `scope_kinds of ${row.action}`,
          );
        for (const action of ASSET_ACTIONS)
          assert.deepEqual(
            rows.find((row) => row.action === action).scope_kinds,
            ['platform'],
          );
        assert.deepEqual(
          (
            await admin('SELECT action FROM cc.asset_actions ORDER BY action')
          ).map((row) => row.action),
          [...ASSET_ACTIONS].sort(),
        );
        assert.equal(ASSET_ACTIONS.length, 15);
        assert.equal(NON_ASSET_DISTRICT.length, 9);
      },
    );

    await check(
      'trigger: refuses each asset action at district, accepts each at platform, and accepts the nine non-asset actions at district',
      async () => {
        const actor = await principal('trigger');
        for (const action of ASSET_ACTIONS) {
          await rejects(grant(actor, action, district), {
            code: 'P0001',
            message: 'The action does not support this resource scope.',
          });
          await grant(actor, action, platform);
          await admin(
            'DELETE FROM cc.application_grants WHERE principal_id=$1 AND action=$2',
            [actor, action],
          );
        }
        for (const action of NON_ASSET_DISTRICT) {
          await grant(actor, action, district);
        }
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::int AS count FROM cc.application_grants WHERE principal_id=$1',
              [actor],
            )
          ).count,
          9,
        );
      },
    );

    await check(
      'review refusals: a district asset grant answers 42501 delegation and one platform asset grant answers 22023 asset-grant-refused',
      async () => {
        const actor = await platformAdmin('review-actor');
        const target = await principal('review-target');
        for (const action of ASSET_ACTIONS)
          await rejects(review(actor, target, [[action, district]]), {
            code: '42501',
            detail: 'delegation',
          });
        await rejects(review(actor, target, [[ASSET_ACTIONS[0], platform]]), {
          code: '22023',
          detail: 'asset-grant-refused',
        });
      },
    );

    await check(
      'bodies: only cc.actions_held, cc.create_job, cc.begin_job_execution, cc.google_connection_actor, cc.school_allowed, and cc.access_grants_allowed compare a grant kind with district',
      async () => {
        const rows = await admin(
          `SELECT p.proname AS name,p.prosrc AS body
             FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
             WHERE n.nspname='cc'`,
        );
        const grantKindDistrict =
          /\b([a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)?)\s*->>\s*'kind'\s*=\s*'district'/gi;
        const districtFunctions = [
          ...new Set(
            rows
              .filter((row) => {
                const body = stripComments(row.body);
                return [...body.matchAll(grantKindDistrict)].some(
                  (match) => match[1].toLowerCase() !== 'p_scope',
                );
              })
              .map((row) => row.name),
          ),
        ].sort();
        assert.deepEqual(districtFunctions, DISTRICT_GRANT_FUNCTIONS);
      },
    );

    await check(
      'coverage: a stored district asset grant answers NULL and covers no domain in a rolled-back transaction with the grant trigger disabled',
      async () => {
        const legacy = randomUUID();
        const actor = randomUUID();
        const adminClient = migrator;
        await adminClient.query('BEGIN');
        try {
          await adminClient.query(
            'ALTER TABLE cc.application_grants DISABLE TRIGGER application_grant_scope',
          );
          await adminClient.query(
            'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
            [legacy, issuer, `s3b6-legacy-${legacy}`, 'S3B6 stored legacy'],
          );
          for (const action of ASSET_ACTIONS)
            await adminClient.query(
              'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
              [legacy, action, JSON.stringify(district)],
            );
          for (const action of ASSET_ACTIONS) {
            const answer = await adminClient.query(
              'SELECT cc.asset_coverage($1,$2,$3) AS result',
              [legacy, 1, action],
            );
            assert.equal(answer.rows[0].result, null, `coverage ${action}`);
            const domain = await adminClient.query(
              'SELECT cc.asset_covers_domain($1,$2,$3) AS result',
              [legacy, 1, action],
            );
            assert.equal(
              domain.rows[0].result,
              false,
              `covers domain ${action}`,
            );
          }

          // The session contract refuses the stored row.
          const session = sessionResponseSchema.safeParse(
            await sessionCandidate(adminClient, legacy),
          );
          assert.equal(session.success, false);
          assert.ok(
            session.error.issues.every(
              (issue) =>
                issue.path[0] === 'identity' && issue.path[1] === 'grants',
            ),
            JSON.stringify(session.error.issues),
          );

          // The Platform access list contract refuses the stored row.
          await adminClient.query(
            'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
            [actor, issuer, `s3b6-legacy-admin-${actor}`, 'S3B6 legacy admin'],
          );
          await adminClient.query(
            `INSERT INTO cc.application_grants(principal_id,action,scope)
             SELECT $1,action,'{"kind":"platform"}'::jsonb FROM cc.application_actions`,
            [actor],
          );
          const before = Number(
            (
              await adminClient.query(
                'SELECT count(*)::int AS count FROM cc.application_principals WHERE id<$1',
                [legacy],
              )
            ).rows[0].count,
          );
          const list = await platformPage(adminClient, actor, before, 1);
          assert.equal(list.items[0].id, legacy);
          const page = platformPrincipalPageSchema.safeParse(list);
          assert.equal(page.success, false);
          assert.ok(
            page.error.issues.some(
              (issue) =>
                issue.path[0] === 'items' && issue.path.includes('grants'),
            ),
            JSON.stringify(page.error.issues),
          );
        } finally {
          await adminClient.query('ROLLBACK').catch(() => undefined);
        }
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::int AS count FROM cc.application_principals WHERE id=$1',
              [legacy],
            )
          ).count,
          0,
        );
        assert.equal(
          (
            await adminRow(
              "SELECT tgenabled FROM pg_trigger WHERE tgname='application_grant_scope'",
            )
          ).tgenabled,
          'O',
        );
      },
    );

    await check(
      'stored grant: a development database upgraded from 085 keeps the stored district asset grant and the session, Platform access list, coverage, and Drive setup read refuse it',
      async () => {
        const scratch = await openScratch();
        try {
          const migrations = await loadMigrations();
          const split = migrations.findIndex(
            (migration) => migration.id === '086-asset-scope-kinds',
          );
          assert.ok(split > 0);
          await migrate(scratch.migrator, {
            runtimeRole: 'cc-app',
            migrations: migrations.slice(0, split),
          });
          const legacy = randomUUID();
          await scratch.migrator.query(
            'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
            [legacy, issuer, `s3b6-stored-${legacy}`, 'S3B6 stored grant'],
          );
          const storedActions = (
            await scratch.migrator.query(
              'SELECT action FROM cc.asset_actions ORDER BY action',
            )
          ).rows.map((row) => row.action);
          assert.equal(storedActions.length, 14);
          for (const action of storedActions)
            await scratch.migrator.query(
              'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
              [legacy, action, JSON.stringify(district)],
            );
          const actor = randomUUID();
          await scratch.migrator.query(
            'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
            [actor, issuer, `s3b6-stored-admin-${actor}`, 'S3B6 stored admin'],
          );
          await scratch.migrator.query(
            `INSERT INTO cc.application_grants(principal_id,action,scope)
             SELECT $1,action,'{"kind":"platform"}'::jsonb FROM cc.application_actions`,
            [actor],
          );
          await migrate(scratch.migrator, {
            runtimeRole: 'cc-app',
            migrations,
          });
          assert.equal(
            (
              await scratch.migrator.query(
                'SELECT count(*)::int AS count FROM cc.application_grants WHERE principal_id=ANY($1::uuid[])',
                [[legacy, actor]],
              )
            ).rows[0].count,
            42,
          );
          assert.equal(
            (
              await scratch.migrator.query(
                'SELECT count(*)::int AS count FROM cc.access_role_actions',
              )
            ).rows[0].count,
            0,
          );
          assert.equal(
            (
              await scratch.migrator.query(
                'SELECT count(*)::int AS count FROM cc.access_assignments',
              )
            ).rows[0].count,
            0,
          );
          assert.equal(
            (
              await scratch.migrator.query(
                'SELECT cc.full_platform_administrator($1) AS result',
                [actor],
              )
            ).rows[0].result,
            false,
          );
          assert.equal(
            (
              await scratch.runtime.query(
                'SELECT cc.asset_coverage($1,$2,$3) AS result',
                [actor, 1, 'users:reset-password'],
              )
            ).rows[0].result,
            null,
          );
          const stored = await scratch.migrator.query(
            'SELECT action,scope FROM cc.application_grants WHERE principal_id=$1 ORDER BY action',
            [legacy],
          );
          assert.equal(stored.rows.length, 14);
          for (const row of stored.rows) {
            assert.equal(row.scope.kind, 'district');
            assert.equal(row.scope.customerId, customer);
          }
          for (const action of ASSET_ACTIONS) {
            assert.equal(
              (
                await scratch.runtime.query(
                  'SELECT cc.asset_coverage($1,$2,$3) AS result',
                  [legacy, 1, action],
                )
              ).rows[0].result,
              null,
              `coverage ${action}`,
            );
            assert.equal(
              (
                await scratch.runtime.query(
                  'SELECT cc.asset_covers_domain($1,$2,$3) AS result',
                  [legacy, 1, action],
                )
              ).rows[0].result,
              false,
              `covers domain ${action}`,
            );
          }
          await rejects(
            scratch.runtime.query(
              'SELECT cc.read_google_drive_access($1,$2) AS result',
              [legacy, 1],
            ),
            {
              code: '42501',
              message: 'Device read authority is required.',
            },
          );
          const session = sessionResponseSchema.safeParse(
            await sessionCandidate(scratch.migrator, legacy),
          );
          assert.equal(session.success, false);
          assert.ok(
            session.error.issues.every(
              (issue) =>
                issue.path[0] === 'identity' && issue.path[1] === 'grants',
            ),
            JSON.stringify(session.error.issues),
          );
          const before = Number(
            (
              await scratch.migrator.query(
                'SELECT count(*)::int AS count FROM cc.application_principals WHERE id<$1',
                [legacy],
              )
            ).rows[0].count,
          );
          const list = await platformPage(scratch.runtime, actor, before, 1);
          assert.equal(list.items[0].id, legacy);
          const page = platformPrincipalPageSchema.safeParse(list);
          assert.equal(page.success, false);
          assert.ok(
            page.error.issues.some(
              (issue) =>
                issue.path[0] === 'items' && issue.path.includes('grants'),
            ),
            JSON.stringify(page.error.issues),
          );
        } finally {
          await closeScratch(scratch);
        }
      },
    );

    await check(
      'lockout: Platform Admin, Asset Super Admin, and root-collection holder keep the 15 asset coverages without a district asset grant',
      async () => {
        await admin('DELETE FROM cc.org_units WHERE customer_id=$1', [
          customer,
        ]);
        await admin('DELETE FROM cc.org_unit_hierarchy WHERE customer_id=$1', [
          customer,
        ]);
        await admin(
          `INSERT INTO cc.org_units(customer_id,org_unit_id,org_unit_path,parent_org_unit_id,name)
           VALUES($1,'s3b6-root','/',NULL,'example.org'),
                 ($1,'s3b6-child','/Schools','s3b6-root','Schools')`,
          [customer],
        );
        await admin(
          `INSERT INTO cc.org_unit_hierarchy(customer_id,revision,unit_count)
           VALUES($1,1,2)`,
          [customer],
        );

        const adminPrincipal = await platformAdmin('platform-admin');
        const adminGrants = (
          await admin(
            'SELECT action,scope FROM cc.application_grants WHERE principal_id=$1 ORDER BY action',
            [adminPrincipal],
          )
        ).map((row) => ({ action: row.action, scope: row.scope }));
        assert.equal(adminGrants.length, 29);
        assert.equal(
          (
            await adminRow(
              'SELECT cc.full_platform_administrator($1) AS result',
              [adminPrincipal],
            )
          ).result,
          true,
        );
        for (const action of ASSET_ACTIONS) {
          assert.equal(await coverage(adminPrincipal, action), 'all');
          assert.equal(await coversDomain(adminPrincipal, action), true);
          assert.equal(
            isAuthorized(adminGrants, action, { kind: 'platform' }),
            true,
          );
          assert.equal(isAuthorized(adminGrants, action, district), false);
        }
        for (const action of NON_ASSET_DISTRICT) {
          assert.equal(isAuthorized(adminGrants, action, district), true);
        }

        const superAdmin = await principal('asset-super-admin');
        const superRole = (
          await adminRow(
            "SELECT role_id FROM cc.access_roles WHERE builtin='asset-super-admin'",
          )
        ).role_id;
        const superAssignment = randomUUID();
        assignmentIds.push(superAssignment);
        await admin(
          'INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id) VALUES($1,$2,$3,NULL)',
          [superAssignment, superAdmin, superRole],
        );
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::int AS count FROM cc.application_grants WHERE principal_id=$1',
              [superAdmin],
            )
          ).count,
          0,
        );
        for (const action of ASSET_ACTIONS) {
          assert.equal(await coverage(superAdmin, action), 'all');
          assert.equal(await coversDomain(superAdmin, action), true);
        }

        const rootHolder = await principal('root-holder');
        const role = randomUUID();
        roles.push(role);
        await admin('INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)', [
          role,
          `S3B6 root role ${role.slice(0, 8)}`,
        ]);
        for (const action of ASSET_ACTIONS)
          await admin(
            'INSERT INTO cc.access_role_actions(role_id,action) VALUES($1,$2)',
            [role, action],
          );
        const collection = randomUUID();
        collections.push(collection);
        await admin(
          'INSERT INTO cc.org_unit_collections(collection_id,customer_id,name) VALUES($1,$2,$3)',
          [collection, customer, `S3B6 root ${collection.slice(0, 8)}`],
        );
        await admin(
          `INSERT INTO cc.org_unit_collection_entries(collection_id,org_unit_id,include_descendants,last_known_path)
           VALUES($1,'s3b6-root',true,'/')`,
          [collection],
        );
        const assignment = randomUUID();
        assignmentIds.push(assignment);
        await admin(
          'INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id) VALUES($1,$2,$3,$4)',
          [assignment, rootHolder, role, collection],
        );
        await adminRow('SELECT cc.recompute_access_scope($1::uuid[])', [
          [rootHolder],
        ]);
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::int AS count FROM cc.application_grants WHERE principal_id=$1',
              [rootHolder],
            )
          ).count,
          0,
        );
        for (const action of ASSET_ACTIONS) {
          assert.equal(await coverage(rootHolder, action), 'scoped');
          assert.equal(await coversDomain(rootHolder, action), true);
        }
      },
    );

    await check(
      'built-in roles: both built-in roles exist and hold no role action rows',
      async () => {
        assert.deepEqual(
          (
            await admin(
              'SELECT builtin FROM cc.access_roles WHERE builtin IS NOT NULL ORDER BY builtin',
            )
          ).map((row) => row.builtin),
          ['asset-super-admin', 'platform-admin'],
        );
        assert.equal(
          (
            await adminRow(
              `SELECT count(*)::int AS count FROM cc.access_role_actions ra
                 JOIN cc.access_roles r ON r.role_id=ra.role_id WHERE r.builtin IS NOT NULL`,
            )
          ).count,
          0,
        );
      },
    );
  } finally {
    for (const client of scratchClients)
      await client.end().catch(() => undefined);
    for (const assignment of assignmentIds)
      await admin('DELETE FROM cc.access_assignments WHERE assignment_id=$1', [
        assignment,
      ]).catch(() => undefined);
    for (const id of roles)
      await admin('DELETE FROM cc.access_roles WHERE role_id=$1', [id]).catch(
        () => undefined,
      );
    for (const id of collections)
      await admin(
        'DELETE FROM cc.org_unit_collections WHERE collection_id=$1',
        [id],
      ).catch(() => undefined);
    for (const id of principals) {
      await admin('DELETE FROM cc.access_scope_paths WHERE principal_id=$1', [
        id,
      ]).catch(() => undefined);
      await admin('DELETE FROM cc.application_grants WHERE principal_id=$1', [
        id,
      ]).catch(() => undefined);
      await admin(
        `DELETE FROM cc.application_principals p WHERE p.id=$1 AND NOT EXISTS (
           SELECT 1 FROM cc.security_events e WHERE e.actor_id=p.id OR e.target_id=p.id)`,
        [id],
      ).catch(() => undefined);
    }
    await admin('DELETE FROM cc.org_units WHERE customer_id=$1', [
      customer,
    ]).catch(() => undefined);
    await admin('DELETE FROM cc.org_unit_hierarchy WHERE customer_id=$1', [
      customer,
    ]).catch(() => undefined);
    if (savedUnits.length)
      await admin(
        'INSERT INTO cc.org_units SELECT * FROM jsonb_populate_recordset(NULL::cc.org_units,$1::jsonb)',
        [JSON.stringify(savedUnits)],
      ).catch(() => undefined);
    if (savedHierarchy)
      await admin(
        'INSERT INTO cc.org_unit_hierarchy SELECT * FROM jsonb_populate_record(NULL::cc.org_unit_hierarchy,$1::jsonb)',
        [JSON.stringify(savedHierarchy)],
      ).catch(() => undefined);
  }
  if (failures.length)
    throw new Error(`Asset scope kinds checks failed: ${failures.join(' | ')}`);
  return results;
}
