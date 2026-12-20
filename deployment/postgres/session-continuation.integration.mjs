import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { transformSync } from 'esbuild';
import pg from 'pg';
import 'reflect-metadata';
import { migrate } from './index.mjs';

// The suite drives the real session continuation, the real version reader, and the real user sync
// request over the restricted runtime role. The API sources use Nest decorators, so this suite
// loads them the way export-scope.integration.mjs does.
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
  const auth = await module('api/src/app/auth/auth.service.ts');
  const security = await module('api/src/app/security.ts');
  const database = await module('api/src/app/database/database.service.ts');
  return {
    AuthService: auth.AuthService,
    principalVersions: security.principalVersions,
    DatabaseService: database.DatabaseService,
  };
};

/**
 * The fixture tree. Every ID, name, and address is an example value, and each holds this suite's
 * own prefix, so a select-all read of the customer answers this suite's rows alone.
 */
const UNITS = [
  {
    orgUnitId: 's1b10-root',
    name: 'example.org',
    orgUnitPath: '/',
    parentOrgUnitId: null,
  },
  {
    orgUnitId: 's1b10-schools',
    name: 'S1B10 Schools',
    orgUnitPath: '/S1B10 Schools',
    parentOrgUnitId: 's1b10-root',
  },
  {
    orgUnitId: 's1b10-smith',
    name: 'Smith',
    orgUnitPath: '/S1B10 Schools/Smith',
    parentOrgUnitId: 's1b10-schools',
  },
  {
    orgUnitId: 's1b10-jones',
    name: 'Jones',
    orgUnitPath: '/S1B10 Schools/Jones',
    parentOrgUnitId: 's1b10-schools',
  },
];

/** The nearest-rank percentile of a sample list. */
const percentile = (samples, share) => {
  const sorted = [...samples].sort((left, right) => left - right);
  return sorted[Math.ceil(sorted.length * share) - 1];
};

/**
 * The session continuation, the replay reader, and the visible user sync answer of S1 design 3.9
 * (S1-B10, guards P1 to P3 and timing check T1). Every check states its preconditions first. The
 * suite builds its people through the S1 save functions of 039 Section 12, and it runs in its own
 * migrated database, so the version changes and the sync states cannot disturb the qualification
 * database. It deletes every row that it adds and restores every row that it changes before it
 * drops the database (R2).
 */
