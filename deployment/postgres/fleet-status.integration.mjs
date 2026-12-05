import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { ForbiddenException } from '@nestjs/common';
import {
  deviceDrillThroughSchema,
  deviceFleetStatusLink,
  deviceFleetStatusSchema,
  expandDeviceDrillThrough,
  expandUserDrillThrough,
  suspendedUnitRows,
  userDrillThroughSchema,
  userFleetStatusLink,
  userFleetStatusSchema,
} from '../../libs/application-contracts/src/lib/fleet-status.ts';
import { deviceFleetCutoffs } from '../../api/src/app/devices/device-fleet-status.ts';
import {
  deviceFleetStatusSql,
  deviceOrgUnitsSql,
  devicePageSql,
} from '../../api/src/app/devices/device-query.ts';
import {
  userFleetStatusSql,
  userPageSql,
} from '../../api/src/app/users/user-query.ts';
import { migrate } from './index.mjs';

const require = createRequire(import.meta.url);

/**
 * T1, T3, T4, T5, and T10 of design section 12.1 against seeded cc.devices rows.
 * The suite counts a unique `/FS1b` subtree and measures section totals as a delta, so another
 * suite that leaves a device behind cannot move an expected count.
 */
export async function qualifyFleetStatus({ runtime, migrator, issuer }) {
  const connection = (
    await migrator.query('SELECT * FROM cc.google_connection')
  ).rows[0];
  const customer = connection.customer_id;

  const results = [];
  const failures = [];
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

  const { DevicesService } = await import(
    pathToFileURL(
      resolve(process.cwd(), 'api/src/app/devices/devices.service.ts'),
    ).href
  );

  const reader = randomUUID();
  const outsider = randomUUID();
  const principals = [reader, outsider];
  const timeZone = 'America/New_York';
  // One injected instant supplies readAt and every cutoff. The fixture has a fixed date because
  // no production clock reaches the statement: both take these cutoffs as parameters.
  const readAt = new Date('2026-06-15T12:00:00.000Z');
  const cutoffs = deviceFleetCutoffs(readAt, timeZone);

  const devices = [
    // The population of /FS1b/Students: one row at c7 and one microsecond before it.
    ...[
      {
        id: 'fs1b-01',
        path: '/FS1b/Students',
        status: 'ACTIVE',
        contact: cutoffs.contact7,
        battery: { status: 'reported', health: 'normal' },
      },
      {
        id: 'fs1b-02',
        path: '/FS1b/Students',
        status: 'DISABLED',
        contact: cutoffs.contact7,
        microsecond: true,
        battery: { status: 'reported', health: 'replace-soon' },
      },
      // The same pair at c28 and at c90.
      {
        id: 'fs1b-03',
        path: '/FS1b/Students/Grade 1',
        status: 'ACTIVE',
        contact: cutoffs.contact28,
        battery: { status: 'reported', health: 'replace-now' },
      },
      {
        id: 'fs1b-04',
        path: '/FS1b/Students/Grade 1',
        status: 'DISABLED',
        contact: cutoffs.contact28,
        microsecond: true,
        battery: { status: 'no-report' },
      },
      {
        id: 'fs1b-05',
        path: '/FS1b/Staff',
        status: 'ACTIVE',
        contact: cutoffs.contact90,
        battery: { status: 'unavailable' },
      },
      {
        id: 'fs1b-06',
        path: '/FS1b/Staff',
        status: 'DISABLED',
        contact: cutoffs.contact90,
        microsecond: true,
        battery: { status: 'reported', health: 'normal' },
      },
      // Null contact counts in Never and in the headline.
      {
        id: 'fs1b-07',
        path: '/FS1b/Staff Room',
        status: 'ACTIVE',
        contact: null,
        battery: { status: 'reported', health: 'normal' },
      },
      {
        id: 'fs1b-08',
        path: '/FS1b/Students/Grade 1',
        status: 'ACTIVE',
        contact: null,
        battery: { status: 'reported', health: 'replace-soon' },
      },
    ],
    // Rows outside the population. The status line counts them; no section does.
    {
      id: 'fs1b-09',
      path: '/FS1b/Other',
      status: 'PROVISIONING',
      contact: cutoffs.contact7,
      battery: { status: 'reported', health: 'normal' },
    },
    {
      id: 'fs1b-10',
      path: '/FS1b/Other',
      status: null,
      contact: null,
      battery: { status: 'no-report' },
    },
    {
      id: 'fs1b-11',
      path: '/FS1b/Deprovisioned',
      status: 'DEPROVISIONED',
      contact: cutoffs.contact7,
      battery: { status: 'reported', health: 'normal' },
    },
    {
      id: 'fs1b-12',
      path: '/FS1b/Removed',
      status: 'ACTIVE',
      contact: cutoffs.contact7,
      battery: { status: 'reported', health: 'normal' },
      removed: true,
    },
  ];
  const deviceIds = devices.map((device) => device.id);
  /** The support-date fixture of FS2b. It holds its own subtree, so its counts stand apart. */
  const expiryIds = [
    'fs2b-01',
    'fs2b-02',
    'fs2b-03',
    'fs2b-04',
    'fs2b-05',
    'fs2b-06',
    'fs2b-07',
    'fs2b-08',
  ];

  const seedDevice = (device) =>
    migrator.query(
      `INSERT INTO cc.devices(customer_id,device_id,serial_number,org_unit_path,status,
         last_contact,battery_status,battery_health,battery_reported_at,last_entity_sync,removed_at)
       VALUES($1,$2,$3,$4,$5,
         ${device.microsecond ? "$6::timestamptz - interval '1 microsecond'" : '$6::timestamptz'},
         $7,$8,$9,clock_timestamp(),$10)`,
      [
        customer,
        device.id,
        `SN-${device.id}`,
        device.path,
        device.status,
        device.contact,
        device.battery.status,
        device.battery.health ?? null,
        device.battery.health ? new Date() : null,
        device.removed ? new Date() : null,
      ],
    );

  const statement = deviceFleetStatusSql(customer, cutoffs);
  const readGroups = async (query) =>
    (await query(statement.text, statement.values)).rows;
  const sum = (rows, column) =>
    rows.reduce((total, row) => total + Number(row[column] ?? 0), 0);

  const statements = [];
  const recordingClient = {
    query: (text, values) => {
      statements.push(text);
      return runtime.query(text, values);
    },
  };
  const database = {
    connection: { query: (text, values) => runtime.query(text, values) },
    async transaction(run) {
      await runtime.query('BEGIN');
      try {
        const result = await run(recordingClient);
        await runtime.query('COMMIT');
        return result;
      } catch (error) {
        await runtime.query('ROLLBACK');
        throw error;
      }
    },
  };
  const service = new DevicesService(database, {}, {});
  const sessionFor = (id) => ({
    identity: {
      id,
      displayName: 'FS1b reader',
      permissions: [],
      permissionVersion: 1,
      grants: [],
      preferences: {},
    },
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    csrfToken: 'a'.repeat(64),
  });
  const syncAs = async (actor) =>
    (
      await runtime.query('SELECT cc.read_device_sync($1,$2) AS result', [
        actor,
        1,
      ])
    ).rows[0].result;
  const answer = async () =>
    service.fleetStatus(
      sessionFor(reader),
      await syncAs(reader),
      timeZone,
      readAt,
    );

  const linkPredicates = [];
  let answerAtHand;
  const addLink = (label, countKey, count, expected = true) => {
    const link = deviceFleetStatusLink(answerAtHand, countKey);
    if (!expected) {
      assert.equal(link, null, `${label} holds no link.`);
      return;
    }
    if (count === 0) {
      assert.equal(link, null, `${label} holds no link at zero.`);
      return;
    }
    assert.ok(link, `${label} holds a link.`);
    const url = new URL(link, 'http://localhost');
    const entries = deviceDrillThroughSchema.parse(
      JSON.parse(url.searchParams.get('filters')),
    );
    const predicates = expandDeviceDrillThrough(entries, answerAtHand.orgUnits);
    assert.ok(predicates, `${label} expands over the answer.`);
    linkPredicates.push({ label, count, predicates });
  };
  const matching = async (predicates) => {
    const sql = devicePageSql(customer, {
      predicates,
      sort: { field: 'serialNumber', direction: 'asc' },
      offset: 0,
      limit: 1,
    });
    return (await runtime.query(sql.count.text, sql.count.values)).rows[0]
      .matching;
  };
  const beforeOrEmpty = [
    {
      field: 'lastContact',
      operator: 'beforeOrEmpty',
      value: cutoffs.contact28,
    },
  ];

  const original = (
    await migrator.query(
      'SELECT telemetry_failure,telemetry_failure_requested_by FROM cc.device_sync_state WHERE customer_id=$1',
      [customer],
    )
  ).rows[0];
  const stateExisted = original !== undefined;
  let baseline = [];
  let baselineBeforeOrEmpty = 0;
  /** The scratch database and HTTP app of the isolated T4 fixtures. */
  let scratch = null;
  /** The scratch database of the user part, and its seeded fixture. */
  let userScratch = null;
  let userFixture = null;

  /**
   * The shared database holds one Google connection, and earlier suites reference it. The T4
   * fixtures therefore run in their own migrated database, where each fixture seeds its own
   * customer. Every resource closes here, whatever the check does.
   */
  const closeScratch = async () => {
    if (!scratch) return;
    const current = scratch;
    scratch = null;
    await current.app?.close().catch(() => undefined);
    await current.runtime?.end().catch(() => undefined);
    await current.migrator?.end().catch(() => undefined);
    if (current.admin) {
      await current.admin
        .query(`DROP DATABASE IF EXISTS "${current.name}" WITH (FORCE)`)
        .catch(() => undefined);
      await current.admin.end().catch(() => undefined);
    }
  };

  /**
   * The user part of sections 7.2, 7.3, and 12.1. The shared database holds one Google connection,
   * so these fixtures run in their own migrated database under a customer of their own. No device
   * check reads a user row, and no user check reads a device row of the shared customer.
   */
  const userCustomer = 'CFS3B001';
  const scaleCustomer = 'CFS3BSCALE';
  const userReader = randomUUID();
  const userOutsider = randomUUID();
  const userRows = [
    // The /FS3b/Students branch: one active user and one suspended user at the parent, then a
    // child unit with one suspended user, one archived user, and one active user.
    // This user holds both admin flags, so Admins counts it once and its role reads `super`.
    {
      id: 'fs3b-01',
      path: '/FS3b/Students',
      suspended: false,
      archived: false,
      isAdmin: true,
      isDelegatedAdmin: true,
      twoStep: false,
    },
    // A suspended admin counts in no admin count.
    {
      id: 'fs3b-02',
      path: '/FS3b/Students',
      suspended: true,
      archived: false,
      isAdmin: true,
    },
    {
      id: 'fs3b-03',
      path: '/FS3b/Students/Grade 1',
      suspended: true,
      archived: false,
    },
    {
      id: 'fs3b-04',
      path: '/FS3b/Students/Grade 1',
      suspended: false,
      archived: true,
    },
    // An active delegated admin that is enrolled in 2-step verification.
    {
      id: 'fs3b-08',
      path: '/FS3b/Students/Grade 1',
      suspended: false,
      archived: false,
      isDelegatedAdmin: true,
      twoStep: true,
    },
    // An archived and suspended user counts as archived, and it stays out of both admin counts.
    {
      id: 'fs3b-05',
      path: '/FS3b/Staff',
      suspended: true,
      archived: true,
      isDelegatedAdmin: true,
    },
    // `/Staff Room` holds no `/Staff` prefix plus separator.
    {
      id: 'fs3b-06',
      path: '/FS3b/Staff Room',
      suspended: false,
      archived: false,
    },
    // A removed user counts nowhere.
    {
      id: 'fs3b-07',
      path: '/FS3b/Removed',
      suspended: true,
      archived: false,
      isAdmin: true,
      removed: true,
    },
  ];

  const closeUserScratch = async () => {
    if (!userScratch) return;
    const current = userScratch;
    userScratch = null;
    userFixture = null;
    await current.runtime?.end().catch(() => undefined);
    await current.migrator?.end().catch(() => undefined);
    if (current.admin) {
      await current.admin
        .query(`DROP DATABASE IF EXISTS "${current.name}" WITH (FORCE)`)
        .catch(() => undefined);
      await current.admin.end().catch(() => undefined);
    }
  };
  const openUserScratch = async (prefix) => {
    const parameters = migrator.connectionParameters;
    assert.ok(
      parameters.password,
      'The integration harness holds the database password.',
    );
    const clientOptions = (user, database) => ({
      host: parameters.host,
      port: parameters.port,
      user,
      database,
      password: parameters.password,
      connectionTimeoutMillis: 5000,
    });
    const name = `${prefix}-${randomUUID()}`;
    const admin = new pg.Client(clientOptions('postgres', 'postgres'));
    await admin.connect();
    userScratch = { admin, name };
    await admin.query(
      `CREATE DATABASE "${name}" OWNER "cc-migrator" ENCODING 'UTF8' TEMPLATE template0`,
    );
    await admin.query(`GRANT CONNECT ON DATABASE "${name}" TO "cc-app"`);
    const scratchMigrator = new pg.Client(clientOptions('cc-migrator', name));
    await scratchMigrator.connect();
    userScratch.migrator = scratchMigrator;
    await migrate(scratchMigrator, { runtimeRole: 'cc-app' });
    const scratchRuntime = new pg.Client(clientOptions('cc-app', name));
    await scratchRuntime.connect();
    userScratch.runtime = scratchRuntime;
    return userScratch;
  };
  /** The one Google connection of a scratch database, and its user and device sync state. */
  const seedScratchCustomer = async (fixture, id, { users = 0 } = {}) => {
    const credential = randomUUID();
    const observation = {
      customerId: id,
      primaryDomain: 'example.org',
      domains: [
        { name: 'example.org', primary: true, verified: true, aliases: [] },
      ],
    };
    await fixture.migrator.query(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4) ON CONFLICT(id) DO NOTHING',
      [userReader, issuer, `fs3b-${userReader}`, `FS3b ${userReader}`],
    );
    await fixture.migrator.query(
      'INSERT INTO cc.google_credentials(id,generation,customer_id,envelope,client_id,delegated_subject) VALUES($1,1,$2,NULL,$3,$4)',
      [credential, id, '123456', 'admin@example.org'],
    );
    await fixture.migrator.query(
      'INSERT INTO cc.google_connection(customer_id,credential_id,generation,observation,observed_at,confirmed_by,encryption_key_id) VALUES($1,$2,1,$3,clock_timestamp(),$4,$5)',
      [id, credential, observation, userReader, 'fixture-key'],
    );
    await fixture.migrator.query(
      'INSERT INTO cc.device_sync_state(customer_id,generation,observed_at) VALUES($1,1,clock_timestamp())',
      [id],
    );
    await fixture.migrator.query(
      'INSERT INTO cc.user_sync_state(customer_id,generation,observed_at,user_count) VALUES($1,1,clock_timestamp(),$2)',
      [id, users],
    );
  };
  /** The user fixture database, seeded once and shared by the checks of T1, T3, T4, and T5. */
  const userDatabase = async () => {
    if (userFixture) return userFixture;
    const fixture = await openUserScratch('cc-fs3b-users');
    await seedScratchCustomer(fixture, userCustomer, { users: 7 });
    for (const principal of [userOutsider])
      await fixture.migrator.query(
        'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
        [principal, issuer, `fs3b-${principal}`, `FS3b ${principal}`],
      );
    await fixture.migrator.query(
      'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
      [
        userReader,
        'users:read',
        JSON.stringify({ kind: 'district', customerId: userCustomer }),
      ],
    );
    for (const row of userRows)
      await fixture.migrator.query(
        `INSERT INTO cc.users(customer_id,user_id,primary_email,org_unit_path,suspended,archived,two_step_enrolled,is_admin,is_delegated_admin,last_entity_sync,removed_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,clock_timestamp(),$10)`,
        [
          userCustomer,
          row.id,
          `${row.id}@example.org`,
          row.path,
          row.suspended,
          row.archived,
          row.twoStep === true,
          row.isAdmin === true,
          row.isDelegatedAdmin === true,
          row.removed ? new Date() : null,
        ],
      );
    const { UsersService } = await import(
      pathToFileURL(
        resolve(process.cwd(), 'api/src/app/users/users.service.ts'),
      ).href
    );
    const statements = [];
    const recordingClient = {
      query: (text, values) => {
        statements.push(text);
        return fixture.runtime.query(text, values);
      },
    };
    const database = {
      connection: {
        query: (text, values) => fixture.runtime.query(text, values),
      },
      async transaction(run) {
        await fixture.runtime.query('BEGIN');
        try {
          const value = await run(recordingClient);
          await fixture.runtime.query('COMMIT');
          return value;
        } catch (error) {
          await fixture.runtime.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
      },
    };
    fixture.service = new UsersService(database, {}, {}, {}, {});
    fixture.statements = statements;
    fixture.syncAs = async (actor) =>
      (
        await fixture.runtime.query(
          'SELECT cc.read_user_sync($1,$2) AS result',
          [actor, 1],
        )
      ).rows[0].result;
    fixture.readAnswer = async () =>
      fixture.service.fleetStatus(
        sessionFor(userReader),
        await fixture.syncAs(userReader),
        readAt,
      );
    userFixture = fixture;
    return fixture;
  };
  const userMatching = async (fixture, predicates) => {
    const sql = userPageSql(userCustomer, {
      predicates,
      sort: { field: 'fullName', direction: 'asc' },
      offset: 0,
      limit: 1,
    });
    return (await fixture.runtime.query(sql.count.text, sql.count.values))
      .rows[0].matching;
  };

  const cleanup = async () => {
    await closeScratch();
    await closeUserScratch();
    await migrator.query(
      'DELETE FROM cc.devices WHERE customer_id=$1 AND device_id=ANY($2::text[])',
      [customer, deviceIds],
    );
    // The FS1d fixtures seed many rows after the T1 to T5 checks. Remove every one.
    await migrator.query(
      "DELETE FROM cc.devices WHERE customer_id=$1 AND device_id LIKE 'fs1d-%'",
      [customer],
    );
    if (stateExisted)
      await migrator.query(
        'UPDATE cc.device_sync_state SET telemetry_failure=$2,telemetry_failure_requested_by=$3 WHERE customer_id=$1',
        [
          customer,
          original.telemetry_failure,
          original.telemetry_failure_requested_by,
        ],
      );
    else
      await migrator.query(
        'DELETE FROM cc.device_sync_state WHERE customer_id=$1',
        [customer],
      );
    await migrator.query(
      'DELETE FROM cc.application_grants WHERE principal_id=ANY($1::uuid[])',
      [principals],
    );
    await migrator.query(
      'DELETE FROM cc.application_principals WHERE id=ANY($1::uuid[])',
      [principals],
    );
  };

  try {
    await migrator.query(
      'INSERT INTO cc.device_sync_state(customer_id) VALUES($1) ON CONFLICT(customer_id) DO NOTHING',
      [customer],
    );
    if (!stateExisted || original.telemetry_failure !== null)
      await migrator.query(
        'UPDATE cc.device_sync_state SET telemetry_failure=NULL,telemetry_failure_requested_by=NULL WHERE customer_id=$1',
        [customer],
      );
    for (const id of principals)
      await migrator.query(
        'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
        [id, issuer, `fs1b-${id}`, `FS1b ${id}`],
      );
    await migrator.query(
      'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
      [
        reader,
        'devices:read',
        JSON.stringify({ kind: 'district', customerId: customer }),
      ],
    );
    // A leftover of a failed earlier run is not part of this fixture.
    await migrator.query(
      'DELETE FROM cc.devices WHERE customer_id=$1 AND device_id=ANY($2::text[])',
      [customer, [...deviceIds, ...expiryIds]],
    );

    baseline = await readGroups((text, values) => migrator.query(text, values));
    baselineBeforeOrEmpty = await matching(beforeOrEmpty);

    for (const device of devices) await seedDevice(device);

    await check(
      'T1: the population, each contact band at its cutoff, and null contact',
      async () => {
        answerAtHand = await answer();
        assert.equal(statements.length, 2, 'The gate and one statement ran.');
        assert.match(statements[0], /cc\.device_reader/);
        assert.match(statements[1], /AS no_recent_contact/);
        const population =
          answerAtHand.devices.population - sum(baseline, 'population');
        assert.equal(population, 8, 'The seeded population.');
        assert.equal(
          answerAtHand.devices.deprovisioned - sum(baseline, 'deprovisioned'),
          1,
        );
        assert.equal(
          answerAtHand.devices.otherStatus - sum(baseline, 'other_status'),
          2,
        );
        const contact = (column, key) =>
          answerAtHand.contact[key] - sum(baseline, column);
        assert.equal(
          contact('days_0_7', 'days0to7'),
          1,
          'A row at c7 counts 0 to 7.',
        );
        assert.equal(
          contact('days_8_28', 'days8to28'),
          2,
          'Rows from c28 to c7.',
        );
        assert.equal(
          contact('days_29_90', 'days29to90'),
          2,
          'Rows from c90 to c28.',
        );
        assert.equal(contact('over_90', 'over90'), 1, 'A row before c90.');
        assert.equal(
          contact('never', 'never'),
          2,
          'Two rows hold null contact.',
        );
        assert.equal(
          ['days0to7', 'days8to28', 'days29to90', 'over90', 'never'].reduce(
            (total, key) => total + answerAtHand.contact[key],
            0,
          ) -
            ['days_0_7', 'days_8_28', 'days_29_90', 'over_90', 'never'].reduce(
              (total, column) => total + sum(baseline, column),
              0,
            ),
          population,
          'The five contact bands add up to the population.',
        );
        assert.equal(
          contact('no_recent_contact', 'noRecentContact'),
          contact('days_29_90', 'days29to90') +
            contact('over_90', 'over90') +
            contact('never', 'never'),
          'The headline adds 29 to 90 days, over 90 days, and never.',
        );
        assert.equal(contact('no_recent_contact', 'noRecentContact'), 5);
        // The removed row, the other statuses, and the deprovisioned row add nothing to a band.
        const battery = (column, key) =>
          answerAtHand.battery[key] - sum(baseline, column);
        assert.equal(battery('battery_normal', 'normal'), 3);
        assert.equal(battery('battery_replace_soon', 'replaceSoon'), 2);
        assert.equal(battery('battery_replace_now', 'replaceNow'), 1);
        assert.equal(battery('battery_no_report', 'noReport'), 1);
        assert.equal(battery('battery_unavailable', 'unavailable'), 1);
        assert.equal(
          [
            'normal',
            'replaceSoon',
            'replaceNow',
            'noReport',
            'unavailable',
          ].reduce((total, key) => total + answerAtHand.battery[key], 0) -
            [
              'battery_normal',
              'battery_replace_soon',
              'battery_replace_now',
              'battery_no_report',
              'battery_unavailable',
            ].reduce((total, column) => total + sum(baseline, column), 0),
          population,
          'The five battery classes add up to the population.',
        );
        assert.equal(
          answerAtHand.autoUpdate.expired - sum(baseline, 'expired'),
          0,
          'No seeded row holds a date before today.',
        );
        assert.equal(
          answerAtHand.autoUpdate.within12Months -
            sum(baseline, 'within_12_months'),
          0,
        );
        assert.equal(answerAtHand.autoUpdate.later - sum(baseline, 'later'), 0);
        // Every seeded row holds no support date, so the No data band holds the population.
        assert.equal(
          answerAtHand.autoUpdate.noData - sum(baseline, 'no_data'),
          population,
        );
        assert.equal(
          answerAtHand.autoUpdate.expired +
            answerAtHand.autoUpdate.within12Months +
            answerAtHand.autoUpdate.later +
            answerAtHand.autoUpdate.noData -
            ['expired', 'within_12_months', 'later', 'no_data'].reduce(
              (total, column) => total + sum(baseline, column),
              0,
            ),
          population,
          'The four support-date bands add up to the population.',
        );
        assert.equal(answerAtHand.timeZone, timeZone);
        assert.equal(answerAtHand.readAt, readAt.toISOString());
        assert.deepEqual(answerAtHand.cutoffs, cutoffs);
      },
    );

    await check(
      'T1: a telemetry failure answers every population device Unavailable',
      async () => {
        await migrator.query(
          "UPDATE cc.device_sync_state SET telemetry_failure='quota',telemetry_failure_requested_by=$2 WHERE customer_id=$1",
          [customer, reader],
        );
        const failed = await answer();
        // A telemetry failure makes every population device Unavailable, including a row that
        // another suite left behind.
        assert.equal(failed.battery.unavailable, failed.devices.population);
        for (const key of ['normal', 'replaceSoon', 'replaceNow', 'noReport'])
          assert.equal(
            failed.battery[key],
            0,
            `${key} counts no device after the failure.`,
          );
        assert.equal(
          failed.devices.population,
          answerAtHand.devices.population,
          'The failure moves no device out of the population.',
        );
        await migrator.query(
          'UPDATE cc.device_sync_state SET telemetry_failure=NULL,telemetry_failure_requested_by=NULL WHERE customer_id=$1',
          [customer],
        );
      },
    );

    await check(
      'T3: the OU tree holds own and total counts, the root, and the Staff Room boundary',
      async () => {
        const row = (path) =>
          answerAtHand.orgUnits.rows.find(
            (candidate) => candidate.path === path,
          );
        assert.deepEqual(row('/'), {
          path: '/',
          own: 0,
          total: answerAtHand.devices.population,
        });
        assert.deepEqual(row('/FS1b'), { path: '/FS1b', own: 0, total: 8 });
        assert.deepEqual(row('/FS1b/Students'), {
          path: '/FS1b/Students',
          own: 2,
          total: 5,
        });
        assert.deepEqual(row('/FS1b/Students/Grade 1'), {
          path: '/FS1b/Students/Grade 1',
          own: 3,
          total: 3,
        });
        assert.deepEqual(row('/FS1b/Staff'), {
          path: '/FS1b/Staff',
          own: 2,
          total: 2,
        });
        assert.deepEqual(row('/FS1b/Staff Room'), {
          path: '/FS1b/Staff Room',
          own: 1,
          total: 1,
        });
        assert.equal(
          row('/FS1b/Other'),
          undefined,
          'Other status holds no tree row.',
        );
        assert.equal(
          row('/FS1b/Deprovisioned'),
          undefined,
          'Deprovisioned holds no tree row.',
        );
        assert.equal(
          row('/FS1b/Removed'),
          undefined,
          'A removed row holds no tree row.',
        );
        assert.equal(answerAtHand.orgUnits.truncated, false);
        const paths = answerAtHand.orgUnits.rows.map((entry) => entry.path);
        assert.deepEqual(
          paths,
          [...paths].sort((left, right) =>
            left < right ? -1 : left > right ? 1 : 0,
          ),
        );
      },
    );

    await check(
      'T10: beforeOrEmpty matches null contact and rows before the cutoff',
      async () => {
        const before = await matching(beforeOrEmpty);
        assert.equal(
          before - baselineBeforeOrEmpty,
          6,
          'Six seeded rows hold null contact or a contact before c28.',
        );
        const atCutoff = (
          await runtime.query(
            `SELECT count(*)::integer AS matching FROM cc.devices d
             JOIN cc.device_sync_state s ON s.customer_id=d.customer_id
           WHERE s.customer_id=$1 AND d.device_id=$2
             AND (d.last_contact<$3::timestamptz OR d.last_contact IS NULL)`,
            [customer, 'fs1b-03', cutoffs.contact28],
          )
        ).rows[0].matching;
        assert.equal(atCutoff, 0, 'A row at the cutoff is not counted.');
      },
    );

    // FS2b: the Auto-update expiration counts of section 7.2, on a subtree of their own. The four
    // bands are measured as a delta, so a row that another suite leaves behind cannot move a count.
    await check(
      'T1: the four support-date bands at today, at 12 months, and around them',
      async () => {
        await migrator.query(
          'DELETE FROM cc.devices WHERE customer_id=$1 AND device_id=ANY($2::text[])',
          [customer, expiryIds],
        );
        const before = await readGroups((text, values) =>
          migrator.query(text, values),
        );
        const expiry = [
          // The day before today is Expired, and today itself is Within 12 months.
          {
            id: 'fs2b-01',
            path: '/FS2b/Expired',
            status: 'ACTIVE',
            date: '2026-06-14',
          },
          {
            id: 'fs2b-02',
            path: '/FS2b/Within',
            status: 'ACTIVE',
            date: '2026-06-15',
          },
          // The day before the later cutoff is Within 12 months, and the cutoff is Later.
          {
            id: 'fs2b-03',
            path: '/FS2b/Within',
            status: 'DISABLED',
            date: '2027-06-14',
          },
          {
            id: 'fs2b-04',
            path: '/FS2b/Later',
            status: 'ACTIVE',
            date: '2027-06-15',
          },
          {
            id: 'fs2b-05',
            path: '/FS2b/Later',
            status: 'ACTIVE',
            date: '2028-02-29',
          },
          // A device without a support date is No data.
          { id: 'fs2b-06', path: '/FS2b/NoData', status: 'ACTIVE', date: null },
          // A deprovisioned device is outside the population, whatever its date.
          {
            id: 'fs2b-07',
            path: '/FS2b/Deprovisioned',
            status: 'DEPROVISIONED',
            date: '2026-06-14',
          },
          {
            id: 'fs2b-08',
            path: '/FS2b/Deprovisioned',
            status: 'DEPROVISIONED',
            date: null,
          },
        ];
        for (const device of expiry)
          await migrator.query(
            `INSERT INTO cc.devices(customer_id,device_id,serial_number,org_unit_path,status,
               last_contact,auto_update_through,battery_status,last_entity_sync)
             VALUES($1,$2,$3,$4,$5,$6,$7::date,'no-report',clock_timestamp())`,
            [
              customer,
              device.id,
              `SN-${device.id}`,
              device.path,
              device.status,
              cutoffs.contact7,
              device.date,
            ],
          );
        answerAtHand = await answer();
        const band = (column, key) =>
          answerAtHand.autoUpdate[key] - sum(before, column);
        assert.equal(answerAtHand.cutoffs.today, '2026-06-15');
        assert.equal(answerAtHand.cutoffs.expirationLater, '2027-06-15');
        assert.equal(band('expired', 'expired'), 1, 'The day before today.');
        assert.equal(
          band('within_12_months', 'within12Months'),
          2,
          'Today and the day before the later cutoff.',
        );
        assert.equal(band('later', 'later'), 2, 'The cutoff and the leap day.');
        assert.equal(
          band('no_data', 'noData'),
          1,
          'One population device holds no date.',
        );
        assert.equal(
          band('expired', 'expired') +
            band('within_12_months', 'within12Months') +
            band('later', 'later') +
            band('no_data', 'noData'),
          answerAtHand.devices.population - sum(before, 'population'),
          'The four bands add up to the population.',
        );
        // The deprovisioned rows hold a date before today and none, and count in no band.
        assert.equal(
          answerAtHand.devices.deprovisioned - sum(before, 'deprovisioned'),
          2,
        );
      },
    );

    await check(
      'T1 devices: the four status rows partition the district',
      async () => {
        const ids = ['fs3a-01', 'fs3a-02', 'fs3a-03', 'fs3a-04'];
        const remove = () =>
          migrator.query(
            'DELETE FROM cc.devices WHERE customer_id=$1 AND device_id=ANY($2::text[])',
            [customer, ids],
          );
        await remove();
        const before = await answer();
        const rows = [
          { id: 'fs3a-01', status: 'ACTIVE', path: '/FS3a/Active' },
          { id: 'fs3a-02', status: 'DISABLED', path: '/FS3a/Disabled' },
          {
            id: 'fs3a-03',
            status: 'DEPROVISIONED',
            path: '/FS3a/Deprovisioned',
          },
          // A device without a status counts as Other status.
          { id: 'fs3a-04', status: null, path: '/FS3a/Other' },
        ];
        try {
          for (const row of rows)
            await migrator.query(
              `INSERT INTO cc.devices(customer_id,device_id,serial_number,org_unit_path,status,
                 last_contact,battery_status,last_entity_sync)
               VALUES($1,$2,$3,$4,$5,$6,'no-report',clock_timestamp())`,
              [
                customer,
                row.id,
                `SN-${row.id}`,
                row.path,
                row.status,
                cutoffs.contact7,
              ],
            );
          const after = await answer();
          const delta = (key) => after.devices[key] - before.devices[key];
          assert.equal(
            delta('total'),
            4,
            'Every status counts in In district.',
          );
          assert.equal(delta('active'), 1);
          assert.equal(delta('disabled'), 1);
          assert.equal(delta('deprovisioned'), 1);
          assert.equal(
            delta('otherStatus'),
            1,
            'A missing status is Other status.',
          );
          assert.equal(
            delta('population'),
            2,
            'The population counts Active and Disabled only.',
          );
          assert.equal(
            after.devices.active +
              after.devices.disabled +
              after.devices.deprovisioned +
              after.devices.otherStatus,
            after.devices.total,
            'Active, Disabled, Deprovisioned, and Other status add up to In district.',
          );
        } finally {
          await remove();
        }
      },
    );

    await check(
      'T4: every count with a link matches the grid count',
      async () => {
        addLink(
          'devices.population',
          { section: 'devices', key: 'population' },
          answerAtHand.devices.population,
        );
        for (const key of ['total', 'active', 'disabled'])
          addLink(
            `devices.${key}`,
            { section: 'devices', key },
            answerAtHand.devices[key],
          );
        assert.equal(
          answerAtHand.devices.active +
            answerAtHand.devices.disabled +
            answerAtHand.devices.deprovisioned +
            answerAtHand.devices.otherStatus,
          answerAtHand.devices.total,
          'The four status rows add up to In district.',
        );
        addLink(
          'devices.deprovisioned',
          { section: 'devices', key: 'deprovisioned' },
          answerAtHand.devices.deprovisioned,
        );
        addLink(
          'devices.otherStatus',
          { section: 'devices', key: 'otherStatus' },
          answerAtHand.devices.otherStatus,
          false,
        );
        for (const key of [
          'days0to7',
          'days8to28',
          'days29to90',
          'over90',
          'never',
          'noRecentContact',
        ])
          addLink(
            `contact.${key}`,
            { section: 'contact', key },
            answerAtHand.contact[key],
          );
        for (const key of [
          'normal',
          'replaceSoon',
          'replaceNow',
          'noReport',
          'unavailable',
        ])
          addLink(
            `battery.${key}`,
            { section: 'battery', key },
            answerAtHand.battery[key],
          );
        for (const key of ['expired', 'within12Months', 'later', 'noData'])
          addLink(
            `autoUpdate.${key}`,
            { section: 'autoUpdate', key },
            answerAtHand.autoUpdate[key],
          );
        for (const entry of answerAtHand.orgUnits.rows)
          addLink(
            `orgUnits ${entry.path}`,
            { section: 'orgUnits', path: entry.path },
            entry.total,
          );
        const staff = linkPredicates.find(
          (entry) => entry.label === 'orgUnits /FS1b/Staff',
        );
        assert.ok(staff, 'The Staff row holds a link.');
        const within = staff.predicates.find(
          (predicate) => predicate.field === 'orgUnitPath',
        );
        assert.ok(within && within.operator === 'in');
        assert.ok(within.values.includes('/FS1b/Staff'));
        assert.equal(within.values.includes('/FS1b/Staff Room'), false);
        // The grid count of each link equals its answer count at the same snapshot.
        for (const entry of linkPredicates)
          assert.equal(
            await matching(entry.predicates),
            entry.count,
            `${entry.label} counts ${entry.count}.`,
          );
      },
    );

    await check(
      'T5: a person without devices:read answers 403 and reads no count',
      async () => {
        statements.length = 0;
        const refused = await service
          .fleetStatus(
            sessionFor(outsider),
            await syncAs(reader),
            timeZone,
            readAt,
          )
          .then(
            () => null,
            (error) => error,
          );
        assert.ok(refused instanceof ForbiddenException, String(refused));
        assert.equal(refused.getStatus(), 403);
        assert.deepEqual(refused.getResponse(), { reason: 'forbidden' });
        assert.equal(statements.length, 1, 'Only the gate ran.');
        assert.match(statements[0], /cc\.device_reader/);
        assert.equal(
          statements.some((text) => text.includes('AS no_recent_contact')),
          false,
          'A refused caller reads no device row.',
        );
      },
    );

    await check(
      'T4: every OU link lands with the count of its answer row',
      async () => {
        const load = (path) =>
          import(pathToFileURL(resolve(process.cwd(), path)).href);
        const [
          { DevicesController },
          { DevicesService },
          { AuthGuard },
          security,
        ] = await Promise.all([
          load('api/src/app/devices/devices.controller.ts'),
          load('api/src/app/devices/devices.service.ts'),
          load('api/src/app/auth/auth.guard.ts'),
          load('api/src/app/security.ts'),
        ]);
        const { Module } = require('@nestjs/common');
        const { Test } = require('@nestjs/testing');
        const parameters = migrator.connectionParameters;
        assert.ok(
          parameters.password,
          'The integration harness holds the database password.',
        );
        const clientOptions = (user, database) => ({
          host: parameters.host,
          port: parameters.port,
          user,
          database,
          password: parameters.password,
          connectionTimeoutMillis: 5000,
        });
        // The shared database holds one Google connection, and earlier suites reference it. The
        // fixtures run in their own migrated database, so each one seeds a customer of its own.
        const name = `cc-fs1d-${randomUUID()}`;
        const admin = new pg.Client(clientOptions('postgres', 'postgres'));
        await admin.connect();
        scratch = { admin, name };
        await admin.query(
          `CREATE DATABASE "${name}" OWNER "cc-migrator" ENCODING 'UTF8' TEMPLATE template0`,
        );
        await admin.query(`GRANT CONNECT ON DATABASE "${name}" TO "cc-app"`);
        const scratchMigrator = new pg.Client(
          clientOptions('cc-migrator', name),
        );
        await scratchMigrator.connect();
        scratch.migrator = scratchMigrator;
        await migrate(scratchMigrator, { runtimeRole: 'cc-app' });
        const scratchRuntime = new pg.Client(clientOptions('cc-app', name));
        await scratchRuntime.connect();
        scratch.runtime = scratchRuntime;

        const fixtureReader = randomUUID();
        await scratchMigrator.query(
          'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
          [
            fixtureReader,
            issuer,
            `fs1d-http-${fixtureReader}`,
            'FS1d fixture reader',
          ],
        );
        await scratchMigrator.query(
          'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
          [fixtureReader, 'devices:read', { kind: 'platform' }],
        );

        // The real count route: the controller, the service, the guard boundary, and the
        // exception filter answer over the scratch database.
        const scratchDatabase = {
          connection: {
            query: (text, values) => scratchRuntime.query(text, values),
          },
          async transaction(run) {
            await scratchRuntime.query('BEGIN');
            try {
              const result = await run(scratchRuntime);
              await scratchRuntime.query('COMMIT');
              return result;
            } catch (error) {
              await scratchRuntime.query('ROLLBACK').catch(() => undefined);
              throw error;
            }
          },
        };
        const service = new DevicesService(scratchDatabase, {}, {});
        class FixtureAuthService {}
        class FixtureGoogleConnectionService {}
        Reflect.defineMetadata(
          'design:paramtypes',
          [DevicesService, FixtureAuthService, FixtureGoogleConnectionService],
          DevicesController,
        );
        class FleetFixtureModule {}
        Module({
          controllers: [DevicesController],
          providers: [
            { provide: DevicesService, useValue: service },
            {
              provide: FixtureAuthService,
              useValue: { authorize: () => undefined },
            },
            { provide: FixtureGoogleConnectionService, useValue: {} },
          ],
        })(FleetFixtureModule);
        const moduleRef = await Test.createTestingModule({
          imports: [FleetFixtureModule],
        })
          .overrideGuard(AuthGuard)
          .useValue({
            canActivate(context) {
              const request = context.switchToHttp().getRequest();
              request.session = {
                identity: {
                  id: fixtureReader,
                  displayName: 'FS1d fixture reader',
                  permissions: [],
                  permissionVersion: 1,
                  grants: [
                    { action: 'devices:read', scope: { kind: 'platform' } },
                  ],
                  preferences: {},
                },
                expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
                csrfToken: 'a'.repeat(64),
              };
              request.correlationId = randomUUID();
              return true;
            },
          })
          .compile();
        const app = moduleRef.createNestApplication({ logger: false });
        app.use(security.securityHeaders);
        app.useGlobalFilters(new security.ApplicationExceptionFilter());
        await app.listen(0, '127.0.0.1');
        scratch.app = app;
        const origin = `http://127.0.0.1:${app.getHttpServer().address().port}`;

        const observation = (id) => ({
          customerId: id,
          primaryDomain: 'example.org',
          domains: [
            { name: 'example.org', primary: true, verified: true, aliases: [] },
          ],
        });
        const resetCustomer = async (id) => {
          await scratchMigrator.query('DELETE FROM cc.devices');
          await scratchMigrator.query('DELETE FROM cc.device_sync_state');
          await scratchMigrator.query('DELETE FROM cc.google_connection');
          await scratchMigrator.query('DELETE FROM cc.google_credentials');
          const credential = randomUUID();
          await scratchMigrator.query(
            'INSERT INTO cc.google_credentials(id,generation,customer_id,envelope,client_id,delegated_subject) VALUES($1,1,$2,NULL,$3,$4)',
            [credential, id, '123456', 'admin@example.org'],
          );
          await scratchMigrator.query(
            'INSERT INTO cc.google_connection(customer_id,credential_id,generation,observation,observed_at,confirmed_by,encryption_key_id) VALUES($1,$2,1,$3,clock_timestamp(),$4,$5)',
            [id, credential, observation(id), fixtureReader, 'fixture-key'],
          );
          await scratchMigrator.query(
            'INSERT INTO cc.device_sync_state(customer_id,generation,observed_at) VALUES($1,1,clock_timestamp())',
            [id],
          );
        };
        const seedFleetRows = async (id, rows) => {
          for (let start = 0; start < rows.length; start += 500) {
            const chunk = rows.slice(start, start + 500);
            const values = [];
            const tuples = chunk.map((row, index) => {
              const base = index * 5;
              values.push(id, row.id, `SN-${row.id}`, row.path, row.status);
              return `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},'no-report',clock_timestamp())`;
            });
            await scratchMigrator.query(
              `INSERT INTO cc.devices(customer_id,device_id,serial_number,org_unit_path,
                 status,battery_status,last_entity_sync)
               VALUES ${tuples.join(',')}`,
              values,
            );
          }
        };
        const readAnswer = async () => {
          const response = await fetch(
            `${origin}/api/devices/fleet-status?timeZone=UTC`,
          );
          const body = await response.json();
          assert.equal(response.status, 200, JSON.stringify(body));
          return deviceFleetStatusSchema.parse(body);
        };
        const population = (id, path) => ({ id, path, status: 'ACTIVE' });
        const deprovisioned = (id, path) => ({
          id,
          path,
          status: 'DEPROVISIONED',
        });
        // The two failures of finding R4: a path list omits the population path, or exceeds the
        // chip cap of 1,000 paths.
        const fixtureOne = [
          ...Array.from({ length: 10_001 }, (_, index) =>
            deprovisioned(
              `fs1d-1-${String(index + 1).padStart(5, '0')}`,
              `/A/P${String(index + 1).padStart(5, '0')}`,
            ),
          ),
          population('fs1d-1-z', '/Z/Leaf'),
        ];
        const fixtureTwo = [
          population('fs1d-2-scope', '/ReviewScope'),
          ...Array.from({ length: 1_001 }, (_, index) =>
            deprovisioned(
              `fs1d-2-${String(index + 1).padStart(4, '0')}`,
              `/ReviewScope/Dep${String(index + 1).padStart(4, '0')}`,
            ),
          ),
        ];
        // The 10,000-row cut: `/B` is the last row, and its children lie past the cut.
        const fixtureThree = [
          ...Array.from({ length: 9_997 }, (_, index) =>
            population(
              `fs1d-3-${String(index + 1).padStart(5, '0')}`,
              `/A/P${String(index + 1).padStart(5, '0')}`,
            ),
          ),
          population('fs1d-3-b1', '/B/1'),
          population('fs1d-3-b2', '/B/2'),
          population('fs1d-3-b3', '/B/3'),
        ];
        /** The raw link entries of a row, apart from any expansion. */
        const linkEntries = (fixtureAnswer, path) => {
          const link = deviceFleetStatusLink(fixtureAnswer, {
            section: 'orgUnits',
            path,
          });
          if (link === null) return null;
          const url = new URL(link, 'http://localhost');
          return deviceDrillThroughSchema.parse(
            JSON.parse(url.searchParams.get('filters')),
          );
        };
        const gridMatching = async (id, predicates) => {
          const sql = devicePageSql(id, {
            predicates,
            sort: { field: 'serialNumber', direction: 'asc' },
            offset: 0,
            limit: 1,
          });
          return (await scratchRuntime.query(sql.count.text, sql.count.values))
            .rows[0].matching;
        };
        const withinEntries = (path) => [
          { field: 'status', operator: 'is', values: ['ACTIVE', 'DISABLED'] },
          { field: 'orgUnitPath', operator: 'within', path },
        ];
        const checkRow = async (label, id, fixtureAnswer, row) => {
          const entries = linkEntries(fixtureAnswer, row.path);
          if (entries === null) {
            // A raw URL of null means the landing cannot honor the count. The expansion agrees.
            assert.equal(
              expandDeviceDrillThrough(
                withinEntries(row.path),
                fixtureAnswer.orgUnits,
              ),
              null,
              `${label} ${row.path} holds no raw URL and no expansion.`,
            );
            return;
          }
          const expansion = expandDeviceDrillThrough(
            entries,
            fixtureAnswer.orgUnits,
          );
          assert.ok(
            expansion,
            `${label} ${row.path}: the offered URL expands.`,
          );
          assert.equal(
            await gridMatching(id, expansion),
            row.total,
            `${label} ${row.path} counts ${row.total}.`,
          );
        };

        const one = 'CFS1D001';
        await resetCustomer(one);
        await seedFleetRows(one, fixtureOne);
        const first = await readAnswer();
        assert.equal(first.devices.population, 1);
        assert.deepEqual(
          first.orgUnits.rows.find((row) => row.path === '/Z'),
          { path: '/Z', own: 0, total: 1 },
        );
        const zEntries = linkEntries(first, '/Z');
        assert.ok(zEntries, 'The /Z row holds a URL.');
        const zExpanded = expandDeviceDrillThrough(zEntries, first.orgUnits);
        assert.ok(zExpanded, 'The /Z URL expands over the answer.');
        assert.deepEqual(
          zExpanded.find((predicate) => predicate.field === 'orgUnitPath')
            .values,
          ['/Z', '/Z/Leaf'],
        );
        assert.equal(await gridMatching(one, zExpanded), 1);
        const built = deviceOrgUnitsSql(one);
        const builtPaths = (
          await scratchRuntime.query(built.text, built.values)
        ).rows.map((row) => row.org_unit_path);
        assert.equal(builtPaths.length, 10_000);
        assert.equal(
          builtPaths.includes('/Z/Leaf'),
          false,
          'The built OU list leaves out the Active path.',
        );
        for (const row of first.orgUnits.rows)
          await checkRow('fixture 1', one, first, row);

        const two = 'CFS1D002';
        await resetCustomer(two);
        await seedFleetRows(two, fixtureTwo);
        const second = await readAnswer();
        assert.deepEqual(
          second.orgUnits.rows.find((row) => row.path === '/ReviewScope'),
          { path: '/ReviewScope', own: 1, total: 1 },
        );
        const reviewEntries = linkEntries(second, '/ReviewScope');
        assert.ok(reviewEntries, 'The /ReviewScope row holds a URL.');
        const reviewExpanded = expandDeviceDrillThrough(
          reviewEntries,
          second.orgUnits,
        );
        assert.ok(
          reviewExpanded,
          'The /ReviewScope URL expands over the answer.',
        );
        assert.deepEqual(
          reviewExpanded.find((predicate) => predicate.field === 'orgUnitPath')
            .values,
          ['/ReviewScope'],
        );
        assert.equal(await gridMatching(two, reviewExpanded), 1);
        for (const row of second.orgUnits.rows)
          await checkRow('fixture 2', two, second, row);

        const three = 'CFS1D003';
        await resetCustomer(three);
        await seedFleetRows(three, fixtureThree);
        const third = await readAnswer();
        assert.equal(third.orgUnits.rows.length, 10_000);
        assert.equal(third.orgUnits.truncated, true);
        assert.deepEqual(
          third.orgUnits.rows.find((row) => row.path === '/B'),
          { path: '/B', own: 0, total: 3 },
        );
        assert.equal(
          third.orgUnits.rows.some((row) => row.path.startsWith('/B/')),
          false,
          'The three child rows lie past the cut.',
        );
        for (const path of ['/', '/A', '/A/P00001', '/A/P09997', '/B']) {
          const row = third.orgUnits.rows.find(
            (candidate) => candidate.path === path,
          );
          assert.ok(row, `${path} holds a row.`);
          await checkRow('fixture 3', three, third, row);
        }
        // The raw URL, not the expansion, decides whether a row offers a link (R2).
        assert.equal(linkEntries(third, '/B'), null, '/B holds no URL.');
        assert.equal(linkEntries(third, '/A'), null, '/A holds no URL (E8).');
        assert.ok(linkEntries(third, '/A/P00001'), '/A/P00001 holds a URL.');
        assert.ok(linkEntries(third, '/A/P09997'), '/A/P09997 holds a URL.');
        const root = third.orgUnits.rows.find((row) => row.path === '/');
        assert.equal(
          await gridMatching(
            three,
            expandDeviceDrillThrough(linkEntries(third, '/'), third.orgUnits),
          ),
          root.total,
        );
      },
    );

    // The user part of sections 7.2, 7.3, and 12.1: T1, T3, T4, and T5 on the user customer.
    await check(
      'T1 users: the total and the suspended count follow the built precedence',
      async () => {
        const fixture = await userDatabase();
        fixture.statements.length = 0;
        const read = await fixture.readAnswer();
        assert.equal(
          fixture.statements.length,
          2,
          'The gate and one statement ran.',
        );
        assert.match(fixture.statements[0], /cc\.user_reader/);
        assert.match(fixture.statements[1], /AS suspended_users/);
        assert.deepEqual(userFleetStatusSchema.parse(read), read);
        assert.deepEqual(read.users, {
          total: 7,
          active: 3,
          suspended: 2,
          archived: 2,
          admins: 2,
          adminsWithoutTwoStep: 1,
        });
        assert.equal(
          read.users.active + read.users.suspended + read.users.archived,
          read.users.total,
          'Active, Suspended, and Archived add up to In district.',
        );
        assert.equal(read.sync.userCount, 7);
        // One archived and suspended user stays outside the suspended count.
        const archived = await fixture.runtime.query(
          'SELECT count(*)::integer AS n FROM cc.users WHERE customer_id=$1 AND archived AND suspended AND removed_at IS NULL',
          [userCustomer],
        );
        assert.equal(archived.rows[0].n, 1);
        // A removed user counts nowhere, so the grid base equals the total.
        const removed = await fixture.runtime.query(
          'SELECT count(*)::integer AS n FROM cc.users WHERE customer_id=$1 AND removed_at IS NOT NULL',
          [userCustomer],
        );
        assert.equal(removed.rows[0].n, 1);
        assert.equal(await userMatching(fixture, []), read.users.total);
        assert.equal(
          await userMatching(fixture, [
            { field: 'status', operator: 'is', values: ['suspended'] },
          ]),
          read.users.suspended,
          'The suspended count equals the grid status predicate.',
        );
        // The seeded admin cases of Decision 9. The role expression ignores status, so the
        // suspended and the archived admin keep their role while they stay out of the counts.
        const adminRole = (values) => [
          { field: 'adminRole', operator: 'is', values },
        ];
        const matchingIds = async (predicates) => {
          const sql = userPageSql(userCustomer, {
            predicates,
            sort: { field: 'fullName', direction: 'asc' },
            offset: 0,
            limit: 1000,
          });
          return (
            await fixture.runtime.query(sql.rows.text, sql.rows.values)
          ).rows.map((row) => row.user_id);
        };
        assert.deepEqual(
          await matchingIds(adminRole(['super'])),
          ['fs3b-01', 'fs3b-02'],
          'The user with both flags reads super once, and the suspended admin keeps super.',
        );
        assert.deepEqual(
          await matchingIds(adminRole(['delegated'])),
          ['fs3b-05', 'fs3b-08'],
          'The archived admin and the active delegated admin read delegated.',
        );
        assert.deepEqual(await matchingIds(adminRole(['none'])), [
          'fs3b-03',
          'fs3b-04',
          'fs3b-06',
        ]);
        assert.equal(
          await userMatching(fixture, [
            { field: 'status', operator: 'is', values: ['active'] },
            ...adminRole(['super', 'delegated']),
          ]),
          read.users.admins,
          'Admins equals the grid count of its link entries.',
        );
        assert.equal(
          await userMatching(fixture, [
            { field: 'status', operator: 'is', values: ['active'] },
            ...adminRole(['super', 'delegated']),
            { field: 'twoStep', operator: 'is', values: ['not-enrolled'] },
          ]),
          read.users.adminsWithoutTwoStep,
          'Admins without 2-step verification equals the grid count of its link entries.',
        );
      },
    );

    await check(
      'T3 users: the tree holds own and total counts, the root, and the Staff Room boundary',
      async () => {
        const fixture = await userDatabase();
        const read = await fixture.readAnswer();
        const row = (path) =>
          read.orgUnits.rows.find((candidate) => candidate.path === path);
        assert.deepEqual(row('/'), {
          path: '/',
          ownUsers: 0,
          totalUsers: 7,
          ownSuspended: 0,
          totalSuspended: 2,
        });
        assert.deepEqual(row('/FS3b'), {
          path: '/FS3b',
          ownUsers: 0,
          totalUsers: 7,
          ownSuspended: 0,
          totalSuspended: 2,
        });
        assert.deepEqual(row('/FS3b/Students'), {
          path: '/FS3b/Students',
          ownUsers: 2,
          totalUsers: 5,
          ownSuspended: 1,
          totalSuspended: 2,
        });
        assert.deepEqual(row('/FS3b/Students/Grade 1'), {
          path: '/FS3b/Students/Grade 1',
          ownUsers: 3,
          totalUsers: 3,
          ownSuspended: 1,
          totalSuspended: 1,
        });
        assert.deepEqual(row('/FS3b/Staff'), {
          path: '/FS3b/Staff',
          ownUsers: 1,
          totalUsers: 1,
          ownSuspended: 0,
          totalSuspended: 0,
        });
        // `/Staff Room` is outside `/Staff`, so neither row counts the other.
        assert.deepEqual(row('/FS3b/Staff Room'), {
          path: '/FS3b/Staff Room',
          ownUsers: 1,
          totalUsers: 1,
          ownSuspended: 0,
          totalSuspended: 0,
        });
        assert.equal(
          row('/FS3b/Removed'),
          undefined,
          'A removed user holds no tree row.',
        );
        assert.equal(read.orgUnits.truncated, false);
        const paths = read.orgUnits.rows.map((entry) => entry.path);
        assert.deepEqual(
          paths,
          [...paths].sort((left, right) =>
            left < right ? -1 : left > right ? 1 : 0,
          ),
        );
      },
    );

    await check(
      'T4 users: every count with a link matches the grid count',
      async () => {
        const fixture = await userDatabase();
        const read = await fixture.readAnswer();
        const linkPredicates = [];
        const addLink = (label, countKey, count) => {
          const link = userFleetStatusLink(read, countKey);
          if (count === 0) {
            assert.equal(link, null, `${label} holds no link at zero.`);
            return;
          }
          assert.ok(link, `${label} holds a link.`);
          const url = new URL(link, 'http://localhost');
          const entries = userDrillThroughSchema.parse(
            JSON.parse(url.searchParams.get('filters')),
          );
          const predicates = expandUserDrillThrough(entries, read.orgUnits);
          assert.ok(predicates, `${label} expands over the answer.`);
          linkPredicates.push({ label, count, predicates });
        };
        addLink(
          'users.total',
          { section: 'users', key: 'total' },
          read.users.total,
        );
        for (const key of [
          'active',
          'suspended',
          'archived',
          'admins',
          'adminsWithoutTwoStep',
        ])
          addLink(`users.${key}`, { section: 'users', key }, read.users[key]);
        for (const entry of read.orgUnits.rows)
          addLink(
            `orgUnits ${entry.path}`,
            { section: 'orgUnits', path: entry.path },
            entry.totalUsers,
          );
        const suspended = suspendedUnitRows(read);
        for (const entry of suspended)
          addLink(
            `suspended ${entry.path}`,
            { section: 'suspended', path: entry.path },
            entry.count,
          );
        // The parent unit counts its own suspended users apart from a suspended user in its child.
        const students = read.orgUnits.rows.find(
          (entry) => entry.path === '/FS3b/Students',
        );
        assert.equal(students.ownSuspended, 1);
        assert.equal(students.totalSuspended, 2);
        assert.ok(
          suspended.some((entry) => entry.path === '/FS3b/Students'),
          'The parent unit holds a Suspended users row.',
        );
        assert.ok(
          suspended.some((entry) => entry.path === '/FS3b/Students/Grade 1'),
          'The child unit holds a Suspended users row.',
        );
        assert.equal(
          suspended.reduce((total, entry) => total + entry.count, 0),
          read.users.suspended,
          'The Suspended users rows add up to the section count.',
        );
        for (const entry of linkPredicates)
          assert.equal(
            await userMatching(fixture, entry.predicates),
            entry.count,
            `${entry.label} counts ${entry.count}.`,
          );
      },
    );

    await check(
      'T5 users: a person without users:read answers 403 and reads no count',
      async () => {
        const fixture = await userDatabase();
        fixture.statements.length = 0;
        const sync = await fixture.syncAs(userReader);
        const refused = await fixture.service
          .fleetStatus(sessionFor(userOutsider), sync, readAt)
          .then(
            () => null,
            (error) => error,
          );
        assert.ok(refused instanceof ForbiddenException, String(refused));
        assert.equal(refused.getStatus(), 403);
        assert.deepEqual(refused.getResponse(), { reason: 'forbidden' });
        assert.equal(fixture.statements.length, 1, 'Only the gate ran.');
        assert.match(fixture.statements[0], /cc\.user_reader/);
        assert.equal(
          fixture.statements.some((text) =>
            text.includes('AS suspended_users'),
          ),
          false,
          'A refused caller reads no user row.',
        );
      },
    );

    await closeUserScratch();

    // T7: the scale case of section 12.1. It runs only on request, because it seeds 765,000 rows.
    if (process.env.CC_FLEET_STATUS_SCALE === '1')
      await check(
        'T7: the scale case times both count statements',
        async () => {
          const fixture = await openUserScratch('cc-fs3b-scale');
          await seedScratchCustomer(fixture, scaleCustomer, {
            users: 365_000,
          });
          await fixture.migrator.query(
            `INSERT INTO cc.devices(customer_id,device_id,serial_number,org_unit_path,
               status,last_contact,auto_update_through,battery_status,last_entity_sync)
             SELECT $1,'fs3b-scale-d'||g,'SN-scale-'||g,'/Scale/Unit '||(g%1000),
               'ACTIVE',clock_timestamp()-interval '10 days',
               -- A quarter holds no date, and the rest spread around the injected cutoff
               -- date, so the statement compares every support-date band instead of reading a
               -- null column.
               CASE WHEN g%4=0 THEN NULL ELSE date '2026-06-15'+((g%800)-400) END,
               'no-report',clock_timestamp()
             FROM generate_series(1,400000) g`,
            [scaleCustomer],
          );
          await fixture.migrator.query(
            `INSERT INTO cc.users(customer_id,user_id,primary_email,org_unit_path,
               suspended,archived,two_step_enrolled,last_entity_sync)
             SELECT $1,'fs3b-scale-u'||g,'user'||g||'@example.org','/Scale/Unit '||(g%1000),
               (g%10=0),(g%97=0),false,clock_timestamp()
             FROM generate_series(1,365000) g`,
            [scaleCustomer],
          );
          const statements = [
            ['devices', deviceFleetStatusSql(scaleCustomer, cutoffs)],
            ['users', userFleetStatusSql(scaleCustomer)],
          ];
          for (const [label, statement] of statements) {
            for (let run = 1; run <= 3; run += 1) {
              const startedAt = process.hrtime.bigint();
              const rows = (
                await fixture.runtime.query(statement.text, statement.values)
              ).rows;
              const milliseconds =
                Number(process.hrtime.bigint() - startedAt) / 1e6;
              assert.ok(rows.length > 0, `${label} groups at least one path.`);
              const line = `T7 ${label} run ${run}: ${milliseconds.toFixed(0)} ms`;
              results.push(line);
              process.stderr.write(`check ${line}\n`);
            }
          }
          await closeUserScratch();
        },
      );
    else {
      const line =
        'T7: skipped (set CC_FLEET_STATUS_SCALE=1 to run the scale case)';
      results.push(line);
      process.stderr.write(`check ${line}\n`);
    }

    if (failures.length)
      throw new Error(`Fleet Status checks failed: ${failures.join(' | ')}`);
    return [
      ...results,
      'Fleet Status device counts read the seeded inventory under devices:read: pass',
    ];
  } finally {
    await cleanup();
  }
}
