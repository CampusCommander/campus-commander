/**
 * The live stream scope of S1 design 3.2, 3.4 items 1 to 4, 3.6, 7, and section 5.
 *
 * The suite opens one migrated database and drives the production `EventsController` over the
 * runtime role and a test Redis. The sessions carry the `assetCoverage` that `cc.asset_coverage`
 * answers for each person, and the fixture comes from the S1 save functions of `039` Section 12.
 * The checks are P1 to P6 of the stream card: the in-scope IDs, the removed IDs, the OU move, the
 * empty batch, the scoped count, and the scope change. P7 is the coverage-less reader. P8 and P9
 * prove the shared-state restore after a successful run and after an injected failure.
 *
 * Every check states its preconditions first. The suite saves the shared state before its first
 * publish or upsert and restores every changed row and publish side effect, including the
 * microseconds of each timestamp. It removes every row that it adds.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { mock } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { transformSync } from 'esbuild';
import 'reflect-metadata';
import { createClient } from 'redis';
import {
  entityEventsChannel,
  jobEventsChannel,
} from '@campus/application-contracts';
import { redisImage } from '../redis/runtime.mjs';
import { clearAccessRows } from './access-cleanup.mjs';
import { clearJobs } from './job-cleanup.mjs';

// The production Nest classes read decorator metadata, so this suite loads the API sources the way
// read-scope-switch.integration.mjs does.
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
  const [streams, devices, users, controller, authorize, jobs] =
    await Promise.all([
      module('api/src/app/devices/device-events.ts'),
      module('api/src/app/devices/devices.service.ts'),
      module('api/src/app/users/users.service.ts'),
      module('api/src/app/events/events.controller.ts'),
      module('api/src/app/auth/authorize-action.ts'),
      module('api/src/app/jobs/jobs.ts'),
    ]);
  return {
    EventFanout: streams.EventFanout,
    redisSubscriber: streams.redisSubscriber,
    DevicesService: devices.DevicesService,
    UsersService: users.UsersService,
    EventsController: controller.EventsController,
    authorizeCoverage: authorize.authorizeCoverage,
    Jobs: jobs.Jobs,
  };
};

/** The fixture tree of this suite. Every path, ID, and name is an example value. */
const UNITS = [
  {
    orgUnitId: 's1b9-root',
    name: 'example.org',
    orgUnitPath: '/',
    parentOrgUnitId: null,
  },
  {
    orgUnitId: 's1b9-district',
    name: 'District Office',
    orgUnitPath: '/District Office',
    parentOrgUnitId: 's1b9-root',
  },
  {
    orgUnitId: 's1b9-schools',
    name: 'Schools',
    orgUnitPath: '/Schools',
    parentOrgUnitId: 's1b9-root',
  },
  {
    orgUnitId: 's1b9-smith',
    name: 'Smith',
    orgUnitPath: '/Schools/Smith',
    parentOrgUnitId: 's1b9-schools',
  },
  {
    orgUnitId: 's1b9-students',
    name: 'Students',
    orgUnitPath: '/Schools/Smith/Students',
    parentOrgUnitId: 's1b9-smith',
  },
  {
    orgUnitId: 's1b9-jones',
    name: 'Jones',
    orgUnitPath: '/Schools/Jones',
    parentOrgUnitId: 's1b9-schools',
  },
];

const SMITH = '/Schools/Smith';
const STUDENTS = '/Schools/Smith/Students';
const JONES = '/Schools/Jones';

