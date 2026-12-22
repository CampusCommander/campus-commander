import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { loadMigrations, migrate } from './index.mjs';

/**
 * Jobs slice 5 removal B: the stored device previews, the old device write job table, and the
 * write overlays are gone (design 4.6, section 8, and section 9, card t_d5e2c6bd).
 *
 * G1  Drop: pg_proc holds no function of Ruling 1, the six tables are gone, and no function
 *     body of schema cc names a dropped object after its `--` comments are stripped.
 * G2  Fresh installation: migrate() on an empty database runs every migration and every grant
 *     block.
 * G3  Upsert: a list page and a read page each write, stamp, and answer as at the released head
 *     for a device without an overlay. A presence older than the newest removal keeps the row
 *     removed.
 * G4  Receipt: a confirm of a device update, a status action, and a command answers deviceCount
 *     and updateCount equal to the target count. A repeat confirm answers the same receipt.
 * G5  Kept grants: the runtime role executes cc.upsert_devices, cc.open_device_preview,
 *     cc.begin_device_preview_confirm, and cc.finish_device_preview_confirm. PUBLIC executes
 *     none.
 */

const KEPT_SIGNATURES = [
  'cc.upsert_devices(text,jsonb,timestamptz,text)',
  'cc.open_device_preview(uuid,integer,text,text,integer)',
  'cc.begin_device_preview_confirm(uuid,integer,text,uuid,jsonb,boolean,text)',
  'cc.finish_device_preview_confirm(uuid,integer,text,uuid,jsonb)',
];

const ENVELOPE = {
  format: 1,
  keyId: 'test-key',
  iv: 'abcdefghijklmnop',
  tag: 'abcdefghijklmnopqrstuv',
  ciphertext: 'Zml4dHVyZQ',
};

