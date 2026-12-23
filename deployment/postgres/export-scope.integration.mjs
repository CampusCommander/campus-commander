import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { transformSync } from 'esbuild';
import pg from 'pg';
import 'reflect-metadata';
import { migrate } from './index.mjs';
import { clearAccessRows } from './access-cleanup.mjs';
import { clearJobs } from './job-cleanup.mjs';

// The suite drives the real export service, the real gated read, and the real SQL functions. The API
// sources use Nest decorators, so this suite loads them the way read-scope-switch.integration.mjs
// does.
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
  const devices = await module('api/src/app/devices/devices.service.ts');
  const exports = await module('api/src/app/devices/device-exports.ts');
  const controller = await module(
    'api/src/app/devices/device-exports.controller.ts',
  );
  const query = await module('api/src/app/devices/device-query.ts');
  const selection = await module('api/src/app/entity-kit/entity-selection.ts');
  const auth = await module('api/src/app/auth/auth.service.ts');
  const database = await module('api/src/app/database/database.service.ts');
  return {
    DevicesService: devices.DevicesService,
    DeviceExports: exports.DeviceExports,
    DeviceExportsController: controller.DeviceExportsController,
    AuthService: auth.AuthService,
    DatabaseService: database.DatabaseService,
    deviceDescriptor: query.deviceDescriptor,
    selectionStorageKey: selection.selectionStorageKey,
  };
};

/**
 * The fixture tree of this suite. Every path, ID, and name is an example value. U1 is the export
 * scope of the scoped person, U2 is a second school inside the read scope, and U3 lies outside the
 * read scope of every scoped fixture. The school paths hold this suite's own prefix, so a select-all
 * read of the customer answers this suite's devices alone.
 */
const UNITS = [
  {
    orgUnitId: 's1b8-root',
    name: 'example.org',
    orgUnitPath: '/',
    parentOrgUnitId: null,
  },
  {
    orgUnitId: 's1b8-schools',
    name: 'S1B8 Schools',
    orgUnitPath: '/S1B8 Schools',
    parentOrgUnitId: 's1b8-root',
  },
  {
    orgUnitId: 's1b8-smith',
    name: 'Smith',
    orgUnitPath: '/S1B8 Schools/Smith',
    parentOrgUnitId: 's1b8-schools',
  },
  {
    orgUnitId: 's1b8-lab',
    name: 'Smith Lab',
    orgUnitPath: '/S1B8 Schools/Smith/Lab',
    parentOrgUnitId: 's1b8-smith',
  },
  {
    orgUnitId: 's1b8-jones',
    name: 'Jones',
    orgUnitPath: '/S1B8 Schools/Jones',
    parentOrgUnitId: 's1b8-schools',
  },
  {
    orgUnitId: 's1b8-district',
    name: 'S1B8 District',
    orgUnitPath: '/S1B8 District',
    parentOrgUnitId: 's1b8-root',
  },
];

const U1 = '/S1B8 Schools/Smith';
const U2 = '/S1B8 Schools/Jones';
const U3 = '/S1B8 District';
const LAB = '/S1B8 Schools/Smith/Lab';

/**
 * The OrgUnit ID of each fixture path. A collection entry names an ID, and a device row names a
 * path, so the fixture maps one to the other.
 */
const ID_BY_PATH = new Map([
  [U1, 's1b8-smith'],
  [U2, 's1b8-jones'],
  [U3, 's1b8-district'],
  [LAB, 's1b8-lab'],
  ['/', 's1b8-root'],
]);
const unitId = (value) => ID_BY_PATH.get(value) ?? value;

/**
 * The export scope of S1 design 3.3 and OU design E12: the coverage of the three export actions, the
 * kept list that follows the stored device paths, and the left-out count of the receipt. Every check
 * states its preconditions first. The suite builds its fixtures through the S1 save functions of 039
 * Section 12. It runs in its own migrated database, so the hierarchy publish and the sync changes
 * cannot disturb the qualification database. The suite deletes every row that it adds and restores
 * every row that it changes inside that database before it drops the database (R2).
 */