export async function qualifyStreamScope({ runtime, migrator, issuer }) {
  const {
    EventFanout,
    redisSubscriber,
    DevicesService,
    UsersService,
    EventsController,
    authorizeCoverage,
    Jobs,
  } = await load();
  let connection = (await migrator.query('SELECT * FROM cc.google_connection'))
    .rows[0];
  const results = [];
  const failures = [];
  // The rows of the current fixture run or seed. Each run collects them, removes them, and
  // restores the shared state before the next run starts.
  const buckets = {
    principals: [],
    roles: [],
    collections: [],
    assignments: [],
    correlations: [],
  };
  const resetBuckets = () => {
    buckets.principals = [];
    buckets.roles = [];
    buckets.collections = [];
    buckets.assignments = [];
    buckets.correlations = [];
  };
  const takeBuckets = () => ({
    principals: [...buckets.principals],
    roles: [...buckets.roles],
    collections: [...buckets.collections],
    assignments: [...buckets.assignments],
    correlations: [...buckets.correlations],
  });
  // The principal of an example connection that the suite creates. It lives until the
  // connection cleanup, not until the end of one fixture run.
  const connectionPrincipals = [];
  const sql = (text, values = []) => migrator.query(text, values);
  // The suite alone runs after the migrations and no other suite. It takes the connection of the
  // run, and creates one example connection when the run holds none.
  let createdConnection = null;
  if (!connection) {
    const customerId = 'C0s1b9fixture';
    const credential = randomUUID();
    const confirmer = randomUUID();
    await sql(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
      [confirmer, issuer, `s1b9-fixture-${randomUUID()}`, 'S1B9 fixture'],
    );
    connectionPrincipals.push(confirmer);
    await sql(
      'INSERT INTO cc.google_credentials(id,generation,customer_id,envelope,client_id,delegated_subject) VALUES($1,1,$2,NULL,$3,$4)',
      [credential, customerId, '123456', 'admin@example.org'],
    );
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
    createdConnection = { credential, confirmer, customer: customerId };
  }
  const customer = connection.customer_id;
  const generation = connection.generation;
  const answer = async (client, text, values) =>
    (await client.query(text, values)).rows[0]?.result;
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
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

  const savedConnection = (
    await sql('SELECT * FROM cc.google_connection WHERE singleton')
  ).rows[0];
  // A prior suite may disconnect the shared connection. The save functions read the current
  // generation of an active connection, so the fixture connects it and the cleanup restores
  // the saved state.
  if (savedConnection && savedConnection.active !== true)
    await sql('UPDATE cc.google_connection SET active=true WHERE singleton');

  /** One principal of the fixture, with the actions that the case names. */
  const principal = async (label) => {
    const id = randomUUID();
    await sql(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
      [id, issuer, `s1b9-${label}-${randomUUID()}`, `S1B9 ${label}`],
    );
    buckets.principals.push(id);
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
  const correlation = () => {
    const id = randomUUID();
    buckets.correlations.push(id);
    return id;
  };
  const saveCall = (name, values) =>
    answer(
      runtime,
      `SELECT cc.${name}(${values.map((_, index) => `$${index + 1}`).join(',')}) AS result`,
      values,
    );
  const versionOf = async (principalId) =>
    (
      await sql(
        'SELECT permission_version FROM cc.application_principals WHERE id=$1',
        [principalId],
      )
    ).rows[0].permission_version;

  /**
   * One session of the fixture. Its grants and its coverage entries come from the same queries
   * that `AuthService.authenticate` runs, so the coverage is the answer of `cc.asset_coverage`.
   */
  const sessionOf = async (principalId) => {
    const row = (
      await sql(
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
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      csrfToken: 'a'.repeat(64),
    };
  };

  /** One device row of the fixture. Every ID, serial, and path is an example value. */
  const device = async (id, path, { removedAt = null } = {}) => {
    await sql(
      `INSERT INTO cc.devices(customer_id,device_id,serial_number,model,org_unit_path,last_entity_sync,removed_at)
       VALUES($1,$2,$3,'Chromebook',$4,clock_timestamp(),$5)`,
      [customer, id, `SN-${id}`, path, removedAt],
    );
  };
  /** One user row of the fixture. Every address is an example value. */
  const user = async (id, path, { removedAt = null } = {}) => {
    await sql(
      `INSERT INTO cc.users(customer_id,user_id,primary_email,org_unit_path,full_name,suspended,
        archived,two_step_enrolled,is_admin,is_delegated_admin,last_entity_sync,removed_at)
       VALUES($1,$2,$3,$4,$5,false,false,true,false,false,clock_timestamp(),$6)`,
      [customer, id, `${id}@example.org`, path, `S1B9 ${id}`, removedAt],
    );
  };

  // --- The live stream harness: the production controller, a real fanout on a test Redis, and
  // --- the Devices and Users reads through the runtime role.
  const docker = (...args) =>
    execFileSync('docker', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  const redisContainer = `cc-b9-redis-${randomBytes(6).toString('hex')}`;
  const liveSessions = new Map();
  const auditRows = [];
  let publisher;
  let fanout;
  /** The session store stand-in. The ping reads its session afresh, as the real store does. */
  const auth = {
    async authenticate(cookie) {
      const found = liveSessions.get(cookie);
      if (!found) throw new Error('session-expired');
      return found;
    },
    async authorizeCoverage(session, action, correlationId) {
      return authorizeCoverage(
        {
          phase: 3,
          audit: async (event, id, actorId, detail) => {
            auditRows.push({ event, correlationId: id, actorId, detail });
          },
        },
        session,
        action,
        correlationId,
      );
    },
  };
  const store = () => ({
    connection: { query: (text, values) => runtime.query(text, values) },
    // One gated read opens one transaction through `transaction(run)` (design 3.2).
    transaction: (run) =>
      run({ query: (text, values) => runtime.query(text, values) }),
  });
  const devices = new DevicesService(store(), {}, {});
  const users = new UsersService(store(), {}, {}, auth, {});
  // The job feed reads jobs through the production Jobs class over the runtime role.
  const jobs = new Jobs(store());
  const configuration = { deployment: { phase: 3 } };
  /** One SSE response stand-in. The production controller writes its frames here. */
  const sinkOf = () => {
    const emitter = new EventEmitter();
    const sink = {
      chunks: [],
      ended: false,
      headersSent: false,
      writableLength: 0,
      writeHead() {
        sink.headersSent = true;
      },
      write(chunk) {
        sink.chunks.push(chunk);
        return true;
      },
      end() {
        sink.ended = true;
      },
      once(name, listener) {
        emitter.once(name, listener);
      },
      disconnect() {
        emitter.emit('close');
      },
    };
    return sink;
  };
  const frames = (sink) =>
    sink.chunks
      .filter(
        (chunk) =>
          chunk.startsWith('event: entity-') ||
          chunk.startsWith('event: full-sync') ||
          chunk.startsWith('event: job-finished') ||
          chunk.startsWith('event: job-changed'),
      )
      .map((chunk) => {
        const [head, data] = chunk.split('\n');
        return {
          name: head.slice('event: '.length),
          data: JSON.parse(data.slice('data: '.length)),
        };
      });
  const until = async (done, ms = 5_000) => {
    const deadline = Date.now() + ms;
    while (!done() && Date.now() < deadline) await sleep(10);
  };
  /** One open stream of the production controller. */
  const openStream = async (session) => {
    const cookie = `cc-b9-${randomUUID()}`;
    liveSessions.set(cookie, session);
    const sink = sinkOf();
    const controller = new EventsController(
      jobs,
      devices,
      users,
      auth,
      { fanout },
      configuration,
    );
    await controller.events(
      { session, headers: { cookie }, correlationId: randomUUID() },
      sink,
    );
    assert.equal(sink.headersSent, true, 'The stream opens.');
    return { sink, cookie };
  };
  const publish = async (event) => {
    await publisher.publish(
      entityEventsChannel(customer),
      JSON.stringify(event),
    );
  };
  const publishJobChanged = (jobId, displayId, requestedBy) =>
    publisher.publish(
      jobEventsChannel(customer),
      JSON.stringify({
        type: 'job-changed',
        jobId,
        displayId,
        revision: 1,
        requestedBy,
      }),
    );
  const batchEvent = (entityType, ids, removedIds) => ({
    type: 'entity-batch',
    jobId: randomUUID(),
    entityType,
    batch: 0,
    batchCount: 1,
    ids,
    removedIds,
  });
  const fullSyncEvent = (entityType, sync) => ({
    type: 'full-sync',
    entityType,
    sync,
  });
  const deviceSync = (deviceCount) => ({
    customerId: customer,
    generation,
    status: 'ready',
    observedAt: new Date(Date.now() - 60_000).toISOString(),
    deviceCount,
    failure: null,
    telemetryFailure: null,
    startedAt: new Date(Date.now() - 120_000).toISOString(),
    checkedAt: new Date(Date.now() - 60_000).toISOString(),
    stale: false,
  });
  const userSync = (userCount) => ({
    customerId: customer,
    generation,
    status: 'ready',
    observedAt: new Date(Date.now() - 60_000).toISOString(),
    userCount,
    failure: null,
    startedAt: new Date(Date.now() - 120_000).toISOString(),
    checkedAt: new Date(Date.now() - 60_000).toISOString(),
    stale: false,
  });
  /** Start the test Redis, the fanout on it, and the publisher. */
  const startStreams = async () => {
    docker(
      'run',
      '-d',
      '--rm',
      '--label',
      `cc.card=${process.env.HERMES_KANBAN_TASK ?? 'cc-card-unset'}`,
      '--name',
      redisContainer,
      '-p',
      '127.0.0.1::6379',
      redisImage,
      'redis-server',
      '--save',
      '',
      '--appendonly',
      'no',
      '--protected-mode',
      'no',
    );
    for (let attempt = 0; attempt < 100; attempt += 1) {
      try {
        if (docker('exec', redisContainer, 'redis-cli', 'ping') === 'PONG')
          break;
      } catch {
        /* Retry bounded startup. */
      }
      await sleep(100);
    }
    const port = Number(
      docker('port', redisContainer, '6379/tcp').split(':').at(-1),
    );
    const url = `redis://127.0.0.1:${port}`;
    publisher = createClient({
      url,
      disableOfflineQueue: true,
      socket: { reconnectStrategy: false },
    });
    publisher.on('error', () => {
      /* A failed command reports its own error. */
    });
    await publisher.connect();
    await publisher.ping();
    fanout = new EventFanout(async (lost) => {
      const client = createClient({
        url,
        disableOfflineQueue: true,
        socket: { reconnectStrategy: false },
      });
      client.on('error', () => {
        /* The loss listener reports the stream close. */
      });
      return redisSubscriber(client, lost);
    });
  };
  const stopStreams = async () => {
    await fanout?.close().catch(() => undefined);
    try {
      publisher?.destroy();
    } catch {
      /* The client did not connect. */
    }
    try {
      docker('rm', '-f', redisContainer);
    } catch {
      /* The container was not created. */
    }
  };

  // --- The shared-state snapshot. The fixture publishes its tree over the customer
  // --- hierarchy and upserts both sync states, so the suite saves every row that the
  // --- publish or the upsert can change and restores it. The rows cover a publish side
  // --- effect on a pre-existing collection entry and on the recomputed scope of a
  // --- pre-existing assignment. `to_jsonb` keeps the microseconds of every timestamp.
  const scopePrincipalsSql = `SELECT DISTINCT a.principal_id
    FROM cc.access_assignments a JOIN cc.access_roles r ON r.role_id=a.role_id
    WHERE r.builtin IS NULL`;
  const snapshotShared = async () => {
    const rows = async (text, values = []) => (await sql(text, values)).rows;
    return {
      orgUnits: (
        await rows(
          `SELECT to_jsonb(u) AS row FROM cc.org_units u WHERE u.customer_id=$1
           ORDER BY u.org_unit_id`,
          [customer],
        )
      ).map((entry) => entry.row),
      hierarchy: (
        await rows(
          'SELECT to_jsonb(h) AS row FROM cc.org_unit_hierarchy h WHERE h.customer_id=$1',
          [customer],
        )
      ).map((entry) => entry.row),
      collectionEntries: (
        await rows(
          `SELECT to_jsonb(e) AS row FROM cc.org_unit_collection_entries e
           JOIN cc.org_unit_collections c ON c.collection_id=e.collection_id
           WHERE c.customer_id=$1 ORDER BY e.collection_id,e.org_unit_id`,
          [customer],
        )
      ).map((entry) => entry.row),
      deviceSync: (
        await rows(
          'SELECT to_jsonb(s) AS row FROM cc.device_sync_state s WHERE s.customer_id=$1',
          [customer],
        )
      ).map((entry) => entry.row),
      userSync: (
        await rows(
          'SELECT to_jsonb(s) AS row FROM cc.user_sync_state s WHERE s.customer_id=$1',
          [customer],
        )
      ).map((entry) => entry.row),
      scopeRevisions: await rows(
        `SELECT p.id,p.scope_revision FROM cc.application_principals p
         WHERE p.id IN (${scopePrincipalsSql}) ORDER BY p.id`,
      ),
      scopePaths: (
        await rows(
          `SELECT to_jsonb(s) AS row FROM cc.access_scope_paths s
           WHERE s.principal_id IN (${scopePrincipalsSql})
           ORDER BY s.principal_id,s.action,s.org_unit_path,s.assignment_id`,
        )
      ).map((entry) => entry.row),
    };
  };
  /** Restore one snapshot. Each step reports its error instead of hiding it. */
  const restoreShared = async (snapshot) => {
    const errors = [];
    const step = async (label, run) => {
      try {
        await run();
      } catch (error) {
        errors.push(`${label}: ${error.message}`);
      }
    };
    await step('the org units', async () => {
      await sql('DELETE FROM cc.org_units WHERE customer_id=$1', [customer]);
      if (snapshot.orgUnits.length)
        await sql(
          'INSERT INTO cc.org_units SELECT * FROM jsonb_populate_recordset(NULL::cc.org_units,$1::jsonb)',
          [JSON.stringify(snapshot.orgUnits)],
        );
    });
    await step('the hierarchy', async () => {
      await sql('DELETE FROM cc.org_unit_hierarchy WHERE customer_id=$1', [
        customer,
      ]);
      if (snapshot.hierarchy.length)
        await sql(
          'INSERT INTO cc.org_unit_hierarchy SELECT * FROM jsonb_populate_recordset(NULL::cc.org_unit_hierarchy,$1::jsonb)',
          [JSON.stringify(snapshot.hierarchy)],
        );
    });
    await step('the collection entries', async () => {
      await sql(
        `DELETE FROM cc.org_unit_collection_entries e USING cc.org_unit_collections c
         WHERE e.collection_id=c.collection_id AND c.customer_id=$1`,
        [customer],
      );
      if (snapshot.collectionEntries.length)
        await sql(
          'INSERT INTO cc.org_unit_collection_entries SELECT * FROM jsonb_populate_recordset(NULL::cc.org_unit_collection_entries,$1::jsonb)',
          [JSON.stringify(snapshot.collectionEntries)],
        );
    });
    await step('the device sync state', async () => {
      await sql('DELETE FROM cc.device_sync_state WHERE customer_id=$1', [
        customer,
      ]);
      if (snapshot.deviceSync.length)
        await sql(
          'INSERT INTO cc.device_sync_state SELECT * FROM jsonb_populate_record(NULL::cc.device_sync_state,$1::jsonb)',
          [JSON.stringify(snapshot.deviceSync[0])],
        );
    });
    await step('the user sync state', async () => {
      await sql('DELETE FROM cc.user_sync_state WHERE customer_id=$1', [
        customer,
      ]);
      if (snapshot.userSync.length)
        await sql(
          'INSERT INTO cc.user_sync_state SELECT * FROM jsonb_populate_record(NULL::cc.user_sync_state,$1::jsonb)',
          [JSON.stringify(snapshot.userSync[0])],
        );
    });
    await step('the scope paths', async () => {
      const ids = snapshot.scopeRevisions.map((entry) => entry.id);
      if (!ids.length) return;
      await sql(
        'DELETE FROM cc.access_scope_paths WHERE principal_id=ANY($1::uuid[])',
        [ids],
      );
      if (snapshot.scopePaths.length)
        await sql(
          'INSERT INTO cc.access_scope_paths SELECT * FROM jsonb_populate_recordset(NULL::cc.access_scope_paths,$1::jsonb)',
          [JSON.stringify(snapshot.scopePaths)],
        );
      await sql(
        `UPDATE cc.application_principals p SET scope_revision=s.scope_revision
         FROM jsonb_to_recordset($1::jsonb) AS s(id uuid,scope_revision integer)
         WHERE p.id=s.id`,
        [JSON.stringify(snapshot.scopeRevisions)],
      );
    });
    if (errors.length)
      throw new Error(`The shared-state restore failed: ${errors.join(' | ')}`);
  };

  /** Remove the rows that one fixture run or seed added, in the order of their references. */
  const removeRows = async (state) => {
    await clearAccessRows(sql, state, { ignoreErrors: true });
    if (state.principals.length) {
      await sql(
        'DELETE FROM cc.application_access_changes WHERE principal_id=ANY($1::uuid[])',
        [state.principals],
      ).catch(() => undefined);
      await sql(
        'DELETE FROM cc.access_definition_changes WHERE actor_id=ANY($1::uuid[])',
        [state.principals],
      ).catch(() => undefined);
      await sql(
        'DELETE FROM cc.application_grants WHERE principal_id=ANY($1::uuid[])',
        [state.principals],
      ).catch(() => undefined);
      // Audit card 3: security events stay, and so do the principals they name (eng-lead
      // ruling P4).
      await sql(
        `DELETE FROM cc.application_principals p
          WHERE p.id=ANY($1::uuid[]) AND NOT EXISTS (
            SELECT 1 FROM cc.security_events e
              WHERE e.actor_id=p.id OR e.target_id=p.id)`,
        [state.principals],
      ).catch(() => undefined);
    }
  };

  // The state before the seed. The final cleanup returns the customer to it.
  const untouched = await snapshotShared();

  // The known pre-existing state that the first publish replaces. The two units, the
  // hierarchy row, and both sync states carry microsecond timestamps. The collection
  // entry names a unit of the published tree, so the publish retargets its stored path.
  // The assignment gives one person a derived scope that the publish recomputes.
  resetBuckets();
  let seedError = null;
  let reference = null;
  try {
    const seedAdmin = await platformAdmin('seed-admin');
    await sql(
      `INSERT INTO cc.org_units(customer_id,org_unit_id,org_unit_path,parent_org_unit_id,name,observed_at)
       VALUES
         ($1,'s1b9-pit-root','/Pit',NULL,'Pit',TIMESTAMPTZ '2026-01-02 03:04:05.123456+00'),
         ($1,'s1b9-pit-child','/Pit/Child','s1b9-pit-root','Pit Child',TIMESTAMPTZ '2026-01-02 03:04:06.234567+00')`,
      [customer],
    );
    await sql(
      `INSERT INTO cc.org_unit_hierarchy(customer_id,revision,refreshed_at,unit_count,failure,failed_at)
       VALUES($1,7,TIMESTAMPTZ '2026-01-02 03:04:07.345678+00',2,NULL,NULL)
       ON CONFLICT (customer_id) DO UPDATE SET revision=EXCLUDED.revision,
         refreshed_at=EXCLUDED.refreshed_at,unit_count=EXCLUDED.unit_count,
         failure=NULL,failed_at=NULL`,
      [customer],
    );
    await sql(
      `INSERT INTO cc.device_sync_state(customer_id,generation,observed_at,device_count)
       VALUES($1,$2,TIMESTAMPTZ '2026-01-02 03:04:08.456789+00',11)
       ON CONFLICT (customer_id) DO UPDATE SET generation=EXCLUDED.generation,
         observed_at=EXCLUDED.observed_at,device_count=EXCLUDED.device_count`,
      [customer, generation],
    );
    await sql(
      `INSERT INTO cc.user_sync_state(customer_id,generation,observed_at,user_count)
       VALUES($1,$2,TIMESTAMPTZ '2026-01-02 03:04:11.789123+00',12)
       ON CONFLICT (customer_id) DO UPDATE SET generation=EXCLUDED.generation,
         observed_at=EXCLUDED.observed_at,user_count=EXCLUDED.user_count`,
      [customer, generation],
    );
    const seedRole = (
      await saveCall('create_access_role', [
        seedAdmin,
        await versionOf(seedAdmin),
        'S1B9 Seeded Technician',
        ['devices:read'],
        correlation(),
      ])
    ).role.roleId;
    buckets.roles.push(seedRole);
    const seedCollection = (
      await saveCall('create_org_unit_collection', [
        seedAdmin,
        await versionOf(seedAdmin),
        'S1B9 Seeded Smith',
        JSON.stringify([
          { orgUnitId: 's1b9-pit-child', includeDescendants: true },
        ]),
        correlation(),
      ])
    ).collection.collectionId;
    buckets.collections.push(seedCollection);
    const seedSupport = await principal('seed-support');
    const seedAssignment = (
      await saveCall('create_access_assignment', [
        seedAdmin,
        await versionOf(seedAdmin),
        seedSupport,
        seedRole,
        seedCollection,
        correlation(),
      ])
    ).assignment.assignmentId;
    buckets.assignments.push(seedAssignment);
    // The publish retargets this entry, so the restore must bring back the stored path.
    await sql(
      `UPDATE cc.org_unit_collection_entries SET org_unit_id='s1b9-smith',
         last_known_path='/Before/Smith'
       WHERE collection_id=$1 AND org_unit_id='s1b9-pit-child'`,
      [seedCollection],
    );
    reference = await snapshotShared();
  } catch (error) {
    seedError = error;
  }
  const seedState = takeBuckets();

  // One fixture run: the publish, the definitions, the rows, the sync upserts, and the
  // P1 to P7 checks. The cleanup restores the shared state even when the run fails.
  const runFixture = async ({ injectFailure = false } = {}) => {
    resetBuckets();
    let bodyError = null;
    try {
      const admin = await platformAdmin('admin');
      await answer(
        migrator,
        'SELECT cc.publish_org_units($1,$2,$3,$4) AS result',
        [customer, generation, JSON.stringify(UNITS), admin],
      );

      const support = await principal('support');
      const role = (
        await saveCall('create_access_role', [
          admin,
          await versionOf(admin),
          'S1B9 Technician',
          ['devices:read', 'users:read'],
          correlation(),
        ])
      ).role.roleId;
      buckets.roles.push(role);
      const collection = (
        await saveCall('create_org_unit_collection', [
          admin,
          await versionOf(admin),
          'S1B9 Smith',
          JSON.stringify([
            { orgUnitId: 's1b9-smith', includeDescendants: true },
          ]),
          correlation(),
        ])
      ).collection.collectionId;
      buckets.collections.push(collection);
      const assignment = (
        await saveCall('create_access_assignment', [
          admin,
          await versionOf(admin),
          support,
          role,
          collection,
          correlation(),
        ])
      ).assignment.assignmentId;
      buckets.assignments.push(assignment);

      const district = await principal('district');
      await grant(district, 'devices:read', {
        kind: 'district',
        customerId: customer,
      });
      await grant(district, 'users:read', {
        kind: 'district',
        customerId: customer,
      });
      // The platform actions of the save functions, and no asset read.
      const reader = await principal('reader');
      await grant(reader, 'jobs:read', {
        kind: 'district',
        customerId: customer,
      });

      await device('s1b9-dev-inside', SMITH);
      await device('s1b9-dev-descendant', STUDENTS);
      await device('s1b9-dev-outside', JONES);
      await device('s1b9-dev-removed-inside', SMITH, {
        removedAt: new Date().toISOString(),
      });
      await device('s1b9-dev-removed-outside', JONES, {
        removedAt: new Date().toISOString(),
      });
      await device('s1b9-dev-move-out', SMITH);
      await device('s1b9-dev-move-in', JONES);
      await user('s1b9-user-inside', SMITH);
      await user('s1b9-user-descendant', STUDENTS);
      await user('s1b9-user-outside', JONES);
      await user('s1b9-user-removed-inside', SMITH, {
        removedAt: new Date().toISOString(),
      });
      await user('s1b9-user-removed-outside', JONES, {
        removedAt: new Date().toISOString(),
      });
      await user('s1b9-user-move-out', SMITH);
      await user('s1b9-user-move-in', JONES);

      // The grid FROM joins the sync state, and a full sync frame of a caller that does not
      // see every job reads the stored state. The fixture sets one ready state with the
      // channel count of P5; the snapshot and the cleanup own its restoration.
      await sql(
        `INSERT INTO cc.device_sync_state(customer_id,generation,observed_at,device_count)
         VALUES($1,$2,clock_timestamp(),42)
         ON CONFLICT (customer_id) DO UPDATE SET generation=EXCLUDED.generation,
           observed_at=EXCLUDED.observed_at,device_count=EXCLUDED.device_count`,
        [customer, generation],
      );
      await sql(
        `INSERT INTO cc.user_sync_state(customer_id,generation,observed_at,user_count)
         VALUES($1,$2,clock_timestamp(),42)
         ON CONFLICT (customer_id) DO UPDATE SET generation=EXCLUDED.generation,
           observed_at=EXCLUDED.observed_at,user_count=EXCLUDED.user_count`,
        [customer, generation],
      );

      // The injected failure lands after the publish, the definitions, the rows, and both
      // sync upserts, so every changed row and publish side effect must come back.
      if (injectFailure) throw new Error('S1B9 injected fixture failure.');

      await startStreams();
      const supportSession = await sessionOf(support);
      const districtSession = await sessionOf(district);
      // The scoped person holds the two scoped entries, and the administrator holds `all`.
      assert.equal(
        supportSession.identity.assetCoverage.find(
          (entry) => entry.action === 'devices:read',
        )?.coverage,
        'scoped',
      );
      assert.equal(
        districtSession.identity.assetCoverage.find(
          (entry) => entry.action === 'devices:read',
        )?.coverage,
        'all',
      );
      // A reader without a device action opens the job feed alone, so no entity frame
      // reaches it.
      const readerSession = await sessionOf(reader);

      // The live in-scope count of one entity, read through the scope path rows of the principal.
      const liveCount = async (type) => {
        const action = type === 'device' ? 'devices:read' : 'users:read';
        const table = type === 'device' ? 'cc.devices' : 'cc.users';
        const column = type === 'device' ? 'device_id' : 'user_id';
        const row = (
          await sql(
            `SELECT count(*) AS total FROM ${table} t WHERE t.customer_id=$1 AND t.removed_at IS NULL
              AND EXISTS(SELECT 1 FROM cc.access_scope_paths s WHERE s.principal_id=$2 AND s.action=$3
                AND (t.org_unit_path=s.org_unit_path OR t.org_unit_path LIKE s.org_unit_path||'/%'))`,
            [customer, support, action],
          )
        ).rows[0];
        assert.ok(Number(row.total) > 0, `The fixture holds a live ${type}.`);
        void column;
        return Number(row.total);
      };

      await check(
        'P1 a scoped stream receives the in-scope IDs of both entities and the administrator receives every ID',
        async () => {
          const scoped = await openStream(supportSession);
          const every = await openStream(districtSession);
          try {
            await publish(
              batchEvent(
                'device',
                ['s1b9-dev-inside', 's1b9-dev-outside', 's1b9-dev-descendant'],
                [],
              ),
            );
            await publish(
              batchEvent(
                'user',
                [
                  's1b9-user-inside',
                  's1b9-user-outside',
                  's1b9-user-descendant',
                ],
                [],
              ),
            );
            await until(() => frames(scoped.sink).length >= 2);
            await until(() => frames(every.sink).length >= 2);
            const scopedFrames = frames(scoped.sink);
            assert.deepEqual(scopedFrames[0].data, {
              type: 'entity-batch',
              entityType: 'device',
              ids: ['s1b9-dev-inside', 's1b9-dev-descendant'],
              removedIds: [],
            });
            assert.deepEqual(scopedFrames[1].data, {
              type: 'entity-batch',
              entityType: 'user',
              ids: ['s1b9-user-inside', 's1b9-user-descendant'],
              removedIds: [],
            });
            const everyFrames = frames(every.sink);
            assert.deepEqual(everyFrames[0].data.ids, [
              's1b9-dev-inside',
              's1b9-dev-outside',
              's1b9-dev-descendant',
            ]);
            assert.deepEqual(everyFrames[1].data.ids, [
              's1b9-user-inside',
              's1b9-user-outside',
              's1b9-user-descendant',
            ]);
          } finally {
            scoped.sink.disconnect();
            every.sink.disconnect();
          }
        },
      );

      await check(
        'P2 a removed row inside the unit reaches the scoped stream, and a removed row outside the unit does not',
        async () => {
          const scoped = await openStream(supportSession);
          const every = await openStream(districtSession);
          try {
            await publish(
              batchEvent(
                'device',
                [],
                ['s1b9-dev-removed-inside', 's1b9-dev-removed-outside'],
              ),
            );
            await publish(
              batchEvent(
                'user',
                [],
                ['s1b9-user-removed-inside', 's1b9-user-removed-outside'],
              ),
            );
            await until(() => frames(scoped.sink).length >= 2);
            await until(() => frames(every.sink).length >= 2);
            const scopedFrames = frames(scoped.sink);
            assert.deepEqual(scopedFrames[0].data, {
              type: 'entity-batch',
              entityType: 'device',
              ids: [],
              removedIds: ['s1b9-dev-removed-inside'],
            });
            assert.deepEqual(scopedFrames[1].data, {
              type: 'entity-batch',
              entityType: 'user',
              ids: [],
              removedIds: ['s1b9-user-removed-inside'],
            });
            const everyFrames = frames(every.sink);
            assert.deepEqual(everyFrames[0].data.removedIds, [
              's1b9-dev-removed-inside',
              's1b9-dev-removed-outside',
            ]);
            assert.deepEqual(everyFrames[1].data.removedIds, [
              's1b9-user-removed-inside',
              's1b9-user-removed-outside',
            ]);
          } finally {
            scoped.sink.disconnect();
            every.sink.disconnect();
          }
        },
      );

      await check(
        'P3 a row that moves out of the unit sends no ID, and a row that moves in sends its ID',
        async () => {
          const scoped = await openStream(supportSession);
          const every = await openStream(districtSession);
          try {
            // Both rows move through an update of the stored path.
            await sql(
              'UPDATE cc.devices SET org_unit_path=$2 WHERE customer_id=$1 AND device_id=$3',
              [customer, JONES, 's1b9-dev-move-out'],
            );
            await sql(
              'UPDATE cc.devices SET org_unit_path=$2 WHERE customer_id=$1 AND device_id=$3',
              [customer, SMITH, 's1b9-dev-move-in'],
            );
            await publish(
              batchEvent(
                'device',
                ['s1b9-dev-move-out', 's1b9-dev-move-in'],
                [],
              ),
            );
            await until(() => frames(scoped.sink).length >= 1);
            await until(() => frames(every.sink).length >= 1);
            // The scoped stream holds the row that moved in, in input order.
            assert.deepEqual(frames(scoped.sink)[0].data.ids, [
              's1b9-dev-move-in',
            ]);
            // The administrator stream holds both rows, so the batch itself reached the channel.
            assert.deepEqual(frames(every.sink)[0].data.ids, [
              's1b9-dev-move-out',
              's1b9-dev-move-in',
            ]);
          } finally {
            scoped.sink.disconnect();
            every.sink.disconnect();
          }
        },
      );

      await check(
        'P4 a batch of outside IDs sends no frame to the scoped stream, and a later inside batch is the next frame',
        async () => {
          const scoped = await openStream(supportSession);
          const every = await openStream(districtSession);
          try {
            await publish(batchEvent('device', ['s1b9-dev-outside'], []));
            // The administrator frame proves that the channel delivered the batch.
            await until(() => frames(every.sink).length >= 1);
            await sleep(200);
            assert.deepEqual(
              frames(scoped.sink),
              [],
              'The scoped stream sends no frame.',
            );
            await publish(batchEvent('device', ['s1b9-dev-inside'], []));
            await until(() => frames(scoped.sink).length >= 1);
            assert.deepEqual(frames(scoped.sink)[0].data.ids, [
              's1b9-dev-inside',
            ]);
          } finally {
            scoped.sink.disconnect();
            every.sink.disconnect();
          }
        },
      );

      await check(
        'P5 a full sync event reaches the scoped stream with the live in-scope count of each entity',
        async () => {
          const scoped = await openStream(supportSession);
          const every = await openStream(districtSession);
          try {
            // The channel names 42 devices and 42 users. The scoped read answers the live rows.
            await publish(fullSyncEvent('device', deviceSync(42)));
            await publish(fullSyncEvent('user', userSync(42)));
            await until(() => frames(scoped.sink).length >= 2);
            await until(() => frames(every.sink).length >= 2);
            const scopedFrames = frames(scoped.sink);
            assert.equal(scopedFrames[0].name, 'full-sync');
            assert.equal(
              scopedFrames[0].data.sync.deviceCount,
              await liveCount('device'),
            );
            assert.equal(
              scopedFrames[1].data.sync.userCount,
              await liveCount('user'),
            );
            // The rest of the sync state passes through unchanged.
            assert.equal(scopedFrames[0].data.sync.status, 'ready');
            assert.equal(scopedFrames[0].data.sync.generation, generation);
            // The administrator stream receives the channel count.
            const everyFrames = frames(every.sink);
            assert.equal(everyFrames[0].data.sync.deviceCount, 42);
            assert.equal(everyFrames[1].data.sync.userCount, 42);
          } finally {
            scoped.sink.disconnect();
            every.sink.disconnect();
          }
        },
      );

      await check(
        'P6 a collection save replaces the unit, and the next batch follows the new scope paths without a reconnect',
        async () => {
          const scoped = await openStream(supportSession);
          const every = await openStream(districtSession);
          try {
            const saved = await saveCall('save_org_unit_collection', [
              admin,
              await versionOf(admin),
              collection,
              1,
              'S1B9 Smith',
              JSON.stringify([
                { orgUnitId: 's1b9-jones', includeDescendants: true },
              ]),
              correlation(),
            ]);
            assert.equal(saved.collection.revision, 2);
            await publish(
              batchEvent('device', ['s1b9-dev-inside', 's1b9-dev-outside'], []),
            );
            await publish(
              batchEvent('user', ['s1b9-user-inside', 's1b9-user-outside'], []),
            );
            await until(() => frames(scoped.sink).length >= 2);
            await until(() => frames(every.sink).length >= 2);
            // The one open stream follows the new scope paths.
            const scopedFrames = frames(scoped.sink);
            assert.deepEqual(scopedFrames[0].data.ids, ['s1b9-dev-outside']);
            assert.deepEqual(scopedFrames[1].data.ids, ['s1b9-user-outside']);
            assert.equal(scoped.sink.ended, false, 'The stream stays open.');
            const everyFrames = frames(every.sink);
            assert.deepEqual(everyFrames[0].data.ids, [
              's1b9-dev-inside',
              's1b9-dev-outside',
            ]);
            assert.deepEqual(everyFrames[1].data.ids, [
              's1b9-user-inside',
              's1b9-user-outside',
            ]);
          } finally {
            scoped.sink.disconnect();
            every.sink.disconnect();
          }
        },
      );

      // The reader without a device action opens the job feed alone, and no entity frame reaches it.
      await check(
        'P7 a coverage-less reader receives no entity frame and no audit row at open',
        async () => {
          const stream = await openStream(readerSession);
          try {
            const before = auditRows.length;
            await publish(batchEvent('device', ['s1b9-dev-inside'], []));
            await sleep(300);
            assert.deepEqual(frames(stream.sink), []);
            assert.equal(
              stream.sink.ended,
              false,
              'The job-only stream stays open.',
            );
            assert.equal(
              auditRows.length,
              before,
              'No audit row after the open.',
            );
          } finally {
            stream.sink.disconnect();
          }
        },
      );

      // The scoped person receives the finished frame of a job that it requested and sees,
      // and no frame of a job that the administrator requested (S1 design 3.4; OU design 10.4).
      await check(
        'P11 a scoped person receives the finished frames of own in-scope jobs and no administrator frame',
        async () => {
          const jobs = [];
          /** Create and finish one refresh job over the runtime role, as the worker does. */
          const finishedJob = async (actor, type, ids) => {
            const jobId = randomUUID();
            const created = await saveCall('create_job', [
              actor,
              await versionOf(actor),
              customer,
              jobId,
              type === 'device' ? 'deviceSync' : 'userSync',
              'job_execution',
              ids.length,
              null,
              correlation(),
              null,
              null,
            ]);
            assert.equal(created.jobId, jobId);
            const executionId = randomUUID();
            await sql(
              `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,
                 status,folder_path,started_at,finished_at,failure,failure_count,run_subject)
               VALUES($1,$2,1,'start',$3,'failed',$4,clock_timestamp(),clock_timestamp(),'quota',1,(SELECT requested_by FROM cc.jobs WHERE job_id=$2))`,
              [
                executionId,
                jobId,
                `kestra-${executionId}`,
                `${jobId}/${executionId}`,
              ],
            );
            jobs.push(jobId);
            return {
              jobId,
              customerId: customer,
              entityType: type,
              batchCount: 1,
              completedBatches: 0,
              failedBatches: 1,
              failure: 'quota',
              createdAt: created.createdAt,
              finishedAt: new Date().toISOString(),
            };
          };
          // The unit of the shared fixture is a collection that the P6 check saves over (Smith to
          // Jones), so the in-scope IDs of this point in the run are the Jones rows.
          const deviceJob = await finishedJob(support, 'device', [
            's1b9-dev-outside',
          ]);
          const userJob = await finishedJob(support, 'user', [
            's1b9-user-outside',
          ]);
          // The platform administrator holds the three actions at platform scope: both entity
          // reads for the feeds and the job read for every job of the customer.
          const administrator = await principal('administrator');
          for (const action of ['devices:read', 'users:read', 'jobs:read'])
            await grant(administrator, action);
          const adminJob = await finishedJob(administrator, 'device', [
            's1b9-dev-outside',
          ]);
          // The P6 save replaces the unit, so this check reads the scoped session again: the read of a
          // job compares the session's permission version with the stored one.
          const scopedSession = await sessionOf(support);
          const scoped = await openStream(scopedSession);
          const adminSession = await sessionOf(administrator);
          const every = await openStream(adminSession);
          try {
            await publish({ type: 'job-finished', job: deviceJob });
            await publish({ type: 'job-finished', job: userJob });
            await until(
              () =>
                frames(scoped.sink).length >= 2 &&
                frames(every.sink).length >= 2,
            );
            const scopedFrames = frames(scoped.sink);
            assert.deepEqual(scopedFrames[0].data, {
              type: 'job-finished',
              failure: 'quota',
            });
            assert.deepEqual(scopedFrames[1].data, {
              type: 'job-finished',
              entityType: 'user',
              failure: 'quota',
            });
            assert.deepEqual(
              frames(every.sink)
                .slice(0, 2)
                .map((frame) => frame.data.failure),
              ['quota', 'quota'],
            );
            // The job of the administrator reaches the administrator alone. The later batch is
            // the barrier: it is the next frame of the scoped stream.
            await publish({ type: 'job-finished', job: adminJob });
            await until(() => frames(every.sink).length >= 3);
            assert.deepEqual(frames(every.sink)[2].data, {
              type: 'job-finished',
              failure: 'quota',
            });
            await publish(batchEvent('device', ['s1b9-dev-outside'], []));
            await until(() => frames(scoped.sink).length >= 3);
            const after = frames(scoped.sink);
            assert.equal(
              after.length,
              3,
              'The administrator job sends no frame.',
            );
            assert.equal(after[2].name, 'entity-batch');
            assert.equal(scoped.sink.ended, false, 'The stream stays open.');
          } finally {
            scoped.sink.disconnect();
            every.sink.disconnect();
            await clearJobs(sql, 'job_id=ANY($1::uuid[])', [jobs]);
          }
        },
      );

      // S3-B4: the open job stream on the scoped visibility rule, the old version, a hierarchy
      // save that raises only the scope revision, and a failed read.
      await check(
        'P12 the open job stream sends a visible job frame, hides an outside job, hides jobs after a permission save, follows a new scope path, and ends on a failed read',
        async () => {
          const p12Jobs = [];
          const opened = [];
          let timersOn = false;
          const originalVisible = jobs.visible;
          const createStreamJob = async (paths) => {
            const jobId = randomUUID();
            const answer = await saveCall('create_job', [
              admin,
              await versionOf(admin),
              customer,
              jobId,
              'deviceUpdate',
              'job_execution',
              1,
              paths,
              correlation(),
              null,
              'annotated-location',
            ]);
            p12Jobs.push(answer.jobId ?? jobId);
            return answer;
          };
          try {
            // A child of Jones exists before the open streams, so the collection covers it.
            const withChild = [
              ...UNITS,
              {
                orgUnitId: 's1b9-jchild',
                name: 'Child',
                orgUnitPath: '/Schools/Jones/Child',
                parentOrgUnitId: 's1b9-jones',
              },
            ];
            await answer(
              migrator,
              'SELECT cc.publish_org_units($1,$2,$3::jsonb,$4) AS result',
              [customer, generation, JSON.stringify(withChild), admin],
            );
            const roleCreated = await saveCall('create_access_role', [
              admin,
              await versionOf(admin),
              'S1B9 S3B4 Job Reader',
              ['jobs:read'],
              correlation(),
            ]);
            const jobRole = roleCreated.role;
            buckets.roles.push(jobRole.roleId);
            const jobReader = await principal('job-reader');
            const jobAssignment = await saveCall('create_access_assignment', [
              admin,
              await versionOf(admin),
              jobReader,
              jobRole.roleId,
              collection,
              correlation(),
            ]);
            buckets.assignments.push(jobAssignment.assignment.assignmentId);
            const visibleJob = await createStreamJob(['/Schools/Jones']);
            const hiddenJob = await createStreamJob(['/Schools/Smith']);
            const leavingJob = await createStreamJob(['/Schools/Jones/Child']);
            const opening = await sessionOf(jobReader);
            assert.equal(
              opening.identity.assetCoverage.find(
                (entry) => entry.action === 'jobs:read',
              )?.coverage,
              'scoped',
              'The job reader opens the feed at scoped coverage.',
            );
            assert.equal(typeof opening.identity.scopeRevision, 'number');

            mock.timers.enable({ apis: ['setInterval'] });
            timersOn = true;
            const stream = await openStream(opening);
            opened.push(stream);
            // Another person's job in the unit sends one frame; an outside job sends none.
            await publishJobChanged(
              visibleJob.jobId,
              visibleJob.displayId,
              admin,
            );
            await until(() => frames(stream.sink).length >= 1);
            assert.deepEqual(frames(stream.sink)[0], {
              name: 'job-changed',
              data: {
                type: 'job-changed',
                jobId: visibleJob.jobId,
                displayId: visibleJob.displayId,
                revision: 1,
                requestedBy: admin,
              },
            });
            await publishJobChanged(
              hiddenJob.jobId,
              hiddenJob.displayId,
              admin,
            );
            await sleep(200);
            assert.equal(
              frames(stream.sink).length,
              1,
              'The outside job sends no frame.',
            );
            await publishJobChanged(
              visibleJob.jobId,
              visibleJob.displayId,
              admin,
            );
            await until(() => frames(stream.sink).length >= 2);
            assert.equal(frames(stream.sink)[1].data.jobId, visibleJob.jobId);
            assert.equal(
              stream.sink.ended,
              false,
              'The job stream stays open.',
            );

            // An access save raises the permission version. The old session sees no job, and
            // the ping writes access-changed and ends the stream.
            await saveCall('save_access_role', [
              admin,
              await versionOf(admin),
              jobRole.roleId,
              jobRole.revision,
              'S1B9 S3B4 Job Reader',
              ['jobs:read'],
              correlation(),
            ]);
            const raised = await sessionOf(jobReader);
            assert.ok(
              raised.identity.permissionVersion >
                opening.identity.permissionVersion,
              'The access save raised the permission version.',
            );
            liveSessions.set(stream.cookie, raised);
            await publishJobChanged(
              visibleJob.jobId,
              visibleJob.displayId,
              admin,
            );
            await sleep(200);
            assert.equal(
              frames(stream.sink).length,
              2,
              'The old version receives no job frame after the access save.',
            );
            mock.timers.tick(25_000);
            await until(() => stream.sink.ended);
            assert.equal(
              stream.sink.ended,
              true,
              'The ping ends the old stream.',
            );
            assert.equal(
              stream.sink.chunks.some((chunk) =>
                chunk.startsWith('event: access-changed'),
              ),
              true,
              'The ping writes access-changed.',
            );

            // A hierarchy publish raises only the scope revision. The next event uses the new
            // path, the old path is hidden, and the ping ends the stream with access-changed.
            const beforeScope = await sessionOf(jobReader);
            const scopeStream = await openStream(beforeScope);
            opened.push(scopeStream);
            await publishJobChanged(
              leavingJob.jobId,
              leavingJob.displayId,
              admin,
            );
            await until(() => frames(scopeStream.sink).length >= 1);
            assert.equal(
              frames(scopeStream.sink)[0].data.jobId,
              leavingJob.jobId,
            );
            await publishJobChanged(
              hiddenJob.jobId,
              hiddenJob.displayId,
              admin,
            );
            await sleep(200);
            assert.equal(
              frames(scopeStream.sink).length,
              1,
              'The outside job is hidden before the hierarchy publish.',
            );
            const changedTree = [
              ...UNITS.map((unit) => {
                if (unit.orgUnitId === 's1b9-smith')
                  return {
                    ...unit,
                    orgUnitPath: '/Schools/Jones/Smith',
                    parentOrgUnitId: 's1b9-jones',
                  };
                if (unit.orgUnitId === 's1b9-students')
                  return {
                    ...unit,
                    orgUnitPath: '/Schools/Jones/Smith/Students',
                    parentOrgUnitId: 's1b9-smith',
                  };
                return unit;
              }),
              {
                orgUnitId: 's1b9-jchild',
                name: 'Child',
                orgUnitPath: '/Schools/Elsewhere/Child',
                parentOrgUnitId: 's1b9-schools',
              },
            ];
            const published = await answer(
              migrator,
              'SELECT cc.publish_org_units($1,$2,$3::jsonb,$4) AS result',
              [customer, generation, JSON.stringify(changedTree), admin],
            );
            assert.ok(published.revision > 0);
            const afterScope = await sessionOf(jobReader);
            assert.equal(
              afterScope.identity.permissionVersion,
              beforeScope.identity.permissionVersion,
              'The hierarchy publish changes no permission version.',
            );
            assert.ok(
              afterScope.identity.scopeRevision >
                beforeScope.identity.scopeRevision,
              'The hierarchy publish raised the scope revision.',
            );
            liveSessions.set(scopeStream.cookie, afterScope);
            await publishJobChanged(
              hiddenJob.jobId,
              hiddenJob.displayId,
              admin,
            );
            await until(() => frames(scopeStream.sink).length >= 2);
            assert.deepEqual(frames(scopeStream.sink)[1], {
              name: 'job-changed',
              data: {
                type: 'job-changed',
                jobId: hiddenJob.jobId,
                displayId: hiddenJob.displayId,
                revision: 1,
                requestedBy: admin,
              },
            });
            await publishJobChanged(
              leavingJob.jobId,
              leavingJob.displayId,
              admin,
            );
            await sleep(200);
            assert.equal(
              frames(scopeStream.sink).length,
              2,
              'The old path is hidden after the hierarchy publish.',
            );
            await publishJobChanged(
              hiddenJob.jobId,
              hiddenJob.displayId,
              admin,
            );
            await until(() => frames(scopeStream.sink).length >= 3);
            mock.timers.tick(25_000);
            await until(() => scopeStream.sink.ended);
            assert.equal(
              scopeStream.sink.chunks.some((chunk) =>
                chunk.startsWith('event: access-changed'),
              ),
              true,
              'The scope-only change answers access-changed at the ping.',
            );

            // A failed job visibility read sends no frame and ends the stream.
            jobs.visible = async () => {
              throw new Error('store down');
            };
            const failed = await openStream(afterScope);
            opened.push(failed);
            await publishJobChanged(
              hiddenJob.jobId,
              hiddenJob.displayId,
              admin,
            );
            await until(() => failed.sink.ended);
            assert.equal(
              failed.sink.ended,
              true,
              'The failed read ends the stream.',
            );
            assert.deepEqual(
              frames(failed.sink),
              [],
              'The failed read sends no job frame.',
            );
          } finally {
            jobs.visible = originalVisible;
            for (const stream of opened) stream.sink.disconnect();
            if (timersOn) mock.timers.reset();
            await clearJobs(sql, 'job_id=ANY($1::uuid[])', [p12Jobs]);
          }
        },
      );
    } catch (error) {
      bodyError = error;
    } finally {
      await stopStreams();
      // Restore the shared rows before the run's own rows go, so a restored sync state
      // never references a principal that is about to be removed.
      try {
        await restoreShared(reference);
      } catch (error) {
        bodyError = bodyError
          ? new Error(`${bodyError.message}; ${error.message}`)
          : error;
      }
      await removeRows(takeBuckets());
      await sql(
        'DELETE FROM cc.devices WHERE customer_id=$1 AND device_id LIKE $2',
        [customer, 's1b9-%'],
      ).catch(() => undefined);
      await sql(
        'DELETE FROM cc.users WHERE customer_id=$1 AND user_id LIKE $2',
        [customer, 's1b9-%'],
      ).catch(() => undefined);
    }
    if (bodyError) throw bodyError;
  };

  let bodyError = seedError;
  let finalRestoreError = null;
  try {
    if (!seedError) {
      await runFixture();
      // P8: the successful run returned the shared state, to the microsecond.
      await check(
        'P8 a successful run restores the shared hierarchy, collection entry, scope, and both sync states',
        async () => {
          assert.deepEqual(await snapshotShared(), reference);
        },
      );
      let injected = null;
      try {
        await runFixture({ injectFailure: true });
      } catch (error) {
        injected = error;
      }
      // P9: the injected failure ran the same restore path.
      await check(
        'P9 an injected fixture failure restores the same shared state',
        async () => {
          assert.ok(injected, 'The injected fixture failure ended the run.');
          assert.match(String(injected.message), /injected fixture failure/);
          assert.deepEqual(await snapshotShared(), reference);
        },
      );
    }
  } catch (error) {
    if (!bodyError) bodyError = error;
  } finally {
    // The final cleanup returns the customer to the state before the seed.
    try {
      await restoreShared(untouched);
    } catch (error) {
      finalRestoreError = error;
    }
    await removeRows(seedState);
    // A restore failure keeps the created connection and its principal in place, because
    // the rows that reference them may still exist.
    if (!finalRestoreError && createdConnection) {
      await sql('DELETE FROM cc.google_connection WHERE singleton').catch(
        () => undefined,
      );
      await sql('DELETE FROM cc.google_credentials WHERE id=$1', [
        createdConnection.credential,
      ]).catch(() => undefined);
    }
    if (!finalRestoreError && connectionPrincipals.length)
      await sql(
        `DELETE FROM cc.application_principals p
          WHERE p.id=ANY($1::uuid[]) AND NOT EXISTS (
            SELECT 1 FROM cc.security_events e
              WHERE e.actor_id=p.id OR e.target_id=p.id)`,
        [connectionPrincipals],
      ).catch(() => undefined);
    if (savedConnection)
      await sql('UPDATE cc.google_connection SET active=$1 WHERE singleton', [
        savedConnection.active,
      ]).catch(() => undefined);
  }

  // P10: the final cleanup returned the customer to the state before the seed, so a
  // pre-existing hierarchy and both sync states survive a suite run unchanged.
  if (!finalRestoreError)
    await check(
      'P10 the final cleanup returns the customer to the state before the seed',
      async () => {
        assert.deepEqual(await snapshotShared(), untouched);
      },
    );

  if (bodyError && finalRestoreError)
    throw new Error(`${bodyError.message}; ${finalRestoreError.message}`);
  if (bodyError) throw bodyError;
  if (finalRestoreError) throw finalRestoreError;
  if (failures.length) throw new Error(`stream scope: ${failures.join(' | ')}`);
  return results;
}
