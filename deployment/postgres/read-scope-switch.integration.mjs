import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { transformSync } from 'esbuild';
import pg from 'pg';
import { NotFoundException } from '@nestjs/common';
import {
  deviceDrillThroughSchema,
  deviceFleetStatusLink,
  deviceQuerySchema,
  entityKey,
  expandDeviceDrillThrough,
  expandUserDrillThrough,
  userDrillThroughSchema,
  userFleetStatusLink,
  userQuerySchema,
} from '@campus/application-contracts';
import 'reflect-metadata';
import { migrate } from './index.mjs';
import { clearAccessRows } from './access-cleanup.mjs';
import { clearJobs } from './job-cleanup.mjs';

// The suite drives the real services and the real query builders. The API sources use Nest
// decorators, so this suite loads them the way entity-read-scope.integration.mjs does.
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
  const users = await module('api/src/app/users/users.service.ts');
  const deviceQuery = await module('api/src/app/devices/device-query.ts');
  const userQuery = await module('api/src/app/users/user-query.ts');
  const sql = await module('api/src/app/entity-kit/entity-sql.ts');
  return {
    DevicesService: devices.DevicesService,
    UsersService: users.UsersService,
    deviceDescriptor: deviceQuery.deviceDescriptor,
    userDescriptor: userQuery.userDescriptor,
    entityPageSql: sql.entityPageSql,
    entityInventorySql: sql.entityInventorySql,
  };
};

/** The fixture tree of this suite. Every path, ID, and name is an example value. */
const UNITS = [
  {
    orgUnitId: 's1b7-root',
    name: 'example.org',
    orgUnitPath: '/',
    parentOrgUnitId: null,
  },
  {
    orgUnitId: 's1b7-district',
    name: 'District Office',
    orgUnitPath: '/District Office',
    parentOrgUnitId: 's1b7-root',
  },
  {
    orgUnitId: 's1b7-schools',
    name: 'Schools',
    orgUnitPath: '/Schools',
    parentOrgUnitId: 's1b7-root',
  },
  {
    orgUnitId: 's1b7-smith',
    name: 'Smith',
    orgUnitPath: '/Schools/Smith',
    parentOrgUnitId: 's1b7-schools',
  },
  {
    orgUnitId: 's1b7-students',
    name: 'Students',
    orgUnitPath: '/Schools/Smith/Students',
    parentOrgUnitId: 's1b7-smith',
  },
  {
    orgUnitId: 's1b7-staff',
    name: 'Staff',
    orgUnitPath: '/Schools/Smith/Staff',
    parentOrgUnitId: 's1b7-smith',
  },
  {
    orgUnitId: 's1b7-jones',
    name: 'Jones',
    orgUnitPath: '/Schools/Jones',
    parentOrgUnitId: 's1b7-schools',
  },
];

/**
 * The read scope switch of S1 design 3.1 to 3.3, 3.6, and 3.7: the gate, the refusals, the
 * domain answer, the refresh ID filter, the three other gates, the holder counts, the detail
 * read, the Fleet Status links, and the scoped route reads. Every check states its
 * preconditions first. The suite deletes every row that it adds and restores every row that it
 * changes.
 */