export async function qualifyExportScope({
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
  // P11: the qualification database of the run, before and after. The suite provisions its own
  // database below, so every one of these rows must stay byte-identical. The list covers the
  // hierarchy and sync state of R2 and the rows that hierarchy publication can touch.
  const sharedSnapshot = async () => {
    const snapshot = {};
    for (const table of [
      'google_connection',
      'device_sync_state',
      'user_sync_state',
      'org_units',
      'org_unit_hierarchy',
      'org_unit_collection_entries',
      'access_scope_paths',
    ])
      snapshot[table] = (
        await sharedMigrator.query(
          `SELECT to_jsonb(t) AS row FROM cc.${table} t ORDER BY to_jsonb(t)::text`,
        )
      ).rows.map((row) => row.row);
    return snapshot;
  };
  const savedShared = await sharedSnapshot();
  // The fixture database: owner cc-migrator, runtime role cc-app, the same migrations as the run.
  // A check failure still reaches closeFixture, so the database never outlives the suite.
  const fixtureName = `cc-s1b8-${randomUUID()}`;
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
  const connect = async (user) => {
    const client = new pg.Client(options(user, fixtureName));
    await client.connect();
    fixtureClients.add(client);
    return client;
  };
  const close = async (client) => {
    fixtureClients.delete(client);
    await client.end().catch(() => undefined);
  };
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
  // The fresh database holds no connection, so the suite creates one example connection and every
  // row below (S1 design 3.1).
  let connection = (await migrator.query('SELECT * FROM cc.google_connection'))
    .rows[0];
  const sql = (text, values = []) => migrator.query(text, values);
  let createdConnection = null;
  if (!connection) {
    const customerId = 'C0s1b8fixture';
    const credential = randomUUID();
    const confirmer = randomUUID();
    await sql(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
      [confirmer, issuer, `s1b8-fixture-${randomUUID()}`, 'S1B8 fixture'],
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
  // The device gate and every export selection join the sync state, so the fixture holds one row.
  await sql(
    'INSERT INTO cc.device_sync_state(customer_id,generation,observed_at) VALUES($1,$2,clock_timestamp()) ON CONFLICT(customer_id) DO UPDATE SET generation=EXCLUDED.generation',
    [customer, generation ?? 1],
  );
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
      if (expected.message && error.message !== expected.message)
        throw new Error(
          `message ${error.message} instead of ${expected.message}`,
        );
      return error;
    }
    throw new Error(`expected a rejection ${JSON.stringify(expected)}`);
  };
  // The R2 probe sets CC_S1B8_FORCE_FAILURE to a check-name prefix. The named check fails before
  // its body runs, so the probe can show that a failed assertion still drops the fixture database
  // and leaves the qualification rows unchanged.
  const forcedFailure = process.env.CC_S1B8_FORCE_FAILURE ?? null;
  const check = async (name, body) => {
    try {
      if (forcedFailure && name.startsWith(forcedFailure))
        throw new Error(`forced failure: ${name}`);
      await body();
      results.push(`${name}: pass`);
    } catch (error) {
      failures.push(name);
      results.push(`${name}: FAIL ${error.message}`);
    }
    process.stderr.write(`check ${results.at(-1)}\n`);
  };

  const savedConnection = (
    await sql('SELECT * FROM cc.google_connection WHERE singleton')
  ).rows[0];
  const savedDeviceState =
    (
      await sql('SELECT * FROM cc.device_sync_state WHERE customer_id=$1', [
        customer,
      ])
    ).rows[0] ?? null;
  const savedUserState =
    (
      await sql('SELECT * FROM cc.user_sync_state WHERE customer_id=$1', [
        customer,
      ])
    ).rows[0] ?? null;

  /** One migrated database with no connection row, for the pre-connection answer. */
  const openScratch = async () => {
    const parameters = migrator.connectionParameters;
    const name = `cc-s1b8-${randomUUID()}`;
    const options = (user, database) => ({
      host: parameters.host,
      port: parameters.port,
      user,
      database,
      password,
      connectionTimeoutMillis: 5000,
    });
    const admin = new pg.Client(options('postgres', 'postgres'));
    await admin.connect();
    await admin.query(
      `CREATE DATABASE ${quote(name)} OWNER "cc-migrator" ENCODING 'UTF8' TEMPLATE template0`,
    );
    await admin.query(`GRANT CONNECT ON DATABASE ${quote(name)} TO "cc-app"`);
    const scratchMigrator = new pg.Client(options('cc-migrator', name));
    await scratchMigrator.connect();
    await migrate(scratchMigrator, { runtimeRole: 'cc-app' });
    const scratchRuntime = new pg.Client(options('cc-app', name));
    await scratchRuntime.connect();
    return {
      admin,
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
  };

  await sql('UPDATE cc.google_connection SET active=true');

  const principal = async (label, { enabled = true } = {}) => {
    const id = randomUUID();
    await sql(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled) VALUES($1,$2,$3,$4,$5)',
      [id, issuer, `s1b8-${label}-${randomUUID()}`, `S1B8 ${label}`, enabled],
    );
    principals.push(id);
    return id;
  };
  const platform = { kind: 'platform' };
  const grant = async (principalId, action, scope = platform) => {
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
        'SELECT permission_version,scope_revision FROM cc.application_principals WHERE id=$1',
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
  const scopedPerson = async (label, pairs) => {
    const id = await principal(label);
    for (const [permissions, units, includeDescendants] of pairs) {
      const role = await createRole(
        admin,
        `S1B8 ${label} ${randomUUID()}`,
        permissions,
      );
      const collection = await createCollection(
        admin,
        `S1B8 ${label} ${randomUUID()}`,
        units.map((unit) => entry(unitId(unit), includeDescendants ?? false)),
      );
      await createAssignment(admin, id, role, collection);
    }
    return id;
  };
  const scopedPersonWithOwnCollections = async (label, pairs) => {
    const id = await principal(label);
    for (const [permissions, entries] of pairs) {
      const role = await createRole(
        admin,
        `S1B8 ${label} ${randomUUID()}`,
        permissions,
      );
      const collection = await createCollection(
        admin,
        `S1B8 ${label} ${randomUUID()}`,
        entries,
      );
      await createAssignment(admin, id, role, collection);
    }
    return id;
  };
  const device = async (id, path) => {
    await sql(
      `INSERT INTO cc.devices(customer_id,device_id,serial_number,model,org_unit_path,
        last_contact,auto_update_through,status,battery_status,battery_health,battery_reported_at,
        last_entity_sync,removed_at)
        VALUES($1,$2,$3,'Chromebook',$4,clock_timestamp(),NULL,'ACTIVE','no-report',NULL,NULL,
        clock_timestamp(),NULL)`,
      [customer, id, `SN-${id}`, path],
    );
  };
  const jobCounts = async (actor) => {
    const jobs = await sql(
      `SELECT count(*)::integer AS rows FROM cc.jobs WHERE requested_by=$1`,
      [actor],
    );
    return { jobs: jobs.rows[0].rows };
  };
  // The new-model start of 046. Its SQL takes the device IDs of the request; the API turns the
  // kept list into the keyed jobConfig items. The lead's condition on the 046 replacement of
  // `cc.create_job` needs the scoped and outside-scope answers of this suite on that function.
  const createNewSql =
    'SELECT cc.create_export_job($1::uuid,$2::integer,$3::text,$4::uuid,$5::text,$6::text,' +
    '$7::text,$8::text,$9::text[],$10::jsonb,$11::uuid,$12::text,$13::integer) AS result';
  const createNewExport = (
    {
      actor,
      version,
      devices,
      purpose = 'edit',
      format = 'csv',
      columns = [],
      sort = { field: 'serialNumber', direction: 'asc' },
      subject = null,
      target = customer,
    },
    client = runtime,
  ) =>
    answer(client, createNewSql, [
      actor,
      version,
      target,
      randomUUID(),
      purpose,
      format,
      sort.field,
      sort.direction,
      columns,
      JSON.stringify(devices),
      correlation(),
      subject,
      null,
    ]);
  const createSql = createNewSql;
  const createExport = (input, client = runtime) =>
    createNewExport(input, client);
  const credentialSql =
    'SELECT cc.device_export_credential($1,$2,$3,$4) AS result';
  const jobHeader = async (jobId) =>
    (
      await sql(
        'SELECT target_count,status,kind,target_org_unit_paths FROM cc.jobs WHERE job_id=$1',
        [jobId],
      )
    ).rows[0];
  const sleep = (milliseconds) =>
    new Promise((resolveSleep) => setTimeout(resolveSleep, milliseconds));
  const waitForBlock = async (waiterPid, holderPid) => {
    for (let round = 0; round < 400; round += 1) {
      const held = (
        await migrator.query(
          'SELECT pg_blocking_pids($1::int) && $2::int[] AS held',
          [waiterPid, [holderPid]],
        )
      ).rows[0].held;
      if (held === true) return;
      await sleep(25);
    }
    throw new Error('The export create never waited on the global lock.');
  };
  const settle = (promise) =>
    promise.then(
      (value) => ({ value, error: null }),
      (error) => ({ value: undefined, error }),
    );

  let admin;

  try {
    const loaded = await load();

    // The fixture tree through the publish function, and every role, collection, and assignment
    // through the S1 save functions of 039 Section 12.
    admin = await platformAdmin('admin');
    await publish(UNITS, admin);
    await device('s1b8-dev-u1a', U1);
    await device('s1b8-dev-u1b', U1);
    await device('s1b8-dev-u2a', U2);
    await device('s1b8-dev-u2b', U2);
    await device('s1b8-dev-u3a', U3);
    await device('s1b8-dev-lab', LAB);
    await device('s1b8-dev-root', '/');

    await check(
      'P1 coverage admits the three actions and reads no device row for coverage all',
      async () => {
        // Preconditions: one assignment with the three actions on U1, and one person with district
        // grants of the same three actions.
        const smith = await scopedPerson('P1 smith', [
          [['devices:read', 'devices:bulk-actions', 'devices:export'], [U1]],
        ]);
        const district = await principal('P1 district');
        for (const action of [
          'devices:read',
          'devices:bulk-actions',
          'devices:export',
        ])
          await grant(district, action, {
            kind: 'district',
            customerId: customer,
          });
        const smithVersion = (await versionOf(smith)).permission_version;
        const districtVersion = (await versionOf(district)).permission_version;

        const scoped = await createExport({
          actor: smith,
          version: smithVersion,
          devices: ['s1b8-dev-u1b', 's1b8-dev-u1a'],
        });
        assert.equal(scoped.outcome, 'created', JSON.stringify(scoped));
        jobs.push(scoped.receipt.jobId);
        assert.equal(scoped.receipt.rows, 2);
        assert.equal(scoped.receipt.omittedCount, 0);
        assert.deepEqual(
          scoped.devices,
          ['s1b8-dev-u1b', 's1b8-dev-u1a'],
          'The kept list holds the U1 devices in input order.',
        );
        assert.deepEqual(scoped.recorded, {
          's1b8-dev-u1b': { orgUnitPath: U1, serialNumber: 'SN-s1b8-dev-u1b' },
          's1b8-dev-u1a': { orgUnitPath: U1, serialNumber: 'SN-s1b8-dev-u1a' },
        });
        assert.deepEqual(
          (await jobHeader(scoped.receipt.jobId)).target_org_unit_paths,
          [U1],
        );

        // Coverage all keeps every input ID, an unknown one included, as at the base.
        const wide = await createExport({
          actor: district,
          version: districtVersion,
          devices: ['s1b8-dev-u2a', 'unknown-device', 's1b8-dev-u1a'],
        });
        assert.equal(wide.outcome, 'created', JSON.stringify(wide));
        jobs.push(wide.receipt.jobId);
        assert.equal(wide.receipt.rows, 3);
        assert.equal(wide.receipt.omittedCount, 0);
        assert.deepEqual(wide.devices, [
          's1b8-dev-u2a',
          'unknown-device',
          's1b8-dev-u1a',
        ]);
        assert.deepEqual(wide.recorded, {
          's1b8-dev-u2a': { orgUnitPath: U2, serialNumber: 'SN-s1b8-dev-u2a' },
          's1b8-dev-u1a': { orgUnitPath: U1, serialNumber: 'SN-s1b8-dev-u1a' },
        });
        assert.equal(
          (await jobHeader(wide.receipt.jobId)).target_org_unit_paths,
          null,
          'One kept device with no row makes the whole path list NULL.',
        );
      },
    );

    await check(
      'P1b a scoped export keeps only its devices and paths, and a whole-domain export stores every kept path',
      async () => {
        const smith = await scopedPerson('P1b smith', [
          [['devices:read', 'devices:bulk-actions', 'devices:export'], [U1]],
        ]);
        const smithVersion = (await versionOf(smith)).permission_version;
        const scoped = await createExport({
          actor: smith,
          version: smithVersion,
          devices: ['s1b8-dev-u2a', 's1b8-dev-u1b', 's1b8-dev-u1a'],
        });
        assert.equal(scoped.outcome, 'created', JSON.stringify(scoped));
        jobs.push(scoped.receipt.jobId);
        assert.deepEqual(scoped.devices, ['s1b8-dev-u1b', 's1b8-dev-u1a']);
        assert.equal(scoped.receipt.omittedCount, 1);
        assert.deepEqual(scoped.recorded, {
          's1b8-dev-u1b': { orgUnitPath: U1, serialNumber: 'SN-s1b8-dev-u1b' },
          's1b8-dev-u1a': { orgUnitPath: U1, serialNumber: 'SN-s1b8-dev-u1a' },
        });
        assert.deepEqual(
          (await jobHeader(scoped.receipt.jobId)).target_org_unit_paths,
          [U1],
        );
        const district = await principal('P1b district');
        for (const action of [
          'devices:read',
          'devices:bulk-actions',
          'devices:export',
        ])
          await grant(district, action, {
            kind: 'district',
            customerId: customer,
          });
        const districtVersion = (await versionOf(district)).permission_version;
        const all = await createExport({
          actor: district,
          version: districtVersion,
          devices: ['s1b8-dev-root', 's1b8-dev-u1a', 's1b8-dev-u2a'],
        });
        assert.equal(all.outcome, 'created', JSON.stringify(all));
        jobs.push(all.receipt.jobId);
        assert.deepEqual(all.devices, [
          's1b8-dev-root',
          's1b8-dev-u1a',
          's1b8-dev-u2a',
        ]);
        assert.deepEqual(all.recorded, {
          's1b8-dev-root': {
            orgUnitPath: '/',
            serialNumber: 'SN-s1b8-dev-root',
          },
          's1b8-dev-u1a': { orgUnitPath: U1, serialNumber: 'SN-s1b8-dev-u1a' },
          's1b8-dev-u2a': { orgUnitPath: U2, serialNumber: 'SN-s1b8-dev-u2a' },
        });
        assert.deepEqual(
          [
            ...(await jobHeader(all.receipt.jobId)).target_org_unit_paths,
          ].sort(),
          ['/', U1, U2].sort(),
        );
      },
    );

    await check(
      'P2 an unknown coverage, a missing assignment, a disabled person, and a stale version answer forbidden',
      async () => {
        // Preconditions: one person with no assignment and no grant, one with read and export only,
        // one with read and bulk only, one disabled, and one with a stale version.
        const outsider = await principal('P2 outsider');
        const noBulk = await scopedPerson('P2 no bulk', [
          [['devices:read', 'devices:export'], [U1]],
        ]);
        const noExport = await scopedPerson('P2 no export', [
          [['devices:read', 'devices:bulk-actions'], [U1]],
        ]);
        const disabled = await principal('P2 disabled', { enabled: false });
        const caring = await scopedPerson('P2 version', [
          [['devices:read', 'devices:bulk-actions', 'devices:export'], [U1]],
        ]);
        const cases = [
          [outsider, (await versionOf(outsider)).permission_version],
          [noBulk, (await versionOf(noBulk)).permission_version],
          [noExport, (await versionOf(noExport)).permission_version],
          [disabled, (await versionOf(disabled)).permission_version],
          // The principal check answers forbidden before the coverage function raises its version
          // text, so a stale version never reaches 42501 here.
          [caring, (await versionOf(caring)).permission_version + 1],
        ];
        for (const [actor, version] of cases) {
          const refused = await createExport({
            actor,
            version,
            devices: ['s1b8-dev-u1a'],
          });
          assert.equal(
            refused.outcome,
            'forbidden',
            `${actor}: ${JSON.stringify(refused)}`,
          );
          assert.deepEqual(
            await jobCounts(actor),
            { jobs: 0 },
            'A refused caller writes no job row.',
          );
        }
      },
    );

    await check(
      'P2b a device admin scoped to the export devices starts a device-export job and an admin outside the scope is refused',
      async () => {
        // The lead's condition on the 046 replacement of `cc.create_job`: the 043 OU-scoped
        // coverage rule still admits a scoped device admin and refuses a caller with no coverage
        // for `devices:export`.
        const person = await scopedPerson('P2b person', [
          [['devices:read', 'devices:bulk-actions', 'devices:export'], [U1]],
        ]);
        const elsewhere = await principal('P2b elsewhere');
        for (const action of [
          'devices:read',
          'devices:bulk-actions',
          'devices:export',
        ])
          await grant(elsewhere, action, {
            kind: 'district',
            customerId: 'C0s1b8-elsewhere',
          });
        const outsider = await principal('P2b outsider');
        const created = await createNewExport({
          actor: person,
          version: (await versionOf(person)).permission_version,
          devices: ['s1b8-dev-u1b', 's1b8-dev-u1a'],
        });
        assert.equal(created.outcome, 'created', JSON.stringify(created));
        jobs.push(created.receipt.jobId);
        assert.equal(created.receipt.status, 'accepted');
        assert.equal(created.receipt.rows, 2);
        assert.equal(created.receipt.omittedCount, 0);
        assert.deepEqual(
          created.devices,
          ['s1b8-dev-u1b', 's1b8-dev-u1a'],
          'The kept list stays in grid order.',
        );
        assert.deepEqual(
          (
            await sql(
              'SELECT kind,scope_kind,type,status,target_count FROM cc.jobs WHERE job_id=$1',
              [created.receipt.jobId],
            )
          ).rows[0],
          {
            kind: 'device-export',
            scope_kind: 'rows',
            type: 'deviceExport',
            status: 'accepted',
            target_count: 2,
          },
        );
        for (const actor of [elsewhere, outsider]) {
          const refused = await createNewExport({
            actor,
            version: (await versionOf(actor)).permission_version,
            devices: ['s1b8-dev-u1a'],
          });
          assert.equal(
            refused.outcome,
            'forbidden',
            `${actor}: ${JSON.stringify(refused)}`,
          );
          assert.equal(
            (
              await sql(
                'SELECT count(*)::integer AS rows FROM cc.jobs WHERE requested_by=$1',
                [actor],
              )
            ).rows[0].rows,
            0,
            'A refused caller writes no job row.',
          );
        }
      },
    );

    await check(
      'P3 the export scope keeps the read scope inside the export scope and counts the rest',
      async () => {
        // Preconditions: read on U1 and U2 through one assignment, the three actions on U1 through
        // another. Both assignments are on one person.
        const person = await scopedPerson('P3', [
          [['devices:read'], [U1, U2]],
          [['devices:bulk-actions', 'devices:export'], [U1]],
        ]);
        const version = (await versionOf(person)).permission_version;
        const created = await createExport({
          actor: person,
          version,
          devices: [
            's1b8-dev-u2a',
            's1b8-dev-u1a',
            's1b8-dev-u2b',
            's1b8-dev-u1b',
          ],
        });
        assert.equal(created.outcome, 'created', JSON.stringify(created));
        jobs.push(created.receipt.jobId);
        assert.deepEqual(
          created.devices,
          ['s1b8-dev-u1a', 's1b8-dev-u1b'],
          'The kept list holds the U1 devices in input order.',
        );
        assert.equal(created.receipt.rows, 2);
        assert.equal(
          (await jobHeader(created.receipt.jobId)).target_count,
          2,
          'target_count equals the kept count.',
        );
        assert.equal(
          created.receipt.omittedCount,
          2,
          'The U2 count is left out.',
        );
      },
    );

    await check('P4 each scoped action keeps its own paths', async () => {
      // Preconditions: devices:export on U2 and devices:bulk-actions on U1, each through its own
      // assignment, so no unit passes both.
      const person = await scopedPerson('P4', [
        [['devices:export'], [U2]],
        [['devices:bulk-actions'], [U1]],
      ]);
      const version = (await versionOf(person)).permission_version;
      const none = await createExport({
        actor: person,
        version,
        devices: ['s1b8-dev-u1a', 's1b8-dev-u2a'],
      });
      assert.equal(none.outcome, 'created', JSON.stringify(none));
      jobs.push(none.receipt.jobId);
      assert.equal(none.receipt.rows, 0);
      assert.equal(none.receipt.omittedCount, 2);
      assert.deepEqual(none.devices, []);

      // A third assignment adds devices:export on U1, so the U1 device passes every action and the
      // U2 device fails the bulk action alone.
      const role = await createRole(admin, `S1B8 P4 export ${randomUUID()}`, [
        'devices:export',
      ]);
      const collection = await createCollection(
        admin,
        `S1B8 P4 export ${randomUUID()}`,
        [entry(unitId(U1))],
      );
      await createAssignment(admin, person, role, collection);
      const moved = (await versionOf(person)).permission_version;
      const kept = await createExport({
        actor: person,
        version: moved,
        devices: ['s1b8-dev-u2a', 's1b8-dev-u1a'],
      });
      assert.equal(kept.outcome, 'created', JSON.stringify(kept));
      jobs.push(kept.receipt.jobId);
      assert.deepEqual(
        kept.devices,
        ['s1b8-dev-u1a'],
        'The U2 device is left out and the U1 device is kept.',
      );
      assert.equal(kept.receipt.rows, 1);
      assert.equal(kept.receipt.omittedCount, 1);
    });

    await check(
      'P5 a child unit outside the collection and a path of another action are left out',
      async () => {
        // Preconditions: the three actions on U1 without Include descendants, read alone on the Lab
        // unit, and a second principal whose scope holds the root path.
        const person = await scopedPersonWithOwnCollections('P5', [
          [
            ['devices:read', 'devices:bulk-actions', 'devices:export'],
            [entry('s1b8-smith')],
          ],
          [['devices:read'], [entry('s1b8-lab')]],
        ]);
        const other = await scopedPerson('P5 other', [
          [
            ['devices:read', 'devices:bulk-actions', 'devices:export'],
            ['s1b8-root'],
          ],
        ]);
        assert.ok(other);
        const version = (await versionOf(person)).permission_version;
        const created = await createExport({
          actor: person,
          version,
          devices: ['s1b8-dev-lab', 's1b8-dev-root', 's1b8-dev-u1a'],
        });
        assert.equal(created.outcome, 'created', JSON.stringify(created));
        jobs.push(created.receipt.jobId);
        assert.deepEqual(
          created.devices,
          ['s1b8-dev-u1a'],
          'The child unit and the other principal path are left out.',
        );
        assert.equal(created.receipt.rows, 1);
        assert.equal(created.receipt.omittedCount, 2);
      },
    );

    await check(
      'P6 the count is computed inside the read scope and never names a device of it',
      async () => {
        // Preconditions: read on U1 and U2, the three actions on U1, and one U3 device outside the
        // read scope. The real controller runs the real AuthService, DevicesService, and
        // DeviceExports over the runtime role, so the route boundary is the object under test (R1).
        const tabId = randomUUID();
        const picker = await scopedPerson('P6', [
          [['devices:read'], [U1, U2]],
          [['devices:bulk-actions', 'devices:export'], [U1]],
        ]);
        const version = (await versionOf(picker)).permission_version;
        const cacheKey = loaded.selectionStorageKey(
          loaded.deviceDescriptor,
          picker,
          { gridId: 'devices', tabId },
        );
        const cacheState = { value: null };
        const cache = {
          async get(key) {
            assert.equal(
              key,
              cacheKey,
              'The service reads its own selection key.',
            );
            return cacheState.value;
          },
        };
        const database = {
          connection: {
            query: (text, values) =>
              runtime
                .query(text, values ?? [])
                .then((result) => ({ rows: result.rows })),
          },
          transaction: async (run) => {
            const client = await connect('cc-app', 'cc-app');
            try {
              await client.query('BEGIN');
              const value = await run(client);
              await client.query('COMMIT');
              return value;
            } catch (error) {
              await client.query('ROLLBACK').catch(() => undefined);
              throw error;
            } finally {
              await close(client);
            }
          },
        };
        const starts = [];
        const exportsService = new loaded.DeviceExports(
          database,
          cache,
          {
            async openRead() {
              throw new Error('no job file read');
            },
            async readJson() {
              throw new Error('no job file read');
            },
            async exists() {
              return false;
            },
            async size() {
              return 0;
            },
          },
          {
            async launch(creation, input) {
              starts.push(input);
              return {
                jobId: creation.jobId,
                displayId: creation.displayId,
                kestraExecutionId: randomUUID(),
              };
            },
          },
          {
            async sheetExportSubject() {
              throw new Error('no Google call');
            },
          },
        );
        const devicesService = new loaded.DevicesService(
          database,
          {
            async startEntitySync() {
              return randomUUID();
            },
          },
          cache,
        );
        // The real session carries the three coverage answers computed by the SQL function, so the
        // real controller authorizes through the real AuthService and the real audit path.
        const assetCoverage = [];
        for (const action of [
          'devices:read',
          'devices:bulk-actions',
          'devices:export',
        ]) {
          const coverage = (
            await sql('SELECT cc.asset_coverage($1,$2,$3) AS result', [
              picker,
              version,
              action,
            ])
          ).rows[0].result;
          assert.equal(coverage, 'scoped', `${action} coverage: ${coverage}`);
          assetCoverage.push({ action, coverage });
        }
        const session = {
          identity: {
            id: picker,
            displayName: 'S1B8 picker',
            permissions: [],
            permissionVersion: version,
            grants: [],
            assetCoverage,
            preferences: {},
          },
          expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          csrfToken: 'a'.repeat(64),
        };
        const appDatabase = new loaded.DatabaseService({
          deployment: undefined,
        });
        appDatabase.pool = {
          query: (text, values) => runtime.query(text, values),
        };
        const authService = new loaded.AuthService(
          { deployment: { phase: 3 } },
          appDatabase,
          {},
          {},
          {},
        );
        const controller = new loaded.DeviceExportsController(
          devicesService,
          exportsService,
          authService,
        );
        // The fixture is inside a scoped read, so a FULL_ACCESS mutation at the controller call
        // widens this selection and fails the counts below.
        const scope = await devicesService.readScope(session);
        assert.equal(scope?.coverage, 'scoped', JSON.stringify(scope));
        const runExport = async (state) => {
          cacheState.value = JSON.stringify({
            ...state,
            changedAt: new Date().toISOString(),
          });
          const receipt = await controller.create(
            { session, correlationId: randomUUID(), headers: {} },
            {
              gridId: 'devices',
              tabId,
              purpose: 'edit',
              format: 'csv',
              sort: { field: 'serialNumber', direction: 'asc' },
              columns: [],
            },
          );
          jobs.push(receipt.jobId);
          return receipt;
        };

        // An explicit selection of U1, U2, and U3 devices: U3 is outside the read scope, so it is
        // never a target and never counted.
        const explicit = await runExport({
          terms: [],
          groups: [],
          additions: [
            's1b8-dev-u1a',
            's1b8-dev-u2a',
            's1b8-dev-u3a',
            's1b8-dev-u2b',
          ],
          exceptions: [],
        });
        const explicitTargets = starts.at(-1).data.devices;
        assert.deepEqual(explicitTargets, [{ 's1b8-dev-u1a': {} }]);
        assert.equal(explicit.rows, 1);
        assert.equal(
          explicit.omittedCount,
          2,
          'The two U2 devices are counted and the U3 device is not.',
        );

        // A select-all selection reads the same read scope, so the split is the same.
        const everything = await runExport({
          terms: [[]],
          groups: [],
          additions: [],
          exceptions: [],
        });
        const allTargets = starts.at(-1).data.devices;
        assert.deepEqual(
          allTargets.map((item) => Object.keys(item)[0]).sort(),
          ['s1b8-dev-u1a', 's1b8-dev-u1b'],
        );
        assert.equal(everything.rows, 2);
        assert.equal(
          everything.omittedCount,
          2,
          'The select-all export counts the U2 devices and no other device.',
        );
        assert.equal(
          allTargets.some((item) => 's1b8-dev-u3a' in item),
          false,
          'A device outside the read scope is never a target.',
        );
        assert.equal(starts.length, 2, 'Each export starts one flow run.');
      },
    );

    await check(
      'P7 an input wholly outside the export scope creates the job with no target',
      async () => {
        // Preconditions: the three actions on U1, and an input of U2 and U3 devices.
        const person = await scopedPerson('P7', [
          [['devices:read', 'devices:bulk-actions', 'devices:export'], [U1]],
        ]);
        const version = (await versionOf(person)).permission_version;
        const created = await createExport({
          actor: person,
          version,
          devices: ['s1b8-dev-u2a', 's1b8-dev-u3a'],
        });
        assert.equal(created.outcome, 'created', JSON.stringify(created));
        jobs.push(created.receipt.jobId);
        assert.deepEqual(created.devices, []);
        assert.equal(created.receipt.rows, 0);
        assert.equal(
          created.receipt.omittedCount,
          2,
          'The omitted count equals the input count.',
        );
        assert.equal((await jobHeader(created.receipt.jobId)).target_count, 0);
      },
    );

    await check(
      'P7b a device move that commits while the export create waits gives one consistent answer',
      async () => {
        const person = await scopedPerson('P7b', [
          [['devices:read', 'devices:bulk-actions', 'devices:export'], [U1]],
        ]);
        const version = (await versionOf(person)).permission_version;
        const holder = await connect('cc-migrator');
        const waiter = await connect('cc-app');
        let pending = null;
        try {
          const holderPid = (
            await holder.query('SELECT pg_backend_pid() AS pid')
          ).rows[0].pid;
          const waiterPid = (
            await waiter.query('SELECT pg_backend_pid() AS pid')
          ).rows[0].pid;
          await holder.query('BEGIN');
          await holder.query(
            'UPDATE cc.devices SET org_unit_path=$1 WHERE customer_id=$2 AND device_id=$3',
            [U1, customer, 's1b8-dev-u2b'],
          );
          await holder.query(
            'SELECT observation FROM cc.google_connection WHERE singleton FOR UPDATE',
          );
          pending = settle(
            answer(waiter, createSql, [
              person,
              version,
              customer,
              randomUUID(),
              'edit',
              'csv',
              'serialNumber',
              'asc',
              [],
              JSON.stringify(['s1b8-dev-u2b']),
              randomUUID(),
              null,
              null,
            ]),
          );
          await waitForBlock(waiterPid, holderPid);
          await holder.query('COMMIT');
          const settled = await pending;
          pending = null;
          assert.equal(settled.error, null, String(settled.error));
          assert.equal(settled.value.outcome, 'created');
          jobs.push(settled.value.receipt.jobId);
          assert.deepEqual(settled.value.devices, ['s1b8-dev-u2b']);
          assert.deepEqual(settled.value.recorded, {
            's1b8-dev-u2b': {
              orgUnitPath: U1,
              serialNumber: 'SN-s1b8-dev-u2b',
            },
          });
          assert.deepEqual(
            (await jobHeader(settled.value.receipt.jobId))
              .target_org_unit_paths,
            [U1],
          );
        } finally {
          await pending?.catch(() => undefined);
          await holder.query('ROLLBACK').catch(() => undefined);
          await Promise.allSettled([holder.end(), waiter.end()]);
          await sql(
            'UPDATE cc.devices SET org_unit_path=$1 WHERE customer_id=$2 AND device_id=$3',
            [U2, customer, 's1b8-dev-u2b'],
          );
        }
      },
    );

    await check('P8 the coverage check runs after the last lock', async () => {
      // Preconditions: two people with the three actions on U1, and an administrator who holds the
      // platform manage action. The first session deletes one assignment and holds its locks.
      const actor = await scopedPerson('P8 actor', [
        [['devices:read', 'devices:bulk-actions', 'devices:export'], [U1]],
      ]);
      const bystander = await scopedPerson('P8 bystander', [
        [['devices:read', 'devices:bulk-actions', 'devices:export'], [U1]],
      ]);
      const adminVersion = (await versionOf(admin)).permission_version;
      const actorAssignment = (
        await sql(
          'SELECT assignment_id FROM cc.access_assignments WHERE principal_id=$1',
          [actor],
        )
      ).rows[0].assignment_id;
      const bystanderAssignment = (
        await sql(
          'SELECT assignment_id FROM cc.access_assignments WHERE principal_id=$1',
          [bystander],
        )
      ).rows[0].assignment_id;
      assert.ok(bystanderAssignment);
      const holder = await connect('cc-migrator', 'cc-app');
      const waiter = await connect('cc-migrator', 'cc-app');
      let pending = null;
      try {
        const holderPid = (await holder.query('SELECT pg_backend_pid() AS pid'))
          .rows[0].pid;
        const waiterPid = (await waiter.query('SELECT pg_backend_pid() AS pid'))
          .rows[0].pid;
        await holder.query('BEGIN');
        await holder.query(
          'SELECT cc.delete_access_assignment($1,$2,$3,$4) AS result',
          [admin, adminVersion, actorAssignment, randomUUID()],
        );
        pending = settle(
          answer(waiter, createSql, [
            actor,
            (await versionOf(actor)).permission_version,
            customer,
            randomUUID(),
            'edit',
            'csv',
            'serialNumber',
            'asc',
            [],
            JSON.stringify(['s1b8-dev-u1a', 's1b8-dev-u1b']),
            randomUUID(),
            null,
            null,
          ]),
        );
        await waitForBlock(waiterPid, holderPid);
        await holder.query('COMMIT');
        const settled = await pending;
        pending = null;
        assert.equal(
          settled.error,
          null,
          `The create answers after the commit: ${settled.error?.message}`,
        );
        assert.equal(
          settled.value.outcome,
          'forbidden',
          'A deleted assignment answers forbidden.',
        );
        assert.deepEqual(
          await jobCounts(actor),
          { jobs: 0 },
          'The refused create writes no job row.',
        );
      } finally {
        await pending?.catch(() => undefined);
        await holder.query('ROLLBACK').catch(() => undefined);
        await Promise.allSettled([holder.end(), waiter.end()]);
      }

      // Control: the holder deletes another principal's assignment, so the create keeps every
      // device of the full kept list.
      const keeper = await scopedPerson('P8 keeper', [
        [['devices:read', 'devices:bulk-actions', 'devices:export'], [U1]],
      ]);
      const before = (await versionOf(keeper)).permission_version;
      const controlHolder = await connect('cc-migrator', 'cc-app');
      const controlWaiter = await connect('cc-migrator', 'cc-app');
      let controlPending = null;
      try {
        const holderPid = (
          await controlHolder.query('SELECT pg_backend_pid() AS pid')
        ).rows[0].pid;
        const waiterPid = (
          await controlWaiter.query('SELECT pg_backend_pid() AS pid')
        ).rows[0].pid;
        await controlHolder.query('BEGIN');
        await controlHolder.query(
          'SELECT cc.delete_access_assignment($1,$2,$3,$4) AS result',
          [admin, adminVersion, bystanderAssignment, randomUUID()],
        );
        const pending = settle(
          answer(controlWaiter, createSql, [
            keeper,
            before,
            customer,
            randomUUID(),
            'edit',
            'csv',
            'serialNumber',
            'asc',
            [],
            JSON.stringify(['s1b8-dev-u1a', 's1b8-dev-u1b']),
            randomUUID(),
            null,
            null,
          ]),
        );
        controlPending = pending;
        await waitForBlock(waiterPid, holderPid);
        await controlHolder.query('COMMIT');
        const controlSettled = await pending;
        controlPending = null;
        assert.equal(controlSettled.error, null, String(controlSettled.error));
        assert.equal(controlSettled.value.outcome, 'created');
        jobs.push(controlSettled.value.receipt.jobId);
        assert.equal(controlSettled.value.receipt.rows, 2);
        assert.equal(controlSettled.value.receipt.omittedCount, 0);
      } finally {
        await controlPending?.catch(() => undefined);
        await controlHolder.query('ROLLBACK').catch(() => undefined);
        await Promise.allSettled([controlHolder.end(), controlWaiter.end()]);
      }
    });

    await check(
      'P9 the Sheet credential read answers the envelope of a scoped person',
      async () => {
        // Preconditions: a scoped person with the three actions, one without devices:export, one
        // disabled, one with a stale version, and one with district grants.
        const scoped = await scopedPerson('P9 scoped', [
          [['devices:read', 'devices:bulk-actions', 'devices:export'], [U1]],
        ]);
        const noExport = await scopedPerson('P9 no export', [
          [['devices:read', 'devices:bulk-actions'], [U1]],
        ]);
        const disabled = await principal('P9 disabled', { enabled: false });
        const district = await principal('P9 district');
        for (const action of [
          'devices:read',
          'devices:bulk-actions',
          'devices:export',
        ])
          await grant(district, action, {
            kind: 'district',
            customerId: customer,
          });
        const stored = (
          await sql('SELECT envelope FROM cc.google_credentials WHERE id=$1', [
            connection.credential_id,
          ])
        ).rows[0].envelope;
        const read = async (actor, version) =>
          answer(runtime, credentialSql, [
            actor,
            version,
            customer,
            generation,
          ]);

        const claim = await read(
          scoped,
          (await versionOf(scoped)).permission_version,
        );
        assert.deepEqual(claim, {
          customerId: customer,
          generation,
          credentialId: connection.credential_id,
          envelope: stored,
        });
        assert.deepEqual(
          await read(district, (await versionOf(district)).permission_version),
          claim,
          'District grants pass as at the base.',
        );
        for (const [actor, version] of [
          [noExport, (await versionOf(noExport)).permission_version],
          [disabled, (await versionOf(disabled)).permission_version],
        ])
          await rejects(read(actor, version), {
            code: '42501',
            message: 'Export devices requires permission.',
          });
        await rejects(
          read(scoped, (await versionOf(scoped)).permission_version + 1),
          { code: '42501', message: 'Export devices requires permission.' },
        );
      },
    );

    await check(
      'P10 a database with no connection row answers connection-changed',
      async () => {
        const scratch = await openScratch();
        try {
          const actor = randomUUID();
          await scratch.migrator.query(
            'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$3)',
            [actor, issuer, randomUUID()],
          );
          const refused = await answer(scratch.runtime, createSql, [
            actor,
            1,
            'C0s1b8noconnection',
            randomUUID(),
            'edit',
            'csv',
            'serialNumber',
            'asc',
            [],
            JSON.stringify(['s1b8-dev-u1a']),
            randomUUID(),
            null,
            null,
          ]);
          assert.equal(refused.outcome, 'connection-changed');
        } finally {
          await closeScratch(scratch);
        }
      },
    );
  } finally {
    // The targets and the detail rows follow their job through ON DELETE CASCADE.
    for (const job of jobs)
      await clearJobs(sql, 'job_id=$1', [job]).catch(() => undefined);
    await clearAccessRows(
      sql,
      { principals, roles, collections, assignments },
      { ignoreErrors: true },
    );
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
    await sql(
      'DELETE FROM cc.devices WHERE customer_id=$1 AND device_id LIKE $2',
      [customer, 's1b8-%'],
    ).catch(() => undefined);
    await sql('DELETE FROM cc.org_units WHERE customer_id=$1', [
      customer,
    ]).catch(() => undefined);
    await sql('DELETE FROM cc.org_unit_hierarchy WHERE customer_id=$1', [
      customer,
    ]).catch(() => undefined);
    if (savedDeviceState)
      await sql(
        'UPDATE cc.device_sync_state SET telemetry_failure=$2,telemetry_failure_requested_by=$3 WHERE customer_id=$1',
        [
          customer,
          savedDeviceState.telemetry_failure,
          savedDeviceState.telemetry_failure_requested_by,
        ],
      ).catch(() => undefined);
    else
      await sql('DELETE FROM cc.device_sync_state WHERE customer_id=$1', [
        customer,
      ]).catch(() => undefined);
    if (!savedUserState)
      await sql('DELETE FROM cc.user_sync_state WHERE customer_id=$1', [
        customer,
      ]).catch(() => undefined);
    if (createdConnection) {
      await sql('DELETE FROM cc.user_sync_state WHERE customer_id=$1', [
        customer,
      ]);
      await sql('DELETE FROM cc.device_sync_state WHERE customer_id=$1', [
        customer,
      ]);
      await sql('DELETE FROM cc.google_connection WHERE singleton');
      await sql('DELETE FROM cc.google_credentials WHERE id=$1', [
        createdConnection.credential,
      ]);
    }
    // One parameter, referenced as $1: an unreferenced $1 leaves PostgreSQL unable to infer the
    // type (42P18), and the active flag would stay on.
    if (savedConnection)
      await sql('UPDATE cc.google_connection SET active=$1 WHERE singleton', [
        savedConnection.active,
      ]);
    // The last statement of the existing finally, so the fixture database is dropped on the pass
    // path and on the failure path alike.
    await closeFixture();
  }

  // P11: every qualification row of the seven shared tables reads back unchanged. The suite used
  // only its own database, so any difference is a leak of the shared fixture (R2).
  const sharedAfter = await sharedSnapshot();
  if (JSON.stringify(sharedAfter) === JSON.stringify(savedShared))
    results.push('P11 the qualification database is unchanged: pass');
  else {
    failures.push('P11 the qualification database is unchanged');
    results.push(
      'P11 the qualification database is unchanged: FAIL a shared row changed',
    );
  }
  process.stderr.write(`check ${results.at(-1)}\n`);

  if (failures.length) throw new Error(`export scope: ${failures.join(' | ')}`);
  return results;
}
