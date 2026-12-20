import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { transformSync } from 'esbuild';
import pg from 'pg';
import { deviceQuerySchema } from '@campus/application-contracts';
import 'reflect-metadata';

// The suite drives the real query builders and the real DatabaseService. The API sources use
// Nest decorators, so this suite loads them the way device-actions.integration.mjs does.
registerHooks({
  load(url, context, nextLoad) {
    if (
      url.startsWith('file:') &&
      url.endsWith('.ts') &&
      !url.includes('/node_modules/')
    ) {
      const file = fileURLToPath(url);
      const source = readFileSync(file, 'utf8');
      if (/(^|\n)\s*@[A-Z][A-Za-z]*\(/.test(source)) {
        const transformed = transformSync(source, {
          loader: 'ts',
          format: 'esm',
          target: 'node24',
          sourcefile: file,
          tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
        });
        return {
          format: 'module',
          source: transformed.code,
          shortCircuit: true,
        };
      }
    }
    return nextLoad(url, context);
  },
});

const load = async () => {
  const module = (path) =>
    import(pathToFileURL(resolve(process.cwd(), path)).href);
  const query = await module('api/src/app/devices/device-query.ts');
  const sql = await module('api/src/app/entity-kit/entity-sql.ts');
  const errorLog = await module('api/src/app/error-log.ts');
  const database = await module('api/src/app/database/database.service.ts');
  return {
    deviceDescriptor: query.deviceDescriptor,
    entityPageSql: sql.entityPageSql,
    runWithRequest: errorLog.runWithRequest,
    requestMarked: errorLog.requestMarked,
    DatabaseService: database.DatabaseService,
  };
};

/**
 * The read scope of the gated reads (S1 design 3.1 item 4, EC1) and the scoped clause of the
 * device page statement (S1 design 3.2, EC8). Every check states its preconditions first: the
 * principal, the grants, the rows, and the expected answer. The suite deletes every row that it
 * adds and restores every row that it changes.
 */
export async function qualifyEntityReadScope({
  runtime,
  migrator,
  connect,
  close,
  issuer,
  password,
}) {
  const connection = (
    await migrator.query('SELECT * FROM cc.google_connection')
  ).rows[0];
  const customer = connection.customer_id;
  const generation = connection.generation;
  const databaseName = runtime.connectionParameters.database;
  const results = [];
  const failures = [];
  const principals = [];
  const grants = [];
  const roles = [];
  const collections = [];
  const assignments = [];
  const devices = [];
  const quote = (name) => `"${String(name).replaceAll('"', '""')}"`;
  const sql = (text, values = []) => migrator.query(text, values);
  const rejects = async (promise, expected = {}) => {
    try {
      await promise;
    } catch (error) {
      if (expected.code && error.code !== expected.code)
        throw new Error(
          `error ${error.code} instead of ${expected.code}: ${error.message}`,
        );
      if (expected.message && error.message !== expected.message)
        throw new Error(
          `message ${error.message} instead of ${expected.message}`,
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

  const principal = async (label, { enabled = true } = {}) => {
    const id = randomUUID();
    await sql(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled) VALUES($1,$2,$3,$4,$5)',
      [id, issuer, `s1b6-${label}-${randomUUID()}`, `S1B6 ${label}`, enabled],
    );
    principals.push(id);
    return id;
  };
  const platform = { kind: 'platform' };
  const district = (customerId) => ({ kind: 'district', customerId });
  const grant = async (principalId, action, scope) => {
    await sql(
      'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
      [principalId, action, JSON.stringify(scope)],
    );
    grants.push(principalId);
  };
  const readScope = async (actor, version, type) =>
    (
      await runtime.query('SELECT * FROM cc.entity_read_scope($1,$2,$3)', [
        actor,
        version,
        type,
      ])
    ).rows[0];
  const versionOf = async (principalId) =>
    (
      await sql(
        'SELECT permission_version,scope_revision FROM cc.application_principals WHERE id=$1',
        [principalId],
      )
    ).rows[0];
  const roleOf = async (name, actions) => {
    const id = randomUUID();
    await sql('INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)', [
      id,
      name,
    ]);
    roles.push(id);
    for (const action of actions)
      await sql(
        'INSERT INTO cc.access_role_actions(role_id,action) VALUES($1,$2)',
        [id, action],
      );
    return id;
  };
  const collectionOf = async (name) => {
    const id = randomUUID();
    await sql(
      'INSERT INTO cc.org_unit_collections(collection_id,customer_id,name) VALUES($1,$2,$3)',
      [id, customer, name],
    );
    collections.push(id);
    return id;
  };
  const assignmentOf = async (principalId, roleId, collectionId) => {
    const id = randomUUID();
    await sql(
      'INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id) VALUES($1,$2,$3,$4)',
      [id, principalId, roleId, collectionId],
    );
    assignments.push(id);
    return id;
  };
  const scopePath = async (principalId, action, path, assignmentId) =>
    sql(
      'INSERT INTO cc.access_scope_paths(principal_id,action,org_unit_path,assignment_id) VALUES($1,$2,$3,$4)',
      [principalId, action, path, assignmentId],
    );
  const scoped = (principalId, actions = ['devices:read']) => ({
    coverage: 'scoped',
    principalId,
    actions,
    revision: 1,
    coversDomain: false,
  });

  const syncState = (
    await sql('SELECT 1 FROM cc.device_sync_state WHERE customer_id=$1', [
      customer,
    ])
  ).rowCount;
  await sql(
    'INSERT INTO cc.device_sync_state(customer_id) VALUES($1) ON CONFLICT DO NOTHING',
    [customer],
  );
  const device = async (id, path) => {
    await sql(
      `INSERT INTO cc.devices(customer_id,device_id,serial_number,org_unit_path,last_entity_sync,removed_at)
        VALUES($1,$2,$3,$4,clock_timestamp(),NULL)`,
      [customer, id, `SN-${id}`, path],
    );
    devices.push(id);
  };

  try {
    const loaded = await load();

    await check(
      'D1 the platform grant answers the connection, all, and the stored revision',
      async () => {
        const actor = await principal('platform-reader');
        await grant(actor, 'devices:read', platform);
        await grant(actor, 'users:read', platform);
        await sql(
          'UPDATE cc.application_principals SET scope_revision=5 WHERE id=$1',
          [actor],
        );
        for (const type of ['device', 'user']) {
          assert.deepEqual(await readScope(actor, 1, type), {
            customer_id: customer,
            generation,
            coverage: 'all',
            scope_revision: 5,
            covers_domain: true,
          });
        }
      },
    );

    await check(
      'D1 the district grant of the connection answers the same row',
      async () => {
        const actor = await principal('district-reader');
        await grant(actor, 'devices:read', district(customer));
        await grant(actor, 'users:read', district(customer));
        const stored = await versionOf(actor);
        for (const type of ['device', 'user']) {
          assert.deepEqual(
            await readScope(actor, stored.permission_version, type),
            {
              customer_id: customer,
              generation,
              coverage: 'all',
              scope_revision: stored.scope_revision,
              covers_domain: true,
            },
          );
        }
      },
    );

    await check(
      'D2 the gate runs first for no grant, a stale version, and a disabled person',
      async () => {
        const noGrant = await principal('no-grant');
        await rejects(readScope(noGrant, 1, 'device'), {
          code: '42501',
          message: 'Device read authority is required.',
        });
        await rejects(readScope(noGrant, 1, 'user'), {
          code: '42501',
          message: 'User read authority is required.',
        });
        const granted = await principal('granted');
        await grant(granted, 'devices:read', platform);
        await rejects(readScope(granted, 2, 'device'), {
          code: '42501',
          message: 'Device read authority is required.',
        });
        const disabled = await principal('disabled', { enabled: false });
        await grant(disabled, 'devices:read', platform);
        await rejects(readScope(disabled, 1, 'device'), {
          code: '42501',
          message: 'Device read authority is required.',
        });
        await rejects(readScope(noGrant, 1, 'group'), { code: '22023' });
      },
    );

    await check(
      'D3 the runtime role executes the function and PUBLIC does not',
      async () => {
        const actor = await principal('privilege-reader');
        await grant(actor, 'devices:read', platform);
        assert.equal((await readScope(actor, 1, 'device')).coverage, 'all');
        const held = (
          await sql(
            "SELECT has_function_privilege('cc-app','cc.entity_read_scope(uuid,integer,text)','EXECUTE') AS held, p.proacl IS NOT NULL AND NOT EXISTS(SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') AS revoked FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='cc' AND p.proname='entity_read_scope'",
          )
        ).rows[0];
        assert.equal(held.held, true);
        assert.equal(held.revoked, true);
        await sql(
          `GRANT CONNECT ON DATABASE ${quote(databaseName)} TO ${quote('cc-kestra')}`,
        );
        const observer = await connect('cc-kestra', databaseName);
        try {
          await rejects(
            observer.query('SELECT * FROM cc.entity_read_scope($1,$2,$3)', [
              actor,
              1,
              'device',
            ]),
            { code: '42501' },
          );
        } finally {
          await close(observer);
          await sql(
            `REVOKE ALL ON DATABASE ${quote(databaseName)} FROM ${quote('cc-kestra')}`,
          );
        }
      },
    );

    const reader = await principal('scoped-reader');
    const other = await principal('other-reader');
    const role = await roleOf('S1B6 scoped reader', [
      'devices:read',
      'users:read',
    ]);
    const otherRole = await roleOf('S1B6 other reader', ['devices:read']);
    const collection = await collectionOf('S1B6 collection');
    const otherCollection = await collectionOf('S1B6 other collection');
    const assignment = await assignmentOf(reader, role, collection);
    const otherAssignment = await assignmentOf(
      other,
      otherRole,
      otherCollection,
    );
    await scopePath(reader, 'devices:read', '/S1B6/Exact', assignment);
    await scopePath(reader, 'users:read', '/S1B6/Users', assignment);
    await scopePath(other, 'devices:read', '/S1B6/Other', otherAssignment);
    await device('s1b6-exact', '/S1B6/Exact');
    await device('s1b6-child', '/S1B6/Exact/Child');
    await device('s1b6-other', '/S1B6/Other');
    await device('s1b6-users', '/S1B6/Users');
    const scopedPage = loaded.entityPageSql(
      loaded.deviceDescriptor,
      scoped(reader),
      customer,
      deviceQuerySchema.parse({}),
    );
    const scopedIds = async () =>
      (
        await runtime.query(scopedPage.rows.text, scopedPage.rows.values)
      ).rows.map((row) => row.device_id);

    await check(
      'D4 the scoped page answers the row on its exact scope path',
      async () => {
        const fixture = new Set([
          's1b6-exact',
          's1b6-child',
          's1b6-other',
          's1b6-users',
        ]);
        assert.deepEqual(
          (await scopedIds()).filter((id) => fixture.has(id)),
          ['s1b6-exact'],
          'The page answers only the exact path.',
        );
      },
    );

    await check(
      'D5 the scoped page leaves out a child path, another principal, and another action',
      async () => {
        const ids = await scopedIds();
        assert.ok(!ids.includes('s1b6-child'), 'A child path stays out.');
        assert.ok(
          !ids.includes('s1b6-other'),
          'A path of another principal stays out.',
        );
        assert.ok(
          !ids.includes('s1b6-users'),
          'A path of another action stays out.',
        );
      },
    );

    await check(
      'D6 a queued statement marks its own request and not the holder',
      async () => {
        const parameters = runtime.connectionParameters;
        const pool = new pg.Pool({
          host: parameters.host,
          port: parameters.port,
          user: parameters.user,
          database: parameters.database,
          password,
          max: 1,
        });
        const service = new loaded.DatabaseService({ deployment: undefined });
        service.pool = pool;
        let started;
        const holderStarted = new Promise((resolve) => {
          started = resolve;
        });
        let release;
        const held = new Promise((resolve) => {
          release = resolve;
        });
        let queued;
        const queryQueued = new Promise((resolve) => {
          queued = resolve;
        });
        let finished;
        const queuedFinished = new Promise((resolve) => {
          finished = resolve;
        });
        try {
          const requestA = loaded.runWithRequest({}, async () => {
            const client = await service.connection.connect();
            started();
            await held;
            client.release();
            await queuedFinished;
            assert.equal(
              loaded.requestMarked(),
              false,
              'The holder ran no statement and stays unmarked after the queued request completes.',
            );
          });
          await holderStarted;
          const requestB = loaded.runWithRequest({}, async () => {
            const pending = service.connection.query('SELECT 1 AS one');
            queued();
            const answered = await pending;
            assert.equal(answered.rows[0].one, 1);
            assert.equal(
              loaded.requestMarked(),
              true,
              'The queued request is marked.',
            );
            finished();
          });
          await queryQueued;
          release();
          await Promise.all([requestA, requestB]);
        } finally {
          await pool.end();
        }
      },
    );
  } finally {
    for (const id of devices)
      await migrator
        .query('DELETE FROM cc.devices WHERE customer_id=$1 AND device_id=$2', [
          customer,
          id,
        ])
        .catch(() => undefined);
    if (!syncState)
      await migrator
        .query('DELETE FROM cc.device_sync_state WHERE customer_id=$1', [
          customer,
        ])
        .catch(() => undefined);
    if (assignments.length)
      await migrator
        .query(
          'DELETE FROM cc.access_scope_paths WHERE assignment_id=ANY($1::uuid[])',
          [assignments],
        )
        .catch(() => undefined);
    if (assignments.length)
      await migrator
        .query(
          'DELETE FROM cc.access_assignments WHERE assignment_id=ANY($1::uuid[])',
          [assignments],
        )
        .catch(() => undefined);
    if (collections.length)
      await migrator
        .query(
          'DELETE FROM cc.org_unit_collection_entries WHERE collection_id=ANY($1::uuid[])',
          [collections],
        )
        .catch(() => undefined);
    if (collections.length)
      await migrator
        .query(
          'DELETE FROM cc.org_unit_collections WHERE collection_id=ANY($1::uuid[])',
          [collections],
        )
        .catch(() => undefined);
    if (roles.length)
      await migrator
        .query(
          'DELETE FROM cc.access_role_actions WHERE role_id=ANY($1::uuid[])',
          [roles],
        )
        .catch(() => undefined);
    if (roles.length)
      await migrator
        .query('DELETE FROM cc.access_roles WHERE role_id=ANY($1::uuid[])', [
          roles,
        ])
        .catch(() => undefined);
    if (principals.length) {
      await migrator
        .query(
          'DELETE FROM cc.application_grants WHERE principal_id=ANY($1::uuid[])',
          [principals],
        )
        .catch(() => undefined);
      await migrator
        .query(
          'DELETE FROM cc.application_principals WHERE id=ANY($1::uuid[])',
          [principals],
        )
        .catch(() => undefined);
    }
  }

  if (failures.length)
    throw new Error(`entity read scope: ${failures.join(' | ')}`);
  return results;
}