export async function qualifyReadScopeSwitch({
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
  const roles = [];
  const collections = [];
  const assignments = [];
  const correlations = [];
  const jobs = [];
  const categories = [];
  const quote = (name) => `"${String(name).replaceAll('"', '""')}"`;
  const sql = (text, values = []) => migrator.query(text, values);
  // The suite alone runs after the migrations and no other suite. It takes the connection of the
  // run, and creates one example connection when the run holds none (S1 design 3.1).
  let createdConnection = null;
  if (!connection) {
    const customerId = 'C0s1b7fixture';
    const credential = randomUUID();
    const confirmer = randomUUID();
    await sql(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
      [confirmer, issuer, `s1b7-fixture-${randomUUID()}`, 'S1B7 fixture'],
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
      if (expected.detail && error.detail !== expected.detail)
        throw new Error(`detail ${error.detail} instead of ${expected.detail}`);
      if (expected.noDetail && error.detail !== undefined)
        throw new Error(`detail ${error.detail} instead of none`);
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

  const savedConnection = (
    await sql('SELECT * FROM cc.google_connection WHERE singleton')
  ).rows[0];

  /** One migrated database with no connection row, for the pre-connection answer. */
  const openScratch = async () => {
    const parameters = migrator.connectionParameters;
    const name = `cc-s1b7-${randomUUID()}`;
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
    return { admin, migrator: scratchMigrator, runtime: scratchRuntime, name };
  };
  const closeScratch = async (scratch) => {
    await scratch.runtime.end().catch(() => undefined);
    await scratch.migrator.end().catch(() => undefined);
    await scratch.admin
      .query(`DROP DATABASE IF EXISTS ${quote(scratch.name)} WITH (FORCE)`)
      .catch(() => undefined);
    await scratch.admin.end().catch(() => undefined);
  };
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
  const savedCategories = (
    await sql(
      'SELECT * FROM cc.user_attribute_categories WHERE customer_id=$1',
      [customer],
    )
  ).rows;
  await sql('UPDATE cc.google_connection SET active=true');

  const principal = async (label, { enabled = true } = {}) => {
    const id = randomUUID();
    await sql(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled) VALUES($1,$2,$3,$4,$5)',
      [id, issuer, `s1b7-${label}-${randomUUID()}`, `S1B7 ${label}`, enabled],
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
  const createRole = (actor, name, permissions, correlation) =>
    saveCall('create_access_role', [
      actor,
      1,
      name,
      permissions,
      correlation,
    ]).then((saved) => {
      roles.push(saved.role.roleId);
      return saved.role.roleId;
    });
  const createCollection = (actor, name, entries, correlation) =>
    saveCall('create_org_unit_collection', [
      actor,
      1,
      name,
      JSON.stringify(entries),
      correlation,
    ]).then((saved) => {
      collections.push(saved.collection.collectionId);
      return saved.collection.collectionId;
    });
  const createAssignment = (
    actor,
    principalId,
    roleId,
    collectionId,
    correlation,
  ) =>
    saveCall('create_access_assignment', [
      actor,
      1,
      principalId,
      roleId,
      collectionId,
      correlation,
    ]).then((saved) => {
      assignments.push(saved.assignment.assignmentId);
      return saved.assignment.assignmentId;
    });
  const entry = (orgUnitId, includeDescendants = false) => ({
    orgUnitId,
    includeDescendants,
  });
  const readScope = async (actor, version, type) =>
    (
      await runtime.query('SELECT * FROM cc.entity_read_scope($1,$2,$3)', [
        actor,
        version,
        type,
      ])
    ).rows[0];
  const scopePaths = async (principalId, action) =>
    (
      await sql(
        'SELECT org_unit_path FROM cc.access_scope_paths WHERE principal_id=$1 AND action=$2 ORDER BY org_unit_path',
        [principalId, action],
      )
    ).rows.map((row) => row.org_unit_path);
  const device = async (id, path, fields = {}) => {
    const stamp = (value) =>
      value === 'now' ? 'clock_timestamp()' : (value ?? 'NULL');
    await sql(
      `INSERT INTO cc.devices(customer_id,device_id,serial_number,model,org_unit_path,last_contact,
        auto_update_through,status,battery_status,battery_health,battery_reported_at,last_entity_sync,removed_at)
        VALUES($1,$2,$3,$4,$5,${stamp(fields.lastContact)},${fields.autoUpdateThrough ?? 'NULL'},$6,$7,$8,${fields.batteryStatus === 'reported' ? 'clock_timestamp()' : 'NULL'},${stamp(fields.lastEntitySync ?? 'now')},${stamp(fields.removedAt)})`,
      [
        customer,
        id,
        `SN-${id}`,
        fields.model ?? 'Chromebook',
        path,
        fields.status ?? 'ACTIVE',
        fields.batteryStatus ?? 'no-report',
        fields.batteryHealth ?? null,
      ],
    );
  };
  const user = async (id, path, fields = {}) => {
    const stamp = (value) =>
      value === 'now' ? 'clock_timestamp()' : (value ?? 'NULL');
    await sql(
      `INSERT INTO cc.users(customer_id,user_id,primary_email,org_unit_path,full_name,suspended,
        archived,two_step_enrolled,is_admin,last_entity_sync,removed_at,custom_schemas)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,${stamp(fields.lastEntitySync ?? 'now')},${stamp(fields.removedAt)},$10)`,
      [
        customer,
        id,
        `${id}@example.org`,
        path,
        fields.fullName ?? `S1B7 ${id}`,
        fields.suspended ?? false,
        fields.archived ?? false,
        fields.twoStep ?? true,
        fields.isAdmin ?? false,
        JSON.stringify(fields.schemas ?? {}),
      ],
    );
  };

  try {
    const loaded = await load();
    const correlation = () => {
      const id = randomUUID();
      correlations.push(id);
      return id;
    };

    // The fixture tree through the publish function, and every role, collection, and assignment
    // through the S1 save functions of 039 Section 12 (scope item 12).
    const admin = await platformAdmin('admin');
    await publish(UNITS, admin);

    const assetRole = (
      await sql(
        "SELECT role_id FROM cc.access_roles WHERE builtin='asset-super-admin'",
      )
    ).rows[0].role_id;
    const assetAdmin = await principal('asset-admin');
    await createAssignment(admin, assetAdmin, assetRole, null, correlation());

    const techRole = await createRole(
      admin,
      'S1B7 technician',
      ['devices:read', 'users:read'],
      correlation(),
    );
    const smithCollection = await createCollection(
      admin,
      'S1B7 Smith tree',
      [entry('s1b7-smith', true)],
      correlation(),
    );
    const tech = await principal('technician');
    await createAssignment(
      admin,
      tech,
      techRole,
      smithCollection,
      correlation(),
    );

    const usersRole = await createRole(
      admin,
      'S1B7 users reader',
      ['users:read'],
      correlation(),
    );
    const usersOnly = await principal('users-only');
    await createAssignment(
      admin,
      usersOnly,
      usersRole,
      smithCollection,
      correlation(),
    );
    const devicesRole = await createRole(
      admin,
      'S1B7 devices reader',
      ['devices:read'],
      correlation(),
    );
    const devicesOnly = await principal('devices-only');
    await createAssignment(
      admin,
      devicesOnly,
      devicesRole,
      smithCollection,
      correlation(),
    );
    const jobsRole = await createRole(
      admin,
      'S1B7 jobs reader',
      ['jobs:read'],
      correlation(),
    );
    const jobsReader = await principal('jobs-reader');
    await createAssignment(
      admin,
      jobsReader,
      jobsRole,
      smithCollection,
      correlation(),
    );
    const rootRole = await createRole(
      admin,
      'S1B7 root reader',
      ['devices:read', 'users:read'],
      correlation(),
    );
    const rootCollection = await createCollection(
      admin,
      'S1B7 whole domain',
      [entry('s1b7-root', true)],
      correlation(),
    );
    const rootReader = await principal('root-reader');
    await createAssignment(
      admin,
      rootReader,
      rootRole,
      rootCollection,
      correlation(),
    );
    // One reader with a different path for each read action (S1 design 3.1 row 4):
    // devices:read on the Smith tree and users:read on the Jones tree.
    const splitDevicesRole = await createRole(
      admin,
      'S1B7 split devices reader',
      ['devices:read'],
      correlation(),
    );
    const splitUsersRole = await createRole(
      admin,
      'S1B7 split users reader',
      ['users:read'],
      correlation(),
    );
    const jonesCollection = await createCollection(
      admin,
      'S1B7 Jones tree',
      [entry('s1b7-jones', true)],
      correlation(),
    );
    const split = await principal('split-reader');
    await createAssignment(
      admin,
      split,
      splitDevicesRole,
      smithCollection,
      correlation(),
    );
    await createAssignment(
      admin,
      split,
      splitUsersRole,
      jonesCollection,
      correlation(),
    );

    const usersOnlyGrant = await principal('users-grant');
    await grant(usersOnlyGrant, 'users:read');
    const noGrant = await principal('no-grant');
    const stale = await principal('stale');
    await grant(stale, 'devices:read');
    const disabled = await principal('disabled', { enabled: false });
    await grant(disabled, 'devices:read');

    const versionById = new Map();
    for (const actor of [
      tech,
      usersOnly,
      devicesOnly,
      jobsReader,
      rootReader,
      split,
      assetAdmin,
    ])
      versionById.set(actor, (await versionOf(actor)).permission_version);
    const ver = (id) => versionById.get(id) ?? 1;

    await sql(
      'INSERT INTO cc.device_sync_state(customer_id) VALUES($1) ON CONFLICT(customer_id) DO NOTHING',
      [customer],
    );
    await sql(
      'INSERT INTO cc.user_sync_state(customer_id) VALUES($1) ON CONFLICT(customer_id) DO NOTHING',
      [customer],
    );

    const fresh = 'clock_timestamp()';
    const old = "clock_timestamp()-interval '400 days'";
    await device('s1b7-dev-smith', '/Schools/Smith', {
      lastContact: 'now',
      autoUpdateThrough: 'clock_timestamp()::date+365',
      status: 'ACTIVE',
      batteryStatus: 'reported',
      batteryHealth: 'normal',
      lastEntitySync: fresh,
    });
    await device('s1b7-dev-students', '/Schools/Smith/Students', {
      status: 'DISABLED',
      lastEntitySync: fresh,
    });
    await device('s1b7-dev-jones', '/Schools/Jones', {
      lastContact: "clock_timestamp()-interval '40 days'",
      status: 'ACTIVE',
      batteryStatus: 'reported',
      batteryHealth: 'replace-soon',
      autoUpdateThrough: 'clock_timestamp()::date-1',
      lastEntitySync: old,
    });
    await device('s1b7-dev-root', '/', {
      status: 'ACTIVE',
      lastEntitySync: old,
    });
    await device('s1b7-dev-removed', '/Schools/Smith', {
      status: 'ACTIVE',
      lastEntitySync: fresh,
      removedAt: 'now',
    });
    await user('s1b7-user-smith', '/Schools/Smith', {
      fullName: 'Ada Smith',
      isAdmin: true,
      twoStep: false,
      lastEntitySync: fresh,
      schemas: { StudentInfo: { GradeLevel: '7' } },
    });
    await user('s1b7-user-students', '/Schools/Smith/Students', {
      fullName: 'Ben Student',
      suspended: true,
      lastEntitySync: fresh,
      schemas: {
        StudentInfo: { GradeLevel: '' },
        GuardianInfo: { Phone: '555-0100' },
      },
    });
    await user('s1b7-user-jones', '/Schools/Jones', {
      fullName: 'Cara Jones',
      lastEntitySync: old,
      schemas: { StudentInfo: { GradeLevel: '8' } },
    });
    await user('s1b7-user-root', '/', {
      fullName: 'Dan Root',
      lastEntitySync: old,
      schemas: { StudentInfo: { GradeLevel: '9' } },
    });
    await user('s1b7-user-removed', '/Schools/Smith', {
      fullName: 'Eve Removed',
      removedAt: 'now',
      lastEntitySync: fresh,
      schemas: { StudentInfo: { GradeLevel: '6' } },
    });
    categories.push('s1b7-student-info', 's1b7-guardian-info');
    await sql(
      `INSERT INTO cc.user_attribute_categories(customer_id,schema_id,schema_name,display_name,fields,read_at)
        VALUES($1,$2,'StudentInfo','Student Info',$3,clock_timestamp())
        ON CONFLICT(customer_id,schema_name) WHERE removed_at IS NULL DO UPDATE SET
          schema_id=EXCLUDED.schema_id,display_name=EXCLUDED.display_name,
          fields=EXCLUDED.fields,read_at=EXCLUDED.read_at`,
      [
        customer,
        's1b7-student-info',
        JSON.stringify([{ fieldName: 'GradeLevel' }]),
      ],
    );
    await sql(
      `INSERT INTO cc.user_attribute_categories(customer_id,schema_id,schema_name,display_name,fields,read_at)
        VALUES($1,$2,'GuardianInfo','Guardian Info',$3,clock_timestamp())
        ON CONFLICT(customer_id,schema_name) WHERE removed_at IS NULL DO UPDATE SET
          schema_id=EXCLUDED.schema_id,display_name=EXCLUDED.display_name,
          fields=EXCLUDED.fields,read_at=EXCLUDED.read_at`,
      [
        customer,
        's1b7-guardian-info',
        JSON.stringify([{ fieldName: 'Phone' }]),
      ],
    );
    await sql(
      'INSERT INTO cc.user_attribute_category_state(customer_id,read_at) VALUES($1,clock_timestamp()) ON CONFLICT(customer_id) DO UPDATE SET read_at=EXCLUDED.read_at',
      [customer],
    );

    const stored = await versionOf(tech);
    const deviceSync = async (actor, type = 'device') =>
      answer(
        runtime,
        type === 'device'
          ? 'SELECT cc.read_device_sync($1,$2) AS result'
          : 'SELECT cc.read_user_sync($1,$2) AS result',
        [actor, ver(actor)],
      );

    await check(
      'P1 a scoped assignment answers scoped, the stored revision, and no domain coverage',
      async () => {
        const scope = await readScope(tech, ver(tech), 'device');
        assert.deepEqual(scope, {
          customer_id: customer,
          generation,
          coverage: 'scoped',
          scope_revision: stored.scope_revision,
          covers_domain: false,
        });
        assert.deepEqual(await scopePaths(tech, 'devices:read'), [
          '/Schools/Smith',
          '/Schools/Smith/Staff',
          '/Schools/Smith/Students',
        ]);
        const gate = (
          await runtime.query(
            "SELECT customer_id,generation FROM cc.entity_job_reader($1,$2,'device')",
            [tech, ver(tech)],
          )
        ).rows[0];
        assert.equal(gate.customer_id, customer);
        assert.equal(gate.generation, generation);
      },
    );

    await check(
      'P1 an Asset Super Admin answers all and whole-domain coverage',
      async () => {
        const scope = await readScope(assetAdmin, ver(assetAdmin), 'device');
        assert.deepEqual(scope, {
          customer_id: customer,
          generation,
          coverage: 'all',
          scope_revision: (await versionOf(assetAdmin)).scope_revision,
          covers_domain: true,
        });
      },
    );

    await check(
      'P2 the gate refuses no grant, a missing person, a disabled person, and a stale version',
      async () => {
        const phantom = randomUUID();
        const disabledStale = await principal('disabled-stale', {
          enabled: false,
        });
        await rejects(readScope(noGrant, ver(noGrant), 'device'), {
          code: '42501',
          message: 'Device read authority is required.',
          noDetail: true,
        });
        await rejects(readScope(noGrant, ver(noGrant), 'user'), {
          code: '42501',
          message: 'User read authority is required.',
          noDetail: true,
        });
        // A missing person and a disabled person refuse with the gate text before the
        // version check, so a stale version adds no DETAIL (S1 design 3.1 item 3).
        await rejects(readScope(phantom, 1, 'device'), {
          code: '42501',
          message: 'Device read authority is required.',
          noDetail: true,
        });
        await rejects(readScope(phantom, 1, 'user'), {
          code: '42501',
          message: 'User read authority is required.',
          noDetail: true,
        });
        await rejects(readScope(disabled, ver(disabled), 'device'), {
          code: '42501',
          message: 'Device read authority is required.',
          noDetail: true,
        });
        await rejects(
          readScope(disabledStale, ver(disabledStale) + 1, 'device'),
          {
            code: '42501',
            message: 'Device read authority is required.',
            noDetail: true,
          },
        );
        await rejects(
          readScope(disabledStale, ver(disabledStale) + 1, 'user'),
          {
            code: '42501',
            message: 'User read authority is required.',
            noDetail: true,
          },
        );
        // Only an enabled person at another version carries the DETAIL.
        await rejects(readScope(stale, ver(stale) + 1, 'device'), {
          code: '42501',
          message: 'Device read authority is required.',
          detail: 'permission-version',
        });
        await rejects(readScope(tech, ver(tech), 'group'), { code: '22023' });
      },
    );

    await check(
      'P3 users:read alone is refused at the device sync reads, by grant and by assignment',
      async () => {
        for (const actor of [usersOnly, usersOnlyGrant]) {
          const sync = await versionOf(actor);
          await rejects(
            answer(runtime, 'SELECT cc.read_device_sync($1,$2) AS result', [
              actor,
              sync.permission_version,
            ]),
            {
              code: '42501',
              message: 'Device read authority is required.',
            },
          );
        }
      },
    );

    await check(
      'P4 the two full sync starts refuse a scoped person without the root unit',
      async () => {
        const deviceJob = randomUUID();
        const userJob = randomUUID();
        await rejects(
          answer(
            runtime,
            'SELECT cc.create_full_sync_job($1,$2,$3,$4,$5,$6,$7,$8) AS result',
            [
              tech,
              ver(tech),
              customer,
              deviceJob,
              'deviceFullSync',
              'job_execution',
              correlation(),
              null,
            ],
          ),
          {
            code: '42501',
            message: 'Device read authority is required.',
            detail: 'domain-scope-required',
          },
        );
        await rejects(
          answer(
            runtime,
            'SELECT cc.create_full_sync_job($1,$2,$3,$4,$5,$6,$7,$8) AS result',
            [
              tech,
              ver(tech),
              customer,
              userJob,
              'userFullSync',
              'job_execution',
              correlation(),
              null,
            ],
          ),
          {
            code: '42501',
            message: 'User read authority is required.',
            detail: 'domain-scope-required',
          },
        );
      },
    );

    await check(
      'P4 a root collection and coverage all pass the domain gate',
      async () => {
        for (const actor of [rootReader, assetAdmin]) {
          for (const [type, jobId] of [
            ['deviceFullSync', randomUUID()],
            ['userFullSync', randomUUID()],
          ]) {
            const started = await answer(
              runtime,
              'SELECT cc.create_full_sync_job($1,$2,$3,$4,$5,$6,$7,$8) AS result',
              [
                actor,
                ver(actor),
                customer,
                jobId,
                type,
                'job_execution',
                correlation(),
                null,
              ],
            );
            assert.ok(started, 'The full sync start answers a job.');
            await clearJobs(sql, 'job_id=$1', [jobId]);
          }
        }
      },
    );

    // The API refresh path: the scope filter answers the kept IDs in input order and their
    // distinct paths, then the start stores the filtered count and paths in the job header
    // (S1 design 3.1 row 4).
    const refresh = async (actor, type, ids) => {
      const targets = await answer(
        runtime,
        'SELECT cc.sync_job_targets($1,$2,$3,$4,$5) AS result',
        [actor, ver(actor), customer, type, JSON.stringify(ids)],
      );
      const job = randomUUID();
      jobs.push(job);
      await answer(
        runtime,
        'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
        [
          actor,
          ver(actor),
          customer,
          job,
          type === 'device' ? 'deviceSync' : 'userSync',
          'job_execution',
          targets.ids.length,
          targets.paths,
          correlation(),
          null,
          null,
        ],
      );
      return { job, targets };
    };
    const storedHeader = async (job) =>
      (
        await sql(
          'SELECT target_count,target_org_unit_paths FROM cc.jobs WHERE job_id=$1',
          [job],
        )
      ).rows[0];

    await check(
      'P5 the refresh keeps only in-scope IDs in order for both types',
      async () => {
        // The retained IDs are not in lexical order (S1 design 3.1 row 4).
        const input = [
          's1b7-dev-students',
          's1b7-dev-jones',
          's1b7-dev-smith',
          's1b7-dev-root',
        ];
        const devices = await refresh(tech, 'device', input);
        assert.deepEqual(devices.targets.ids, [
          's1b7-dev-students',
          's1b7-dev-smith',
        ]);
        const deviceHeader = await storedHeader(devices.job);
        assert.equal(deviceHeader.target_count, 2);
        assert.deepEqual(deviceHeader.target_org_unit_paths, [
          '/Schools/Smith',
          '/Schools/Smith/Students',
        ]);
        const users = [
          's1b7-user-students',
          's1b7-user-jones',
          's1b7-user-smith',
          's1b7-user-root',
        ];
        const userSync = await refresh(tech, 'user', users);
        assert.deepEqual(userSync.targets.ids, [
          's1b7-user-students',
          's1b7-user-smith',
        ]);
        const userHeader = await storedHeader(userSync.job);
        assert.equal(userHeader.target_count, 2);
        assert.deepEqual(userHeader.target_org_unit_paths, [
          '/Schools/Smith',
          '/Schools/Smith/Students',
        ]);
      },
    );

    await check(
      'P5 the refresh keeps only the IDs on the path of its own read action',
      async () => {
        // The split reader holds devices:read on Smith and users:read on Jones
        // (S1 design 3.1 row 4). Each type keeps the IDs of its own action alone.
        const devices = await refresh(split, 'device', [
          's1b7-dev-jones',
          's1b7-dev-smith',
        ]);
        assert.deepEqual(devices.targets.ids, ['s1b7-dev-smith']);
        assert.equal((await storedHeader(devices.job)).target_count, 1);
        const users = await refresh(split, 'user', [
          's1b7-user-jones',
          's1b7-user-smith',
        ]);
        assert.deepEqual(users.targets.ids, ['s1b7-user-jones']);
        assert.equal((await storedHeader(users.job)).target_count, 1);
      },
    );

    await check(
      'P5 an all-out-of-scope list refuses and coverage all keeps every ID',
      async () => {
        const out = ['s1b7-dev-jones', 's1b7-dev-root'];
        await rejects(refresh(tech, 'device', out), {
          code: '42501',
          message: 'Device read authority is required.',
        });
        const all = ['s1b7-dev-jones', 's1b7-dev-smith', 's1b7-dev-root'];
        const { job, targets } = await refresh(assetAdmin, 'device', all);
        assert.deepEqual(targets.ids, all);
        assert.equal((await storedHeader(job)).target_count, all.length);
      },
    );

    await check(
      'P6 job_reader admits scoped jobs:read and refuses scoped users:read',
      async () => {
        const admitted = (
          await runtime.query('SELECT customer_id FROM cc.job_reader($1,$2)', [
            jobsReader,
            ver(jobsReader),
          ])
        ).rows[0];
        assert.equal(admitted.customer_id, customer);
        await rejects(
          runtime.query('SELECT customer_id FROM cc.job_reader($1,$2)', [
            usersOnly,
            ver(usersOnly),
          ]),
          { code: '42501', message: 'Job read authority is required.' },
        );
      },
    );

    await check(
      'P6 read_google_drive_access admits scoped devices:read, reads setup for a platform administrator and an Asset Super Admin, and refuses a person without coverage before the first connection',
      async () => {
        const answerValue = await answer(
          runtime,
          'SELECT cc.read_google_drive_access($1,$2) AS result',
          [tech, ver(tech)],
        );
        assert.equal(answerValue.customerId, customer);
        await rejects(
          answer(
            runtime,
            'SELECT cc.read_google_drive_access($1,$2) AS result',
            [usersOnly, ver(usersOnly)],
          ),
          { code: '42501', message: 'Device read authority is required.' },
        );
        const scratch = await openScratch();
        try {
          const admin = randomUUID();
          await scratch.migrator.query(
            'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
            [admin, issuer, `s1b7-scratch-${admin}`, 'S1B7 platform admin'],
          );
          await scratch.migrator.query(
            `INSERT INTO cc.application_grants(principal_id,action,scope)
             SELECT $1,action,'{"kind":"platform"}'::jsonb FROM cc.application_actions`,
            [admin],
          );
          const adminSetup = await answer(
            scratch.runtime,
            'SELECT cc.read_google_drive_access($1,$2) AS result',
            [admin, 1],
          );
          assert.equal(
            adminSetup,
            null,
            'A platform administrator reads setup before the first connection.',
          );
          const superAdmin = randomUUID();
          await scratch.migrator.query(
            'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
            [
              superAdmin,
              issuer,
              `s1b7-scratch-${superAdmin}`,
              'S1B7 Asset Super Admin',
            ],
          );
          const superRole = (
            await scratch.migrator.query(
              "SELECT role_id FROM cc.access_roles WHERE builtin='asset-super-admin'",
            )
          ).rows[0].role_id;
          await scratch.migrator.query(
            'INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id) VALUES($1,$2,$3,NULL)',
            [randomUUID(), superAdmin, superRole],
          );
          const superSetup = await answer(
            scratch.runtime,
            'SELECT cc.read_google_drive_access($1,$2) AS result',
            [superAdmin, 1],
          );
          assert.equal(
            superSetup,
            null,
            'An Asset Super Admin reads setup before the first connection.',
          );
          const uncovered = randomUUID();
          await scratch.migrator.query(
            'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
            [uncovered, issuer, `s1b7-scratch-${uncovered}`, 'S1B7 uncovered'],
          );
          await rejects(
            answer(
              scratch.runtime,
              'SELECT cc.read_google_drive_access($1,$2) AS result',
              [uncovered, 1],
            ),
            { code: '42501', message: 'Device read authority is required.' },
          );
        } finally {
          await closeScratch(scratch);
        }
      },
    );

    await check(
      'P6 user_read_credential admits scoped users:read and refuses scoped devices:read',
      async () => {
        const admitted = await answer(
          runtime,
          'SELECT cc.user_read_credential($1,$2,$3,$4) AS result',
          [usersOnly, ver(usersOnly), customer, generation],
        );
        assert.equal(admitted.customerId, customer);
        assert.equal(admitted.generation, generation);
        await rejects(
          answer(
            runtime,
            'SELECT cc.user_read_credential($1,$2,$3,$4) AS result',
            [devicesOnly, ver(devicesOnly), customer, generation],
          ),
          { code: '42501', message: 'User read authority is required.' },
        );
      },
    );

    await check(
      'P7 the scoped holder counts follow users:read and the rest stays global',
      async () => {
        const global = await answer(
          migrator,
          'SELECT cc.user_attribute_categories_projection($1) AS result',
          [customer],
        );
        const whole = await answer(
          migrator,
          'SELECT cc.user_attribute_categories_projection($1,$2,$3) AS result',
          [customer, tech, 'all'],
        );
        assert.deepEqual(whole, global);
        // The runtime reads the scoped answer through the definer function, which selects the
        // coverage of the actor (S1 design 3.7). The overload stays off the runtime grant.
        const scoped = await answer(
          runtime,
          'SELECT cc.read_user_attribute_categories($1,$2) AS result',
          [tech, ver(tech)],
        );
        assert.deepEqual(
          scoped.categories.map((category) => ({
            schemaName: category.schemaName,
            holders: category.holders,
            fields: category.fields,
          })),
          [
            {
              schemaName: 'GuardianInfo',
              holders: 1,
              fields: [{ fieldName: 'Phone', holders: 1 }],
            },
            {
              schemaName: 'StudentInfo',
              holders: 2,
              fields: [{ fieldName: 'GradeLevel', holders: 2 }],
            },
          ],
        );
        assert.deepEqual(scoped.limits, global.limits);
        assert.equal(scoped.observedAt, global.observedAt);
        assert.equal(
          global.categories.find(
            (category) => category.schemaName === 'StudentInfo',
          ).holders,
          4,
        );
        await rejects(
          answer(
            migrator,
            'SELECT cc.user_attribute_categories_projection($1,$2,$3) AS result',
            [customer, tech, 'ou'],
          ),
          { code: '22023' },
        );
      },
    );

    await check(
      'P7 the holder counts follow the users:read path alone',
      async () => {
        // The split reader holds devices:read on Smith and users:read on Jones. Only the
        // Jones users count, so a removed action predicate changes every holder (S1 design 3.7).
        const scoped = await answer(
          runtime,
          'SELECT cc.read_user_attribute_categories($1,$2) AS result',
          [split, ver(split)],
        );
        assert.deepEqual(
          scoped.categories.map((category) => ({
            schemaName: category.schemaName,
            holders: category.holders,
            fields: category.fields,
          })),
          [
            {
              schemaName: 'GuardianInfo',
              holders: 0,
              fields: [{ fieldName: 'Phone', holders: 0 }],
            },
            {
              schemaName: 'StudentInfo',
              holders: 1,
              fields: [{ fieldName: 'GradeLevel', holders: 1 }],
            },
          ],
        );
      },
    );

    await check(
      'S2B7 a scoped schema manager reads whole-domain category holder counts in the list and plan base, while the same person without it and the value preview base stay scoped',
      async () => {
        const managerRole = await createRole(
          admin,
          'S1B7 scoped schema manager',
          ['users:read', 'users:write', 'users:schema-manage'],
          correlation(),
        );
        const readerRole = await createRole(
          admin,
          'S1B7 scoped value reader',
          ['users:read', 'users:write'],
          correlation(),
        );
        const manager = await principal('scoped-schema-manager');
        await createAssignment(
          admin,
          manager,
          managerRole,
          smithCollection,
          correlation(),
        );
        const reader = await principal('scoped-value-reader');
        await createAssignment(
          admin,
          reader,
          readerRole,
          smithCollection,
          correlation(),
        );
        const global = await answer(
          migrator,
          'SELECT cc.user_attribute_categories_projection($1) AS result',
          [customer],
        );
        const holdersOf = (categories) =>
          Object.fromEntries(
            categories.map((category) => [
              category.schemaName,
              [category.holders, category.fields[0].holders],
            ]),
          );
        assert.deepEqual(holdersOf(global.categories), {
          GuardianInfo: [1, 1],
          StudentInfo: [4, 4],
        });
        const managerState = await versionOf(manager);
        const managerList = await answer(
          runtime,
          'SELECT cc.read_user_attribute_categories($1,$2) AS result',
          [manager, managerState.permission_version],
        );
        assert.deepEqual(
          holdersOf(managerList.categories),
          { GuardianInfo: [1, 1], StudentInfo: [4, 4] },
          'A scoped schema manager reads whole-domain list counts.',
        );
        assert.deepEqual(managerList.limits, global.limits);
        const managerPlan = await answer(
          runtime,
          'SELECT cc.read_category_plan_base($1,$2) AS result',
          [manager, managerState.permission_version],
        );
        assert.deepEqual(
          holdersOf(managerPlan.categories),
          { GuardianInfo: [1, 1], StudentInfo: [4, 4] },
          'A scoped schema manager reads whole-domain plan base counts.',
        );
        assert.deepEqual(managerPlan.limits, global.limits);
        assert.equal(managerPlan.customerId, customer);
        const readerState = await versionOf(reader);
        const readerList = await answer(
          runtime,
          'SELECT cc.read_user_attribute_categories($1,$2) AS result',
          [reader, readerState.permission_version],
        );
        assert.deepEqual(
          holdersOf(readerList.categories),
          { GuardianInfo: [1, 1], StudentInfo: [2, 2] },
          'The same scoped person without users:schema-manage keeps scoped list counts.',
        );
        for (const actor of [manager, reader]) {
          const state = await versionOf(actor);
          const base = await answer(
            runtime,
            'SELECT cc.read_user_value_preview_base($1,$2) AS result',
            [actor, state.permission_version],
          );
          assert.deepEqual(
            holdersOf(base.categories),
            { GuardianInfo: [1, 1], StudentInfo: [2, 2] },
            'The value preview base always answers scoped counts.',
          );
          const rendered = JSON.stringify(base);
          assert.equal(rendered.includes('example.org'), false);
          assert.equal(rendered.includes('s1b7-user-smith'), false);
          assert.equal(rendered.includes('s1b7-user-jones'), false);
        }
      },
    );

    await check(
      'P2 the private helper functions refuse direct runtime execution',
      async () => {
        // Both helpers are private definers. PUBLIC lost EXECUTE, so the runtime role is
        // refused, and the owner still runs them (S1 design 3.1 items 2 and 5).
        const denied = async (text, values) => {
          const error = await rejects(runtime.query(text, values), {
            code: '42501',
          });
          assert.match(error.message, /permission denied for function/);
        };
        await denied('SELECT * FROM cc.entity_domain_reader($1,$2,$3)', [
          rootReader,
          ver(rootReader),
          'device',
        ]);
        await denied(
          'SELECT cc.user_attribute_categories_projection($1,$2,$3) AS result',
          [customer, tech, 'all'],
        );
        const ownerDomain = (
          await migrator.query(
            'SELECT * FROM cc.entity_domain_reader($1,$2,$3)',
            [rootReader, ver(rootReader), 'device'],
          )
        ).rows[0];
        assert.equal(ownerDomain.customer_id, customer);
        const ownerProjection = await answer(
          migrator,
          'SELECT cc.user_attribute_categories_projection($1,$2,$3) AS result',
          [customer, tech, 'all'],
        );
        assert.ok(ownerProjection.categories.length > 0);
      },
    );

    const cacheState = { entries: new Map(), list: new Map() };
    const cache = {
      async get(key) {
        return cacheState.entries.get(key) ?? null;
      },
      async getMany(keys) {
        return keys.map((key) => cacheState.entries.get(key) ?? null);
      },
      async listSlice(key) {
        return cacheState.list.get(key) ?? { length: 0, ids: [] };
      },
      async replaceList(key, ids) {
        cacheState.list.set(key, { length: ids.length, ids: [...ids] });
        return undefined;
      },
      async remove(key) {
        cacheState.entries.delete(key);
        cacheState.list.delete(key);
        return undefined;
      },
      async addMembers(_key, ids) {
        return [...ids];
      },
      async removeMembers() {
        return undefined;
      },
      async swap(key, expected, value) {
        const current = cacheState.entries.get(key) ?? null;
        const matches =
          expected === null ? current === null : current === expected;
        if (!matches) return false;
        cacheState.entries.set(key, value);
        return true;
      },
    };
    const sessionFor = (id) => ({
      identity: {
        id,
        displayName: 'S1B7 reader',
        permissions: [],
        permissionVersion: ver(id),
        grants: [],
        preferences: {},
      },
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      csrfToken: 'a'.repeat(64),
    });
    const database = {
      connection: { query: (text, values) => runtime.query(text, values) },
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
    const orchestration = {
      async startEntitySync() {
        return randomUUID();
      },
      async startUserSync() {
        return randomUUID();
      },
    };
    const devicesService = new loaded.DevicesService(
      database,
      orchestration,
      cache,
    );
    const usersService = new loaded.UsersService(
      database,
      orchestration,
      cache,
      {
        async authorizeCoverage() {
          return undefined;
        },
      },
      {
        async userReadCredential() {
          throw new Error('no Google call');
        },
      },
    );
    const techSession = sessionFor(tech);
    const adminSession = sessionFor(assetAdmin);

    await check(
      'P8 a scoped detail read answers 404 outside the scope and 200 inside',
      async () => {
        const inside = await devicesService.device(
          techSession,
          's1b7-dev-smith',
        );
        assert.equal(inside.deviceId, 's1b7-dev-smith');
        const refused = await devicesService
          .device(techSession, 's1b7-dev-jones')
          .then(
            () => null,
            (error) => error,
          );
        assert.ok(refused instanceof NotFoundException, String(refused));
        assert.equal(refused.getStatus(), 404);
        assert.deepEqual(refused.getResponse(), {
          reason: loaded.deviceDescriptor.notFound,
        });
        const insideUser = await usersService.user(
          techSession,
          's1b7-user-smith',
        );
        assert.equal(insideUser.userId, 's1b7-user-smith');
        const refusedUser = await usersService
          .user(techSession, 's1b7-user-jones')
          .then(
            () => null,
            (error) => error,
          );
        assert.ok(
          refusedUser instanceof NotFoundException,
          String(refusedUser),
        );
        assert.deepEqual(refusedUser.getResponse(), {
          reason: loaded.userDescriptor.notFound,
        });
      },
    );

    const linkCount = async (descriptor, scope, predicates) =>
      (
        await runtime.query(
          ...(() => {
            const statement = loaded.entityPageSql(
              descriptor,
              scope,
              customer,
              {
                predicates,
                sort: {
                  field:
                    descriptor.type === 'device' ? 'serialNumber' : 'fullName',
                  direction: 'asc',
                },
                offset: 0,
                limit: 1,
              },
            );
            return [statement.count.text, statement.count.values];
          })(),
        )
      ).rows[0].matching;

    await check(
      'P9 each Fleet Status link count equals the scoped grid count and the page totals',
      async () => {
        const deviceSyncState = await deviceSync(tech, 'device');
        const answerValue = await devicesService.fleetStatus(
          techSession,
          deviceSyncState,
          'UTC',
          new Date(),
        );
        assert.equal(answerValue.devices.total, 2);
        assert.equal(answerValue.devices.active, 1);
        assert.equal(answerValue.devices.disabled, 1);
        assert.deepEqual(
          answerValue.orgUnits.rows.map((row) => row.path),
          ['/', '/Schools', '/Schools/Smith', '/Schools/Smith/Students'],
        );
        assert.equal(answerValue.contact.days0to7, 1);
        assert.equal(answerValue.contact.never, 1);
        assert.equal(answerValue.battery.normal, 1);
        assert.equal(answerValue.battery.noReport, 1);
        assert.equal(answerValue.autoUpdate.later, 1);
        assert.equal(answerValue.autoUpdate.noData, 1);
        const scope = await readScope(tech, ver(tech), 'device');
        const scopedScopeShape = {
          coverage: 'scoped',
          principalId: tech,
          actions: ['devices:read'],
          revision: scope.scope_revision,
          coversDomain: false,
        };
        const walk = async (read) => {
          const checks = [
            [
              'devices.population',
              { section: 'devices', key: 'population' },
              read.devices.population,
            ],
            [
              'devices.total',
              { section: 'devices', key: 'total' },
              read.devices.total,
            ],
            [
              'devices.active',
              { section: 'devices', key: 'active' },
              read.devices.active,
            ],
            [
              'devices.disabled',
              { section: 'devices', key: 'disabled' },
              read.devices.disabled,
            ],
            [
              'devices.deprovisioned',
              { section: 'devices', key: 'deprovisioned' },
              read.devices.deprovisioned,
            ],
            [
              'contact.days0to7',
              { section: 'contact', key: 'days0to7' },
              read.contact.days0to7,
            ],
            [
              'contact.days8to28',
              { section: 'contact', key: 'days8to28' },
              read.contact.days8to28,
            ],
            [
              'contact.days29to90',
              { section: 'contact', key: 'days29to90' },
              read.contact.days29to90,
            ],
            [
              'contact.over90',
              { section: 'contact', key: 'over90' },
              read.contact.over90,
            ],
            [
              'contact.never',
              { section: 'contact', key: 'never' },
              read.contact.never,
            ],
            [
              'contact.noRecentContact',
              { section: 'contact', key: 'noRecentContact' },
              read.contact.noRecentContact,
            ],
            [
              'battery.normal',
              { section: 'battery', key: 'normal' },
              read.battery.normal,
            ],
            [
              'battery.replaceSoon',
              { section: 'battery', key: 'replaceSoon' },
              read.battery.replaceSoon,
            ],
            [
              'battery.replaceNow',
              { section: 'battery', key: 'replaceNow' },
              read.battery.replaceNow,
            ],
            [
              'battery.noReport',
              { section: 'battery', key: 'noReport' },
              read.battery.noReport,
            ],
            [
              'battery.unavailable',
              { section: 'battery', key: 'unavailable' },
              read.battery.unavailable,
            ],
            [
              'autoUpdate.expired',
              { section: 'autoUpdate', key: 'expired' },
              read.autoUpdate.expired,
            ],
            [
              'autoUpdate.within12Months',
              { section: 'autoUpdate', key: 'within12Months' },
              read.autoUpdate.within12Months,
            ],
            [
              'autoUpdate.later',
              { section: 'autoUpdate', key: 'later' },
              read.autoUpdate.later,
            ],
            [
              'autoUpdate.noData',
              { section: 'autoUpdate', key: 'noData' },
              read.autoUpdate.noData,
            ],
          ];
          // The root row links to the population entry, so its count is the active count.
          const rootLink = deviceFleetStatusLink(read, {
            section: 'orgUnits',
            path: '/',
          });
          if (read.devices.population === 0)
            assert.equal(rootLink, null, 'The root row holds no link at zero.');
          else {
            assert.ok(rootLink, 'The root row holds a link.');
            const rootUrl = new URL(rootLink, 'http://localhost');
            const rootEntries = deviceDrillThroughSchema.parse(
              JSON.parse(rootUrl.searchParams.get('filters')),
            );
            const rootPredicates = expandDeviceDrillThrough(
              rootEntries,
              read.orgUnits,
            );
            assert.ok(rootPredicates, 'The root link expands over the answer.');
            assert.equal(
              await linkCount(
                loaded.deviceDescriptor,
                scopedScopeShape,
                rootPredicates,
              ),
              read.devices.population,
              'The root link counts the population.',
            );
          }
          for (const [label, key, count] of checks) {
            const link = deviceFleetStatusLink(read, key);
            if (count === 0) {
              assert.equal(link, null, `${label} holds no link at zero.`);
              continue;
            }
            assert.ok(link, `${label} holds a link.`);
            const url = new URL(link, 'http://localhost');
            const entries = deviceDrillThroughSchema.parse(
              JSON.parse(url.searchParams.get('filters')),
            );
            const predicates = expandDeviceDrillThrough(entries, read.orgUnits);
            assert.ok(predicates, `${label} expands over the answer.`);
            assert.equal(
              await linkCount(
                loaded.deviceDescriptor,
                scopedScopeShape,
                predicates,
              ),
              count,
              `${label} counts ${count}.`,
            );
          }
          // A non-root unit links to the population devices within it, not to its row total.
          const populationInPath = async (path) =>
            (
              await runtime.query(
                `SELECT count(*)::integer AS n FROM cc.devices d
                  WHERE d.customer_id=$1 AND d.removed_at IS NULL
                    AND d.status IN ('ACTIVE','DISABLED')
                    AND (d.org_unit_path=$2 OR d.org_unit_path LIKE $2||'/%')
                    AND EXISTS(SELECT 1 FROM cc.access_scope_paths s
                      WHERE s.principal_id=$3 AND s.action='devices:read'
                        AND s.org_unit_path=d.org_unit_path)`,
                [customer, path, tech],
              )
            ).rows[0].n;
          for (const row of read.orgUnits.rows.filter(
            (unit) => unit.path !== '/',
          )) {
            const link = deviceFleetStatusLink(read, {
              section: 'orgUnits',
              path: row.path,
            });
            const expected = await populationInPath(row.path);
            if (expected === 0) {
              assert.equal(link, null, `${row.path} holds no link at zero.`);
              continue;
            }
            assert.ok(link, `${row.path} holds a link.`);
            const url = new URL(link, 'http://localhost');
            const entries = deviceDrillThroughSchema.parse(
              JSON.parse(url.searchParams.get('filters')),
            );
            const predicates = expandDeviceDrillThrough(entries, read.orgUnits);
            assert.ok(predicates, `${row.path} expands over the answer.`);
            assert.equal(
              await linkCount(
                loaded.deviceDescriptor,
                scopedScopeShape,
                predicates,
              ),
              expected,
              `${row.path} counts its active devices.`,
            );
          }
        };
        await walk(answerValue);

        const userSyncState = await deviceSync(tech, 'user');
        const userAnswer = await usersService.fleetStatus(
          techSession,
          userSyncState,
          new Date(),
        );
        assert.equal(userAnswer.users.total, 2);
        assert.equal(userAnswer.users.admins, 1);
        assert.deepEqual(
          userAnswer.orgUnits.rows.map((row) => row.path),
          ['/', '/Schools', '/Schools/Smith', '/Schools/Smith/Students'],
        );
        const userScope = await readScope(tech, ver(tech), 'user');
        const userScoped = {
          coverage: 'scoped',
          principalId: tech,
          actions: ['users:read'],
          revision: userScope.scope_revision,
          coversDomain: false,
        };
        const walkUsers = async (read) => {
          const checks = [
            [
              'users.total',
              { section: 'users', key: 'total' },
              read.users.total,
            ],
            [
              'users.active',
              { section: 'users', key: 'active' },
              read.users.active,
            ],
            [
              'users.suspended',
              { section: 'users', key: 'suspended' },
              read.users.suspended,
            ],
            [
              'users.archived',
              { section: 'users', key: 'archived' },
              read.users.archived,
            ],
            [
              'users.admins',
              { section: 'users', key: 'admins' },
              read.users.admins,
            ],
            [
              'users.adminsWithoutTwoStep',
              { section: 'users', key: 'adminsWithoutTwoStep' },
              read.users.adminsWithoutTwoStep,
            ],
            ...read.orgUnits.rows.map((row) => [
              `orgUnits ${row.path}`,
              { section: 'orgUnits', path: row.path },
              row.totalUsers,
            ]),
          ];
          for (const [label, key, count] of checks) {
            const link = userFleetStatusLink(read, key);
            if (count === 0) {
              assert.equal(link, null, `${label} holds no link at zero.`);
              continue;
            }
            assert.ok(link, `${label} holds a link.`);
            const url = new URL(link, 'http://localhost');
            const entries = userDrillThroughSchema.parse(
              JSON.parse(url.searchParams.get('filters')),
            );
            const predicates = expandUserDrillThrough(entries, read.orgUnits);
            assert.ok(predicates, `${label} expands over the answer.`);
            assert.equal(
              await linkCount(loaded.userDescriptor, userScoped, predicates),
              count,
              `${label} counts ${count}.`,
            );
          }
        };
        await walkUsers(userAnswer);

        const inventorySql = loaded.entityInventorySql(
          loaded.deviceDescriptor,
          scopedScopeShape,
          customer,
        );
        const inventoryDevices = (
          await runtime.query(inventorySql.text, inventorySql.values)
        ).rows[0].device_count;
        assert.equal(inventoryDevices, 2);
      },
    );

    await check(
      'P10 the scoped reads answer no out-of-scope ID, path, or count',
      async () => {
        const page = await devicesService.page(
          techSession,
          deviceQuerySchema.parse({ limit: 50 }),
          randomUUID(),
        );
        assert.deepEqual(page.rows.map((row) => row.deviceId).sort(), [
          's1b7-dev-smith',
          's1b7-dev-students',
        ]);
        assert.equal(page.total, 2);
        const groups = await devicesService.groups(
          techSession,
          deviceQuerySchema.parse({ group: { by: ['orgUnitPath'], keys: [] } }),
        );
        assert.deepEqual(groups.groups.map((group) => group.key).sort(), [
          '/Schools/Smith',
          '/Schools/Smith/Students',
        ]);
        const units = await devicesService.orgUnits(techSession);
        assert.deepEqual(units.map((unit) => unit.path).sort(), [
          '/Schools/Smith',
          '/Schools/Smith/Students',
        ]);
        const freshness = await devicesService.freshness(
          techSession,
          deviceQuerySchema.parse({}),
        );
        assert.equal(freshness.stale, 0, 'Every in-scope device is fresh.');
        const adminFreshness = await devicesService.freshness(
          adminSession,
          deviceQuerySchema.parse({}),
        );
        assert.ok(
          adminFreshness.stale >= 1,
          'The out-of-scope device is stale.',
        );

        const adminRow = (
          await devicesService.rowsById(adminSession, ['s1b7-dev-jones'])
        )[0];
        const recordVersion = (
          await sql(
            'SELECT record_version FROM cc.devices WHERE customer_id=$1 AND device_id=$2',
            [customer, 's1b7-dev-jones'],
          )
        ).rows[0].record_version;
        cacheState.entries.set(
          entityKey('device', customer, 's1b7-dev-jones'),
          JSON.stringify({ version: Number(recordVersion), record: adminRow }),
        );
        assert.deepEqual(
          await devicesService.rowsById(techSession, ['s1b7-dev-jones']),
          [],
          'A cached full-access entry stays out of the scoped read.',
        );
        assert.equal(
          (await devicesService.rowsById(techSession, ['s1b7-dev-smith']))
            .length,
          1,
        );
        const adminUser = (
          await usersService.rowsById(adminSession, ['s1b7-user-jones'])
        )[0];
        const userVersion = (
          await sql(
            'SELECT record_version FROM cc.users WHERE customer_id=$1 AND user_id=$2',
            [customer, 's1b7-user-jones'],
          )
        ).rows[0].record_version;
        cacheState.entries.set(
          entityKey('user', customer, 's1b7-user-jones'),
          JSON.stringify({ version: Number(userVersion), record: adminUser }),
        );
        assert.deepEqual(
          await usersService.rowsById(techSession, ['s1b7-user-jones']),
          [],
          'A cached full-access user entry stays out of the scoped read.',
        );

        const key = { gridId: 'devices', tabId: randomUUID() };
        await devicesService.changeSelection(techSession, key, [
          { op: 'selectAll', predicates: [] },
        ]);
        const selected = await devicesService.resolveSelection(
          techSession,
          key,
          ['s1b7-dev-smith', 's1b7-dev-jones'],
          [],
          [],
          [],
        );
        assert.equal(selected['s1b7-dev-smith'], true);
        assert.equal(selected['s1b7-dev-jones'], false);

        const userPage = await usersService.page(
          techSession,
          userQuerySchema.parse({ limit: 50 }),
          randomUUID(),
        );
        assert.deepEqual(userPage.rows.map((row) => row.userId).sort(), [
          's1b7-user-smith',
          's1b7-user-students',
        ]);
        assert.equal(userPage.total, 2);
        const userUnits = await usersService.orgUnits(techSession);
        assert.deepEqual(userUnits.map((unit) => unit.path).sort(), [
          '/Schools/Smith',
          '/Schools/Smith/Students',
        ]);
        const userFreshness = await usersService.freshness(
          techSession,
          userQuerySchema.parse({}),
        );
        assert.equal(userFreshness.stale, 0, 'Every in-scope user is fresh.');
        const userKey = { gridId: 'users', tabId: randomUUID() };
        await usersService.changeSelection(techSession, userKey, [
          { op: 'selectAll', predicates: [] },
        ]);
        const userSelected = await usersService.resolveSelection(
          techSession,
          userKey,
          ['s1b7-user-smith', 's1b7-user-jones'],
        );
        assert.equal(userSelected['s1b7-user-smith'], true);
        assert.equal(userSelected['s1b7-user-jones'], false);
      },
    );

    // The scoped sync count of item 8 answers the in-scope live rows in the same transaction.
    await check(
      'P9 the scoped sync count and the page total equal the in-scope live rows',
      async () => {
        const sync = await deviceSync(tech, 'device');
        const counted = await devicesService.scopedSync(techSession, sync);
        assert.equal(counted.deviceCount, 2);
        const all = await devicesService.scopedSync(adminSession, sync);
        assert.equal(
          all.deviceCount,
          sync.deviceCount,
          'FULL_ACCESS runs no count.',
        );
        const userSyncValue = await deviceSync(tech, 'user');
        const countedUsers = await usersService.scopedSync(
          techSession,
          userSyncValue,
        );
        assert.equal(countedUsers.userCount, 2);
      },
    );
  } finally {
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
    if (categories.length)
      await sql(
        'DELETE FROM cc.user_attribute_categories WHERE customer_id=$1 AND schema_id=ANY($2::text[])',
        [customer, categories],
      ).catch(() => undefined);
    await sql(
      'DELETE FROM cc.user_attribute_category_state WHERE customer_id=$1',
      [customer],
    ).catch(() => undefined);
    await sql(
      'DELETE FROM cc.devices WHERE customer_id=$1 AND device_id LIKE $2',
      [customer, 's1b7-%'],
    ).catch(() => undefined);
    await sql('DELETE FROM cc.users WHERE customer_id=$1 AND user_id LIKE $2', [
      customer,
      's1b7-%',
    ]).catch(() => undefined);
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
  }

  if (failures.length)
    throw new Error(`read scope switch: ${failures.join(' | ')}`);
  return results;
}