export async function qualifySessionContinuation({
  migrator: sharedMigrator,
  issuer,
  password,
}) {
  const results = [];
  const failures = [];
  const principals = [];
  const roles = [];
  const collections = [];
  const assignments = [];
  const correlations = [];
  const jobs = [];
  const quote = (name) => `"${String(name).replaceAll('"', '""')}"`;
  const options = (user, database) => ({
    host: sharedMigrator.connectionParameters.host,
    port: sharedMigrator.connectionParameters.port,
    user,
    database,
    password,
    connectionTimeoutMillis: 5000,
  });
  // The fixture database: owner cc-migrator, runtime role cc-app, the same migrations as the run.
  // A check failure still reaches closeFixture, so the database never outlives the suite.
  const fixtureName = `cc-s1b10-${randomUUID()}`;
  const databaseAdmin = new pg.Client(options('postgres', 'postgres'));
  await databaseAdmin.connect();
  await databaseAdmin.query(
    `CREATE DATABASE ${quote(fixtureName)} OWNER "cc-migrator" ENCODING 'UTF8' TEMPLATE template0`,
  );
  await databaseAdmin.query(
    `GRANT CONNECT ON DATABASE ${quote(fixtureName)} TO "cc-app"`,
  );
  const migrator = new pg.Client(options('cc-migrator', fixtureName));
  await migrator.connect();
  await migrate(migrator, { runtimeRole: 'cc-app' });
  const runtime = new pg.Client(options('cc-app', fixtureName));
  await runtime.connect();
  const fixtureClients = new Set([migrator, runtime]);
  const closeFixture = async () => {
    await Promise.allSettled(
      [...fixtureClients].map((client) => client.end().catch(() => undefined)),
    );
    fixtureClients.clear();
    await databaseAdmin
      .query(`DROP DATABASE IF EXISTS ${quote(fixtureName)} WITH (FORCE)`)
      .catch(() => undefined);
    await databaseAdmin.end().catch(() => undefined);
  };
  process.stderr.write(`fixture database ${fixtureName}\n`);
  const sql = (text, values = []) => migrator.query(text, values);
  // The fresh database holds no connection, so the suite creates one example connection and every
  // row below (S1 design 3.1).
  const confirmer = randomUUID();
  await sql(
    'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
    [confirmer, issuer, `s1b10-confirmer-${randomUUID()}`, 'S1B10 confirmer'],
  );
  principals.push(confirmer);
  const credential = randomUUID();
  const customer = 'C0s1b10fixture';
  await sql(
    'INSERT INTO cc.google_credentials(id,generation,customer_id,envelope,client_id,delegated_subject) VALUES($1,1,$2,NULL,$3,$4)',
    [credential, customer, '123456', 'admin@example.org'],
  );
  const connection = (
    await sql(
      `INSERT INTO cc.google_connection(customer_id,credential_id,generation,observation,observed_at,confirmed_by,encryption_key_id)
       VALUES($1,$2,1,$3::jsonb,clock_timestamp(),$4,$5) RETURNING *`,
      [
        customer,
        credential,
        JSON.stringify({
          customerId: customer,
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
  await sql('UPDATE cc.google_connection SET active=true');
  const generation = connection.generation;
  const answer = async (client, text, values) =>
    (await client.query(text, values)).rows[0]?.result;
  const check = async (name, body) => {
    try {
      const detail = await body();
      results.push(detail ? `${name}: pass (${detail})` : `${name}: pass`);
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
      [id, issuer, `s1b10-${label}-${randomUUID()}`, `S1B10 ${label}`, enabled],
    );
    principals.push(id);
    return id;
  };
  const grant = async (principalId, action, scope = { kind: 'platform' }) => {
    await sql(
      'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
      [principalId, action, JSON.stringify(scope)],
    );
  };
  const platformAdmin = async (label) => {
    const id = await principal(label);
    const actions = (
      await sql('SELECT action FROM cc.application_actions ORDER BY action')
    ).rows;
    for (const { action } of actions) await grant(id, action);
    return id;
  };
  const versionOf = async (principalId) =>
    (
      await sql(
        'SELECT permission_version,scope_revision,enabled FROM cc.application_principals WHERE id=$1',
        [principalId],
      )
    ).rows[0];
  const publish = (units, requester) =>
    answer(migrator, 'SELECT cc.publish_org_units($1,$2,$3,$4) AS result', [
      customer,
      generation,
      JSON.stringify(units),
      requester,
    ]);
  const saveCall = (name, values) =>
    answer(
      runtime,
      `SELECT cc.${name}(${values.map((_, index) => `$${index + 1}`).join(',')}) AS result`,
      values,
    );
  const correlation = () => {
    const id = randomUUID();
    correlations.push(id);
    return id;
  };
  const createRole = (actor, name, permissions) =>
    saveCall('create_access_role', [
      actor,
      1,
      name,
      permissions,
      correlation(),
    ]).then((saved) => {
      roles.push(saved.role.roleId);
      return saved.role.roleId;
    });
  const createCollection = (actor, name, entries) =>
    saveCall('create_org_unit_collection', [
      actor,
      1,
      name,
      JSON.stringify(entries),
      correlation(),
    ]).then((saved) => {
      collections.push(saved.collection.collectionId);
      return saved.collection.collectionId;
    });
  const createAssignment = (actor, principalId, roleId, collectionId) =>
    saveCall('create_access_assignment', [
      actor,
      1,
      principalId,
      roleId,
      collectionId,
      correlation(),
    ]).then((saved) => {
      assignments.push(saved.assignment.assignmentId);
      return saved.assignment.assignmentId;
    });
  const entry = (orgUnitId, includeDescendants = false) => ({
    orgUnitId,
    includeDescendants,
  });
  /** One person with one assignment per role and collection pair of the list. */
  const scopedPerson = async (label, pairs, { enabled = true } = {}) => {
    const id = await principal(label, { enabled });
    for (const [permissions, entries] of pairs) {
      const role = await createRole(
        admin,
        `S1B10 ${label} ${randomUUID()}`,
        permissions,
      );
      const collection = await createCollection(
        admin,
        `S1B10 ${label} ${randomUUID()}`,
        entries,
      );
      await createAssignment(admin, id, role, collection);
    }
    return id;
  };
  /** One full user sync job, as the Refresh Users route starts it. */
  const startUserSync = async (actor, version) => {
    const jobId = randomUUID();
    jobs.push(jobId);
    await answer(
      runtime,
      'SELECT cc.create_full_sync_job($1,$2,$3,$4,$5,$6,$7,$8) AS result',
      [
        actor,
        version,
        customer,
        jobId,
        'userFullSync',
        'job_execution',
        randomUUID(),
        null,
      ],
    );
    return jobId;
  };
  /** A failed full sync of the named person: one job with a failed execution. */
  const failedSync = async (actor, version) => {
    const jobId = await startUserSync(actor, version);
    const executionId = randomUUID();
    await sql(
      `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,status,
         folder_path,started_at,finished_at,failure,failure_count,run_subject)
       VALUES($1,$2,1,'start',$3,'failed',$4,clock_timestamp(),clock_timestamp(),'network-failure',1,(SELECT requested_by FROM cc.jobs WHERE job_id=$2))`,
      [executionId, jobId, `kestra-${executionId}`, `${jobId}/${executionId}`],
    );
    return jobId;
  };
  const readUserSync = (actor, version) =>
    answer(runtime, 'SELECT cc.read_user_sync($1,$2) AS result', [
      actor,
      version,
    ]);

  // The cache double of the session continuation. `replace` keeps the expected value of the key,
  // as the Redis script does, and every write is counted so a check can name it.
  const cacheState = new Map();
  const cacheWrites = { replace: 0, swap: 0, remove: 0, expire: 0, exists: 0 };
  const cache = {
    async get(key) {
      return cacheState.get(key) ?? null;
    },
    async replace(key, expected, value) {
      cacheWrites.replace += 1;
      if ((cacheState.get(key) ?? null) !== expected) return 0;
      cacheState.set(key, value);
      return 1;
    },
    async swap(key, expected, value) {
      cacheWrites.swap += 1;
      if ((cacheState.get(key) ?? null) !== expected) return false;
      cacheState.set(key, value);
      return true;
    },
    async remove(key) {
      cacheWrites.remove += 1;
      cacheState.delete(key);
      return 1;
    },
    async expire(key) {
      cacheWrites.expire += 1;
      return cacheState.has(key) ? 1 : 0;
    },
    async exists(key) {
      cacheWrites.exists += 1;
      return cacheState.has(key) ? 1 : 0;
    },
  };
  const sessionKey = (token) =>
    `cc:auth:session:${createHash('sha256').update(token).digest('hex')}`;
  const sessionToken = () =>
    `${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`;
  const sessionEntry = (principalId, permissionVersion) =>
    JSON.stringify({
      principalId,
      permissionVersion,
      expiresAt: Date.now() + 60 * 60 * 1000,
      csrfToken: 'a'.repeat(64),
      driveSubject: null,
    });

  let admin;
  let database;
  let versions;
  let auth;

  try {
    const loaded = await load();
    admin = await platformAdmin('admin');
    await publish(UNITS, admin);
    // The session continuation reads the principal over the pool, and the version reader sends one
    // statement through the same runtime role.
    database = new loaded.DatabaseService({ deployment: undefined });
    database.pool = {
      query: (text, values) => runtime.query(text, values),
    };
    versions = loaded.principalVersions(database);
    auth = new loaded.AuthService(
      { deployment: { phase: 3 }, auth: { sessionIdleSeconds: 1800 } },
      database,
      cache,
      {},
      {},
    );

    await check(
      'P1 a request of a person without job read holds no failure, and a job reader reads the stored one',
      async () => {
        // Preconditions: B holds devices:read and users:read over the whole domain through one
        // assignment on the root collection, and B's sync failed with network-failure. A holds the
        // same two actions and no job action. The reader adds jobs:read.
        const b = await scopedPerson('P1 b', [
          [['devices:read', 'users:read'], [entry('s1b10-root', true)]],
        ]);
        const a = await scopedPerson('P1 a', [
          [['devices:read', 'users:read'], [entry('s1b10-root', true)]],
        ]);
        const reader = await scopedPerson('P1 reader', [
          [
            ['devices:read', 'users:read', 'jobs:read'],
            [entry('s1b10-root', true)],
          ],
        ]);
        // The base job rule of `cc.job_visible` reads the platform grants: the holder takes one.
        await grant(reader, 'jobs:read');
        const bVersion = (await versionOf(b)).permission_version;
        const failedJob = await failedSync(b, bVersion);
        const failed = await readUserSync(b, bVersion);
        assert.equal(failed.failure, 'network-failure', JSON.stringify(failed));
        assert.equal(
          (
            await sql('SELECT requested_by FROM cc.jobs WHERE job_id=$1', [
              failedJob,
            ])
          ).rows[0].requested_by,
          b,
        );
        // The state read hides the failure of B from a person without Job Read, and it keeps the
        // failure for a Job Read holder.
        const aVersion = (await versionOf(a)).permission_version;
        const readerVersion = (await versionOf(reader)).permission_version;
        const hidden = await readUserSync(a, aVersion);
        assert.equal(hidden.status, 'failed');
        assert.equal(hidden.failure, null, JSON.stringify(hidden));
        const shown = await readUserSync(reader, readerVersion);
        assert.equal(shown.status, 'failed');
        assert.equal(shown.failure, 'network-failure', JSON.stringify(shown));
        // The start of A answers the visible projection: the running sync holds no failure.
        await startUserSync(a, aVersion);
        const started = await readUserSync(a, aVersion);
        assert.equal(started.status, 'running', JSON.stringify(started));
        assert.equal(started.failure, null, JSON.stringify(started));
        assert.equal(started.customerId, customer);
        assert.equal(started.generation, generation);
        // The failed execution of B stays until the new sync finishes, so the visible answer is
        // the newest execution and not a cleared failure.
        assert.equal(
          (
            await sql('SELECT failure FROM cc.job_executions WHERE job_id=$1', [
              failedJob,
            ])
          ).rows[0].failure,
          'network-failure',
        );
        return 'A and the reader read one failed state; A holds no failure; the start returns the visible state';
      },
    );

    await check(
      'P2 the version reader answers an enabled person, a disabled person, and an unknown ID',
      async () => {
        // Preconditions: one enabled person at version 7, one disabled person, and one ID that no
        // principal holds.
        const enabled = await principal('P2 enabled');
        const disabled = await principal('P2 disabled', { enabled: false });
        const missing = await principal('P2 missing');
        await sql(
          'UPDATE cc.application_principals SET permission_version=7 WHERE id=$1',
          [enabled],
        );
        await sql('DELETE FROM cc.application_principals WHERE id=$1', [
          missing,
        ]);
        assert.equal(await versions.current(enabled), 7);
        assert.equal(await versions.current(disabled), null);
        assert.equal(await versions.current(missing), null);
        // The reader answers the version of an enabled person after a change.
        await sql(
          'UPDATE cc.application_principals SET permission_version=9 WHERE id=$1',
          [enabled],
        );
        assert.equal(await versions.current(enabled), 9);
      },
    );

    await check(
      'P3 an assignment save continues the session on the new scope revision and coverage',
      async () => {
        // Preconditions: person P holds identity:read and no assignment at version 1, and the
        // session entry names version 1. The admin saves a devices:read assignment through the S1
        // save functions, so P moves to version 2 and to a new scope revision.
        const person = await principal('P3 person');
        const token = sessionToken();
        cacheState.set(sessionKey(token), sessionEntry(person, 1));
        const before = await versionOf(person);
        assert.equal(before.permission_version, 1);
        const role = await createRole(admin, 'S1B10 P3 devices', [
          'devices:read',
        ]);
        const collection = await createCollection(admin, 'S1B10 P3 root', [
          entry('s1b10-root', true),
        ]);
        await createAssignment(admin, person, role, collection);
        const after = await versionOf(person);
        assert.equal(after.permission_version, 2);
        assert.ok(after.scope_revision > before.scope_revision);
        const replaced = cacheWrites.replace;
        const answer = await auth.authenticate(
          `__Host-cc-session=${token}`,
          'identity:read',
          randomUUID(),
          { slide: false },
        );
        assert.equal(answer.identity.id, person);
        assert.equal(answer.identity.permissionVersion, 2);
        assert.equal(answer.identity.scopeRevision, after.scope_revision);
        assert.deepEqual(answer.identity.assetCoverage, [
          { action: 'devices:read', coverage: 'scoped' },
        ]);
        // The continuation writes one session entry with `replace`, sends no `swap`, and extends no
        // idle timeout on a ping.
        assert.equal(cacheWrites.replace - replaced, 1);
        assert.equal(cacheWrites.swap, 0);
        assert.equal(cacheWrites.expire, 0);
        assert.equal(
          JSON.parse(cacheState.get(sessionKey(token))).permissionVersion,
          2,
        );
        // A continuation writes no audit row.
        assert.equal(
          (
            await sql(
              'SELECT count(*)::integer AS rows FROM cc.security_events WHERE actor_id=$1',
              [person],
            )
          ).rows[0].rows,
          0,
        );
        // The next request uses the next save: a users:read assignment moves the access again.
        const secondRole = await createRole(admin, 'S1B10 P3 users', [
          'users:read',
        ]);
        const secondCollection = await createCollection(
          admin,
          'S1B10 P3 Smith',
          [entry('s1b10-smith', true)],
        );
        await createAssignment(admin, person, secondRole, secondCollection);
        const third = await versionOf(person);
        assert.equal(third.permission_version, 3);
        const next = await auth.authenticate(
          `__Host-cc-session=${token}`,
          'identity:read',
          randomUUID(),
          { slide: false },
        );
        assert.equal(next.identity.permissionVersion, 3);
        assert.equal(next.identity.scopeRevision, third.scope_revision);
        assert.deepEqual(next.identity.assetCoverage, [
          { action: 'devices:read', coverage: 'scoped' },
          { action: 'users:read', coverage: 'scoped' },
        ]);
        return `version 1 to 3, scope revision ${before.scope_revision} to ${third.scope_revision}`;
      },
    );

    await check(
      'T1 the continuation and the version read keep p95 under 1,000 ms',
      async () => {
        // Preconditions: one enabled person at some version, a session entry per sample, and the
        // runtime role. Three warm-ups precede forty samples of each read (S1 design section 5).
        const person = await principal('T1 person');
        const token = sessionToken();
        const key = sessionKey(token);
        let personVersion = (await versionOf(person)).permission_version;
        const continueOnce = async () => {
          cacheState.set(key, sessionEntry(person, personVersion));
          await sql(
            'UPDATE cc.application_principals SET permission_version=permission_version+1 WHERE id=$1',
            [person],
          );
          personVersion += 1;
          const answer = await auth.authenticate(
            `__Host-cc-session=${token}`,
            'identity:read',
            randomUUID(),
            { slide: false },
          );
          assert.equal(answer.identity.permissionVersion, personVersion);
        };
        const time = async (run) => {
          const started = performance.now();
          await run();
          return performance.now() - started;
        };
        for (let warm = 0; warm < 3; warm += 1) await continueOnce();
        const continuations = [];
        for (let sample = 0; sample < 40; sample += 1)
          continuations.push(await time(continueOnce));
        for (let warm = 0; warm < 3; warm += 1) await versions.current(person);
        const reads = [];
        for (let sample = 0; sample < 40; sample += 1)
          reads.push(await time(() => versions.current(person)));
        const continuationP50 = percentile(continuations, 0.5);
        const continuationP95 = percentile(continuations, 0.95);
        const readP50 = percentile(reads, 0.5);
        const readP95 = percentile(reads, 0.95);
        assert.ok(
          continuationP95 < 1000,
          `authenticate p95 ${continuationP95.toFixed(1)} ms is 1,000 ms or more`,
        );
        assert.ok(
          readP95 < 1000,
          `principalVersions p95 ${readP95.toFixed(1)} ms is 1,000 ms or more`,
        );
        const rounded = (value) => value.toFixed(1);
        return `authenticate p50 ${rounded(continuationP50)} ms, p95 ${rounded(continuationP95)} ms; principalVersions p50 ${rounded(readP50)} ms, p95 ${rounded(readP95)} ms; 40 samples each`;
      },
    );
  } finally {
    // Every row this suite adds, in an order that respects its references. The fixture database is
    // dropped below, so a failed delete cannot leak a row into the qualification database.
    try {
      if (jobs.length)
        await sql('DELETE FROM cc.jobs WHERE job_id=ANY($1::uuid[])', [
          jobs,
        ]).catch(() => undefined);
      await sql('DELETE FROM cc.user_sync_state WHERE customer_id=$1', [
        customer,
      ]).catch(() => undefined);
      if (assignments.length)
        await sql(
          'DELETE FROM cc.access_scope_paths WHERE assignment_id=ANY($1::uuid[])',
          [assignments],
        ).catch(() => undefined);
      if (assignments.length)
        await sql(
          'DELETE FROM cc.access_assignments WHERE assignment_id=ANY($1::uuid[])',
          [assignments],
        ).catch(() => undefined);
      if (collections.length)
        await sql(
          'DELETE FROM cc.org_unit_collection_entries WHERE collection_id=ANY($1::uuid[])',
          [collections],
        ).catch(() => undefined);
      if (collections.length)
        await sql(
          'DELETE FROM cc.org_unit_collections WHERE collection_id=ANY($1::uuid[])',
          [collections],
        ).catch(() => undefined);
      if (roles.length) {
        await sql(
          'DELETE FROM cc.access_role_actions WHERE role_id=ANY($1::uuid[])',
          [roles],
        ).catch(() => undefined);
        await sql('DELETE FROM cc.access_roles WHERE role_id=ANY($1::uuid[])', [
          roles,
        ]).catch(() => undefined);
      }
      if (principals.length) {
        await sql(
          'DELETE FROM cc.application_access_changes WHERE principal_id=ANY($1::uuid[])',
          [principals],
        ).catch(() => undefined);
        await sql(
          'DELETE FROM cc.access_definition_changes WHERE actor_id=ANY($1::uuid[])',
          [principals],
        ).catch(() => undefined);
        await sql(
          'DELETE FROM cc.application_grants WHERE principal_id=ANY($1::uuid[])',
          [principals],
        ).catch(() => undefined);
        await sql(
          'DELETE FROM cc.access_scope_paths WHERE principal_id=ANY($1::uuid[])',
          [principals],
        ).catch(() => undefined);
        // Audit card 3: security events stay, and so do the principals they name (eng-lead
        // ruling P4).
        await sql(
          `DELETE FROM cc.application_principals p
            WHERE p.id=ANY($1::uuid[]) AND NOT EXISTS (
              SELECT 1 FROM cc.security_events e
                WHERE e.actor_id=p.id OR e.target_id=p.id)`,
          [principals],
        ).catch(() => undefined);
      }
      await sql('DELETE FROM cc.org_units WHERE customer_id=$1', [
        customer,
      ]).catch(() => undefined);
      await sql('DELETE FROM cc.org_unit_hierarchy WHERE customer_id=$1', [
        customer,
      ]).catch(() => undefined);
      await sql('DELETE FROM cc.google_connection WHERE singleton').catch(
        () => undefined,
      );
      await sql('DELETE FROM cc.google_credentials WHERE id=$1', [
        credential,
      ]).catch(() => undefined);
    } finally {
      // The last statement, so the fixture database is dropped on the pass path and on the failure
      // path alike.
      await closeFixture();
    }
  }

  if (failures.length)
    throw new Error(`session continuation: ${failures.join(' | ')}`);
  return results;
}
