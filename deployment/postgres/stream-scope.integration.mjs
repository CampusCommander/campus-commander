/**
 * The live stream scope of S1 design 3.2, 3.4 items 1 to 4, 3.6, 7, and section 5.
 *
 * The suite opens one migrated database and drives the production `EventsController` over the
 * runtime role and a test Redis. The sessions carry the `assetCoverage` that `cc.asset_coverage`
 * answers for each person, and the fixture comes from the S1 save functions of `039` Section 12.
 * The checks are P1 to P6 of the stream card: the in-scope IDs, the removed IDs, the OU move, the
 * empty batch, the scoped count, and the scope change. Every check states its preconditions
 * first. The suite deletes every row that it adds and restores every row that it changes.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { transformSync } from 'esbuild';
import 'reflect-metadata';
import { createClient } from 'redis';
import { entityEventsChannel } from '@campus/application-contracts';
import { redisImage } from '../redis/runtime.mjs';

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
  const [streams, devices, users, controller, authorize] = await Promise.all([
    module('api/src/app/devices/device-events.ts'),
    module('api/src/app/devices/devices.service.ts'),
    module('api/src/app/users/users.service.ts'),
    module('api/src/app/events/events.controller.ts'),
    module('api/src/app/auth/authorize-action.ts'),
  ]);
  return {
    EventFanout: streams.EventFanout,
    redisSubscriber: streams.redisSubscriber,
    DevicesService: devices.DevicesService,
    UsersService: users.UsersService,
    EventsController: controller.EventsController,
    authorizeCoverage: authorize.authorizeCoverage,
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
  } = await load();
  let connection = (await migrator.query('SELECT * FROM cc.google_connection'))
    .rows[0];
  const results = [];
  const failures = [];
  const principals = [];
  const roles = [];
  const collections = [];
  const assignments = [];
  const correlations = [];
  const sql = (text, values = []) => migrator.query(text, values);
  // The suite alone runs after the migrations and no other suite. It takes the connection of the
  // run, and creates one example connection when the run holds none.
  let createdConnection = null;
  // The sync states of the customer before the fixture changes them. Undefined means the
  // fixture stopped before it read them, so the cleanup restores nothing.
  let savedDeviceSync;
  let savedUserSync;
  if (!connection) {
    const customerId = 'C0s1b9fixture';
    const credential = randomUUID();
    const confirmer = randomUUID();
    await sql(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
      [confirmer, issuer, `s1b9-fixture-${randomUUID()}`, 'S1B9 fixture'],
    );
    principals.push(confirmer);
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
  const correlation = () => {
    const id = randomUUID();
    correlations.push(id);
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
        `SELECT p.id,p.display_name,p.permissions,p.permission_version,p.preferences,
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
  // The job feed takes its open rule from the Jobs service of the controller. The fixture holds
  // no job, and no check of this suite reads a job frame.
  const jobs = {
    customer: async () => customer,
    visible: async () => true,
  };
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
          chunk.startsWith('event: full-sync'),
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

  try {
    // --- The fixture. The publish writes the tree, and the S1 save functions write the role,
    // --- the collection, and the assignment that fills `cc.access_scope_paths`.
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
    roles.push(role);
    const collection = (
      await saveCall('create_org_unit_collection', [
        admin,
        await versionOf(admin),
        'S1B9 Smith',
        JSON.stringify([{ orgUnitId: 's1b9-smith', includeDescendants: true }]),
        correlation(),
      ])
    ).collection.collectionId;
    collections.push(collection);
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
    assignments.push(assignment);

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

    // The grid FROM joins the sync state, and a full sync frame of a caller that does not see
    // every job reads the stored state. The fixture saves both states, sets one ready state with
    // the channel count of P5, and restores them in the cleanup.
    savedDeviceSync = (
      await sql('SELECT * FROM cc.device_sync_state WHERE customer_id=$1', [
        customer,
      ])
    ).rows[0];
    savedUserSync = (
      await sql('SELECT * FROM cc.user_sync_state WHERE customer_id=$1', [
        customer,
      ])
    ).rows[0];
    await sql(
      `INSERT INTO cc.device_sync_state(customer_id,generation,observed_at,device_count,checked_at)
       VALUES($1,$2,clock_timestamp(),42,clock_timestamp())
       ON CONFLICT (customer_id) DO UPDATE SET generation=EXCLUDED.generation,
         observed_at=EXCLUDED.observed_at,device_count=EXCLUDED.device_count,
         checked_at=EXCLUDED.checked_at,failure=NULL,failure_requested_by=NULL,
         sync_id=NULL,sync_actor=NULL,sync_generation=NULL,sync_attempt=NULL,
         sync_started_at=NULL,sync_expires_at=NULL,correlation_id=NULL`,
      [customer, generation],
    );
    await sql(
      `INSERT INTO cc.user_sync_state(customer_id,generation,observed_at,user_count,checked_at)
       VALUES($1,$2,clock_timestamp(),42,clock_timestamp())
       ON CONFLICT (customer_id) DO UPDATE SET generation=EXCLUDED.generation,
         observed_at=EXCLUDED.observed_at,user_count=EXCLUDED.user_count,
         checked_at=EXCLUDED.checked_at,failure=NULL,failure_requested_by=NULL,
         sync_id=NULL,sync_actor=NULL,sync_generation=NULL,sync_attempt=NULL,
         sync_started_at=NULL,sync_expires_at=NULL,correlation_id=NULL`,
      [customer, generation],
    );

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
    // A reader without a device action opens the job feed alone, so no entity frame reaches it.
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
              ['s1b9-user-inside', 's1b9-user-outside', 's1b9-user-descendant'],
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
            batchEvent('device', ['s1b9-dev-move-out', 's1b9-dev-move-in'], []),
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
  } finally {
    await stopStreams();
    if (assignments.length)
      await sql(
        'DELETE FROM cc.access_assignments WHERE assignment_id=ANY($1::uuid[])',
        [assignments],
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
        'DELETE FROM cc.security_events WHERE actor_id=ANY($1::uuid[]) OR correlation_id=ANY($2::uuid[])',
        [principals, correlations],
      ).catch(() => undefined);
      await sql(
        'DELETE FROM cc.application_grants WHERE principal_id=ANY($1::uuid[])',
        [principals],
      ).catch(() => undefined);
      await sql(
        'DELETE FROM cc.application_principals WHERE id=ANY($1::uuid[])',
        [principals],
      ).catch(() => undefined);
    }
    await sql(
      'DELETE FROM cc.devices WHERE customer_id=$1 AND device_id LIKE $2',
      [customer, 's1b9-%'],
    ).catch(() => undefined);
    await sql('DELETE FROM cc.users WHERE customer_id=$1 AND user_id LIKE $2', [
      customer,
      's1b9-%',
    ]).catch(() => undefined);
    await sql('DELETE FROM cc.org_units WHERE customer_id=$1', [
      customer,
    ]).catch(() => undefined);
    await sql('DELETE FROM cc.org_unit_hierarchy WHERE customer_id=$1', [
      customer,
    ]).catch(() => undefined);
    // Restore each sync state that the fixture changed, or remove the one that it added. An
    // undefined value means the fixture stopped before it read the states.
    if (savedUserSync === undefined) {
      /* No change to restore. */
    } else if (savedUserSync)
      await sql(
        `UPDATE cc.user_sync_state SET generation=$2,observed_at=$3,user_count=$4,
           checked_at=$5,failure=$6,failure_requested_by=$7,sync_id=$8,sync_actor=$9,
           sync_generation=$10,sync_attempt=$11,sync_started_at=$12,sync_expires_at=$13,
           correlation_id=$14 WHERE customer_id=$1`,
        [
          customer,
          savedUserSync.generation,
          savedUserSync.observed_at,
          savedUserSync.user_count,
          savedUserSync.checked_at,
          savedUserSync.failure,
          savedUserSync.failure_requested_by,
          savedUserSync.sync_id,
          savedUserSync.sync_actor,
          savedUserSync.sync_generation,
          savedUserSync.sync_attempt,
          savedUserSync.sync_started_at,
          savedUserSync.sync_expires_at,
          savedUserSync.correlation_id,
        ],
      ).catch(() => undefined);
    else
      await sql('DELETE FROM cc.user_sync_state WHERE customer_id=$1', [
        customer,
      ]).catch(() => undefined);
    if (savedDeviceSync === undefined) {
      /* No change to restore. */
    } else if (savedDeviceSync)
      await sql(
        `UPDATE cc.device_sync_state SET generation=$2,observed_at=$3,device_count=$4,
           checked_at=$5,failure=$6,failure_requested_by=$7,sync_id=$8,sync_actor=$9,
           sync_generation=$10,sync_attempt=$11,sync_started_at=$12,sync_expires_at=$13,
           correlation_id=$14 WHERE customer_id=$1`,
        [
          customer,
          savedDeviceSync.generation,
          savedDeviceSync.observed_at,
          savedDeviceSync.device_count,
          savedDeviceSync.checked_at,
          savedDeviceSync.failure,
          savedDeviceSync.failure_requested_by,
          savedDeviceSync.sync_id,
          savedDeviceSync.sync_actor,
          savedDeviceSync.sync_generation,
          savedDeviceSync.sync_attempt,
          savedDeviceSync.sync_started_at,
          savedDeviceSync.sync_expires_at,
          savedDeviceSync.correlation_id,
        ],
      ).catch(() => undefined);
    else
      await sql('DELETE FROM cc.device_sync_state WHERE customer_id=$1', [
        customer,
      ]).catch(() => undefined);
    if (createdConnection) {
      await sql('DELETE FROM cc.google_connection WHERE singleton').catch(
        () => undefined,
      );
      await sql('DELETE FROM cc.google_credentials WHERE id=$1', [
        createdConnection.credential,
      ]).catch(() => undefined);
    }
    if (savedConnection)
      await sql('UPDATE cc.google_connection SET active=$1 WHERE singleton', [
        savedConnection.active,
      ]).catch(() => undefined);
  }

  if (failures.length) throw new Error(`stream scope: ${failures.join(' | ')}`);
  return results;
}