export async function qualifyDevicePreviewCleanup({
  runtime,
  migrator,
  connect,
  close,
}) {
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
  const runtimeRole = (await runtime.query('SELECT current_user AS name'))
    .rows[0].name;

  const withScratch = async (run) => {
    const admin = await connect('postgres', 'postgres');
    const name = `cc-062-${randomUUID()}`;
    await admin.query(
      `CREATE DATABASE "${name}" OWNER "cc-migrator" ENCODING 'UTF8' TEMPLATE template0`,
    );
    await admin.query(`GRANT CONNECT ON DATABASE "${name}" TO "cc-app"`);
    const sql = await connect('cc-migrator', name);
    const scratchRuntime = await connect('cc-app', name);
    try {
      await migrate(sql, { runtimeRole: 'cc-app' });
      return await run({ sql, runtime: scratchRuntime, name });
    } finally {
      await close(scratchRuntime).catch(() => undefined);
      await close(sql).catch(() => undefined);
      await admin
        .query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
        .catch(() => undefined);
      await close(admin).catch(() => undefined);
    }
  };

  /** One customer with one principal, one credential, and an active connection. */
  const seedCustomer = async (sql, label) => {
    const customer = `C062${label}${randomUUID().replaceAll('-', '').slice(0, 6)}`;
    const principal = randomUUID();
    const credential = randomUUID();
    await sql.query(
      `INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled,permission_version)
       VALUES($1,'https://issuer.example.test',$2,'Fixture Principal',true,1)`,
      [principal, `subject-${label}-${randomUUID()}`],
    );
    await sql.query(
      `INSERT INTO cc.google_credentials(id,generation,customer_id,envelope,client_id,delegated_subject)
       VALUES($1,1,$2,$3::jsonb,'1234567890','fixture@example.org')`,
      [credential, customer, JSON.stringify(ENVELOPE)],
    );
    await sql.query(
      `INSERT INTO cc.google_connection(customer_id,credential_id,generation,observation,
         observed_at,confirmed_by,encryption_key_id,active)
       VALUES($1,$2,1,$3::jsonb,clock_timestamp(),$4,'test-key',true)`,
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
        principal,
      ],
    );
    return { customer, principal };
  };

  const seedGrant = (sql, principal, action, customer) =>
    sql.query(
      `INSERT INTO cc.application_grants(principal_id,action,scope)
       VALUES($1,$2,$3::jsonb)`,
      [
        principal,
        action,
        JSON.stringify({ kind: 'district', customerId: customer }),
      ],
    );

  await check(
    'G1: no function or table of the removal list remains and no function body names one',
    async () => {
      const droppedFunctions = [
        'create_device_update_preview',
        'open_device_update_preview',
        'add_device_update_preview_targets',
        'seal_device_update_preview',
        'read_device_update_preview_manifest_page',
        'read_device_update_preview_manifest',
        'device_update_stop_reason',
        'link_device_write_job',
        'purge_jobs',
      ];
      const droppedTables = [
        'device_update_previews',
        'device_update_changes',
        'device_update_preview_targets',
        'device_update_target_fields',
        'device_update_jobs',
        'device_write_overlays',
      ];
      const functions = await migrator.query(
        `SELECT p.proname,p.oid::regprocedure::text AS signature
           FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
          WHERE n.nspname='cc' AND p.proname=ANY($1::text[])
          ORDER BY 1,2`,
        [droppedFunctions],
      );
      assert.deepEqual(
        functions.rows,
        [],
        'no dropped function overload remains',
      );
      for (const table of droppedTables) {
        const found = await migrator.query(
          'SELECT to_regclass($1)::text AS name',
          [`cc.${table}`],
        );
        assert.equal(found.rows[0].name, null, `${table} is gone`);
      }
      const blocked = [...new Set([...droppedFunctions, ...droppedTables])];
      const pattern = new RegExp(`\\b(${blocked.join('|')})\\b`);
      const bodies = await migrator.query(
        `SELECT p.proname,p.prosrc FROM pg_proc p
           JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='cc'`,
      );
      const offenders = [];
      for (const body of bodies.rows) {
        const stripped = body.prosrc
          .split('\n')
          .map((line) => {
            const index = line.indexOf('--');
            return index < 0 ? line : line.slice(0, index);
          })
          .join('\n');
        if (pattern.test(stripped)) offenders.push(body.proname);
      }
      assert.deepEqual(
        offenders,
        [],
        'no function body names a dropped object',
      );
    },
  );

  await check(
    'G2: a fresh database runs every migration and every grant block',
    async () => {
      const migrations = await loadMigrations();
      await withScratch(async ({ sql }) => {
        const applied = (
          await sql.query('SELECT id FROM cc.schema_migrations ORDER BY id')
        ).rows.map((row) => row.id);
        assert.deepEqual(
          applied,
          migrations.map(({ id }) => id).sort(),
          'every migration is applied',
        );
        assert.equal(
          (
            await sql.query(
              `SELECT has_function_privilege($1,$2,'EXECUTE') AS allowed`,
              [runtimeRole, 'cc.upsert_devices(text,jsonb,timestamptz,text)'],
            )
          ).rows[0].allowed,
          true,
          'the fresh install grants a kept function',
        );
      });
    },
  );

  await check(
    'G3: a list page and a read page write, stamp, and answer as a device without an overlay',
    async () => {
      await withScratch(async ({ sql, runtime: scratchRuntime }) => {
        const { customer } = await seedCustomer(sql, 'g3');
        const call = async (text, values = []) =>
          (await scratchRuntime.query(text, values)).rows[0].result;
        const row = async (deviceId) =>
          (
            await sql.query(
              `SELECT serial_number,model,asset_tag,org_unit_path,last_contact,
                 auto_update_through::text AS auto_update_through,annotated_location,
                 annotated_user,notes,status,last_entity_sync,removed_at,
                 annotated_location_observed_at,asset_tag_observed_at,annotated_user_observed_at,
                 notes_observed_at,org_unit_path_observed_at,status_observed_at
               FROM cc.devices WHERE customer_id=$1 AND device_id=$2`,
              [customer, deviceId],
            )
          ).rows[0];
        const base = Date.now() - 20 * 60 * 1000;
        const listAt = new Date(base);
        const listAt2 = new Date(base + 60 * 1000);
        const readAt = new Date(base + 120 * 1000);
        const supportDay = (offsetDays) =>
          new Date(Date.now() + offsetDays * 24 * 60 * 60 * 1000)
            .toISOString()
            .slice(0, 10);
        const support30 = supportDay(30);
        const support60 = supportDay(60);
        const page = (over) => ({
          deviceId: 'dv-g3-1',
          serialNumber: 'SN-1',
          model: 'Chromebook 1',
          assetTag: 'ASSET-1',
          orgUnitPath: '/Schools/A',
          lastContact: new Date(base - 60 * 1000).toISOString(),
          autoUpdateThrough: support30,
          annotatedLocation: 'Room 1',
          annotatedUser: 'user1@example.org',
          notes: 'Note 1',
          status: 'ACTIVE',
          ...over,
        });

        assert.equal(
          await call('SELECT cc.upsert_devices($1,$2,$3,$4) AS result', [
            customer,
            JSON.stringify([page({})]),
            listAt,
            'list',
          ]),
          1,
          'the list inserts one device',
        );
        let current = await row('dv-g3-1');
        assert.equal(current.serial_number, 'SN-1');
        assert.equal(current.model, 'Chromebook 1');
        assert.equal(current.asset_tag, 'ASSET-1');
        assert.equal(current.org_unit_path, '/Schools/A');
        assert.equal(current.last_contact.getTime(), base - 60 * 1000);
        assert.equal(current.auto_update_through, support30);
        assert.equal(current.annotated_location, 'Room 1');
        assert.equal(current.annotated_user, 'user1@example.org');
        assert.equal(current.notes, 'Note 1');
        assert.equal(current.status, 'ACTIVE');
        assert.equal(current.last_entity_sync.getTime(), listAt.getTime());
        assert.equal(current.removed_at, null);
        for (const field of [
          'annotated_location_observed_at',
          'asset_tag_observed_at',
          'annotated_user_observed_at',
          'notes_observed_at',
          'org_unit_path_observed_at',
          'status_observed_at',
        ])
          assert.equal(
            current[field],
            null,
            `a list page leaves ${field} null`,
          );

        assert.equal(
          await call('SELECT cc.upsert_devices($1,$2,$3,$4) AS result', [
            customer,
            JSON.stringify([
              page({
                serialNumber: 'SN-2',
                model: 'Chromebook 2',
                assetTag: 'ASSET-2',
                orgUnitPath: '/Schools/B',
                lastContact: new Date(base - 30 * 1000).toISOString(),
                autoUpdateThrough: undefined,
                annotatedLocation: 'Room 2',
                annotatedUser: 'user2@example.org',
                notes: 'Note 2',
                status: 'SUSPENDED',
              }),
            ]),
            listAt2,
            'list',
          ]),
          1,
          'a newer list updates the device',
        );
        current = await row('dv-g3-1');
        assert.equal(current.serial_number, 'SN-2');
        assert.equal(current.model, 'Chromebook 2');
        assert.equal(current.asset_tag, 'ASSET-2');
        assert.equal(current.org_unit_path, '/Schools/B');
        assert.equal(current.last_contact.getTime(), base - 30 * 1000);
        assert.equal(current.auto_update_through, null);
        assert.equal(current.annotated_location, 'Room 2');
        assert.equal(current.annotated_user, 'user2@example.org');
        assert.equal(current.notes, 'Note 2');
        assert.equal(current.status, 'SUSPENDED');
        assert.equal(current.last_entity_sync.getTime(), listAt2.getTime());
        for (const field of [
          'annotated_location_observed_at',
          'asset_tag_observed_at',
          'annotated_user_observed_at',
          'notes_observed_at',
          'org_unit_path_observed_at',
          'status_observed_at',
        ])
          assert.equal(
            current[field],
            null,
            `a list page leaves ${field} null`,
          );

        assert.equal(
          await call('SELECT cc.upsert_devices($1,$2,$3,$4) AS result', [
            customer,
            JSON.stringify([
              page({
                serialNumber: 'SN-3',
                model: 'Chromebook 3',
                assetTag: 'ASSET-3',
                orgUnitPath: '/Schools/C',
                lastContact: new Date(base).toISOString(),
                autoUpdateThrough: support60,
                annotatedLocation: 'Room 3',
                annotatedUser: 'user3@example.org',
                notes: 'Note 3',
                status: 'DISABLED',
              }),
            ]),
            readAt,
            'read',
          ]),
          1,
          'a read updates and stamps the device',
        );
        current = await row('dv-g3-1');
        assert.equal(current.serial_number, 'SN-3');
        assert.equal(current.model, 'Chromebook 3');
        assert.equal(current.asset_tag, 'ASSET-3');
        assert.equal(current.org_unit_path, '/Schools/C');
        assert.equal(current.last_contact.getTime(), base);
        assert.equal(current.auto_update_through, support60);
        assert.equal(current.annotated_location, 'Room 3');
        assert.equal(current.annotated_user, 'user3@example.org');
        assert.equal(current.notes, 'Note 3');
        assert.equal(current.status, 'DISABLED');
        assert.equal(current.last_entity_sync.getTime(), readAt.getTime());
        for (const field of [
          'annotated_location_observed_at',
          'asset_tag_observed_at',
          'annotated_user_observed_at',
          'notes_observed_at',
          'org_unit_path_observed_at',
          'status_observed_at',
        ])
          assert.equal(
            current[field].getTime(),
            readAt.getTime(),
            `a read stamps ${field}`,
          );

        const listAfterRead = new Date(readAt.getTime() + 60 * 1000);
        assert.equal(
          await call('SELECT cc.upsert_devices($1,$2,$3,$4) AS result', [
            customer,
            JSON.stringify([
              page({
                serialNumber: 'SN-4',
                model: 'Chromebook 4',
                assetTag: 'ASSET-4',
                orgUnitPath: '/Schools/D',
                lastContact: new Date(base + 30 * 1000).toISOString(),
                autoUpdateThrough: support30,
                annotatedLocation: 'Room 4',
                annotatedUser: 'user4@example.org',
                notes: 'Note 4',
                status: 'ACTIVE',
              }),
            ]),
            listAfterRead,
            'list',
          ]),
          1,
          'a list after the stamped read updates the device',
        );
        current = await row('dv-g3-1');
        assert.equal(current.serial_number, 'SN-4');
        assert.equal(current.model, 'Chromebook 4');
        assert.equal(current.asset_tag, 'ASSET-4');
        assert.equal(current.org_unit_path, '/Schools/D');
        assert.equal(current.last_contact.getTime(), base + 30 * 1000);
        assert.equal(current.auto_update_through, support30);
        assert.equal(current.annotated_location, 'Room 4');
        assert.equal(current.annotated_user, 'user4@example.org');
        assert.equal(current.notes, 'Note 4');
        assert.equal(current.status, 'ACTIVE');
        assert.equal(
          current.last_entity_sync.getTime(),
          listAfterRead.getTime(),
        );
        for (const field of [
          'annotated_location_observed_at',
          'asset_tag_observed_at',
          'annotated_user_observed_at',
          'notes_observed_at',
          'org_unit_path_observed_at',
          'status_observed_at',
        ])
          assert.equal(
            current[field]?.getTime(),
            readAt.getTime(),
            `a list after the read keeps ${field}`,
          );

        assert.equal(
          await call('SELECT cc.upsert_devices($1,$2,$3,$4) AS result', [
            customer,
            JSON.stringify([
              page({
                serialNumber: 'STALE',
                model: 'STALE',
                assetTag: 'STALE',
                orgUnitPath: '/Stale',
                annotatedLocation: 'STALE',
                annotatedUser: 'STALE',
                notes: 'STALE',
                status: 'STALE',
              }),
            ]),
            new Date(readAt.getTime() - 30 * 1000),
            'read',
          ]),
          0,
          'an older read writes nothing and answers zero',
        );

        const removedId = 'dv-g3-2';
        const removalPage = (over) => ({
          deviceId: removedId,
          serialNumber: 'REM-1',
          model: 'Chromebook Rem',
          assetTag: 'REM-ASSET',
          orgUnitPath: '/Schools/R',
          lastContact: new Date(base).toISOString(),
          autoUpdateThrough: support30,
          annotatedLocation: 'Removed Room',
          annotatedUser: 'removed@example.org',
          notes: 'Removed Note',
          status: 'ACTIVE',
          ...over,
        });
        const beforeRemoval = new Date(base + 180 * 1000);
        const removalAt = new Date(base + 240 * 1000);
        const olderPresence = new Date(base + 210 * 1000);
        const newerPresence = new Date(base + 300 * 1000);
        assert.equal(
          await call('SELECT cc.upsert_devices($1,$2,$3,$4) AS result', [
            customer,
            JSON.stringify([removalPage({})]),
            beforeRemoval,
            'list',
          ]),
          1,
          'the removal fixture starts present',
        );
        assert.deepEqual(
          await call('SELECT cc.soft_delete_devices($1,$2,$3) AS result', [
            customer,
            JSON.stringify([removedId]),
            removalAt,
          ]),
          [removedId],
          'the absence marks the row removed',
        );
        assert.equal(
          await call('SELECT cc.upsert_devices($1,$2,$3,$4) AS result', [
            customer,
            JSON.stringify([
              removalPage({
                serialNumber: 'REM-OLD',
                annotatedLocation: 'Old Room',
              }),
            ]),
            olderPresence,
            'list',
          ]),
          1,
          'the older presence updates the row and answers one',
        );
        current = await row(removedId);
        assert.equal(current.serial_number, 'REM-OLD');
        assert.equal(current.annotated_location, 'Old Room');
        assert.equal(
          current.last_entity_sync.getTime(),
          olderPresence.getTime(),
        );
        assert.equal(
          current.removed_at.getTime(),
          removalAt.getTime(),
          'a presence older than the newest removal keeps the row removed',
        );
        assert.equal(
          await call('SELECT cc.upsert_devices($1,$2,$3,$4) AS result', [
            customer,
            JSON.stringify([removalPage({ serialNumber: 'REM-NEW' })]),
            newerPresence,
            'list',
          ]),
          1,
          'the newer presence restores the row',
        );
        current = await row(removedId);
        assert.equal(current.removed_at, null);
        assert.equal(
          current.last_entity_sync.getTime(),
          newerPresence.getTime(),
        );
      });
    },
  );

  await check(
    'G4: a confirm of each device kind answers both counts and a repeat confirm the same receipt',
    async () => {
      await withScratch(async ({ sql, runtime: scratchRuntime }) => {
        const { customer, principal } = await seedCustomer(sql, 'g4');
        for (const action of [
          'devices:bulk-actions',
          'devices:write',
          'devices:status',
          'devices:commands',
        ])
          await seedGrant(sql, principal, action, customer);
        const cases = [
          {
            kind: 'device-update',
            type: 'deviceUpdate',
            action: 'annotated-location',
            actionVersion: 3,
            prefix: 'UPD',
            sequence: 'cc.job_number_upd',
            target: 3,
          },
          {
            kind: 'device-status',
            type: 'deviceStatus',
            action: 'disable',
            actionVersion: 1,
            prefix: 'STS',
            sequence: 'cc.job_number_sts',
            target: 2,
          },
          {
            kind: 'device-command',
            type: 'deviceCommand',
            action: 'reboot',
            actionVersion: 1,
            prefix: 'CMD',
            sequence: 'cc.job_number_cmd',
            target: 5,
          },
        ];
        for (const item of cases) {
          const jobId = randomUUID();
          const displayId = (
            await sql.query('SELECT cc.job_display_id($1,nextval($2)) AS id', [
              item.prefix,
              item.sequence,
            ])
          ).rows[0].id;
          await sql.query(
            `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,
               requested_by,generation,target_count,correlation_id,batch_size,type,workflow,
               config_path,action)
             VALUES($1,$2,$3,$4,'devices','device','running',$5,1,$6,$7,250,$8,
               'job-execution',$9,$10)`,
            [
              jobId,
              displayId,
              customer,
              item.kind,
              principal,
              item.target,
              randomUUID(),
              item.type,
              `${jobId}/jobConfig.json`,
              item.action,
            ],
          );
          const preview = {
            createdBy: principal,
            permissionVersion: 1,
            scopeRevision: 1,
            generation: 1,
            action: item.action,
            actionVersion: item.actionVersion,
            conflicts: 0,
            eligible: 1,
            expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          };
          const receipt = {
            jobId,
            displayId,
            status: 'accepted',
            deviceCount: item.target,
            updateCount: item.target,
          };
          const finish = () =>
            scratchRuntime
              .query(
                'SELECT cc.finish_device_preview_confirm($1,$2,$3,$4,$5) AS result',
                [principal, 1, customer, jobId, preview],
              )
              .then((answer) => answer.rows[0].result);
          const first = await finish();
          assert.deepEqual(
            first,
            { outcome: 'created', receipt },
            `the ${item.kind} confirm answers the target counts`,
          );
          assert.deepEqual(
            await finish(),
            first,
            `a repeat ${item.kind} confirm answers the same receipt`,
          );
          const begin = () =>
            scratchRuntime
              .query(
                'SELECT cc.begin_device_preview_confirm($1,$2,$3,$4,$5,$6,$7) AS result',
                [principal, 1, customer, jobId, preview, true, null],
              )
              .then((answer) => answer.rows[0].result);
          const existing = await begin();
          assert.deepEqual(
            existing,
            { outcome: 'existing', receipt },
            `a replayed ${item.kind} begin answers the same receipt`,
          );
          assert.deepEqual(await begin(), existing);
        }
      });
    },
  );

  await check(
    'G5: the runtime executes each kept function and PUBLIC executes none',
    async () => {
      for (const signature of KEPT_SIGNATURES) {
        assert.notEqual(
          (
            await migrator.query('SELECT to_regprocedure($1) AS signature', [
              signature,
            ])
          ).rows[0].signature,
          null,
          `${signature} remains`,
        );
        assert.equal(
          (
            await migrator.query(
              `SELECT has_function_privilege($1,$2,'EXECUTE') AS allowed`,
              [runtimeRole, signature],
            )
          ).rows[0].allowed,
          true,
          `the runtime executes ${signature}`,
        );
        assert.equal(
          (
            await migrator.query(
              `SELECT has_function_privilege('public',$1,'EXECUTE') AS allowed`,
              [signature],
            )
          ).rows[0].allowed,
          false,
          `PUBLIC executes no ${signature}`,
        );
      }
    },
  );

  if (failures.length)
    throw new Error(
      `Device preview cleanup checks failed: ${failures.join(' | ')}`,
    );
  return [
    ...results,
    `device preview cleanup: pass (${results.length} checks)`,
  ];
}
