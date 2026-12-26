import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { clearJobs } from './job-cleanup.mjs';

/**
 * K5: the user inventory tables, the schema cache, and the typed read gate of the refresh path.
 * A device refresh needs devices:read and a user refresh needs users:read (document A section 8).
 */
export async function qualifyUserInventory({
  runtime,
  migrator,
  issuer,
  connect,
  close,
  password,
}) {
  const connection = (
    await migrator.query('SELECT * FROM cc.google_connection')
  ).rows[0];
  const customer = connection.customer_id;
  const wasActive = connection.active;
  await migrator.query('UPDATE cc.google_connection SET active=true');
  const principals = [];
  const jobs = [];
  const results = [];
  const failures = [];
  const result = (text, values = []) =>
    runtime.query(text, values).then((rows) => rows.rows[0]?.result);
  const adminRow = (text, values = []) =>
    migrator.query(text, values).then((rows) => rows.rows[0]);
  const role = (await runtime.query('SELECT current_user AS name')).rows[0]
    .name;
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
  const rejects = async (promise, code) => {
    try {
      await promise;
    } catch (error) {
      if (code && error.code !== code)
        throw new Error(
          `error ${error.code} instead of ${code}: ${error.message}`,
        );
      return error;
    }
    throw new Error(`expected a rejection ${code ?? ''}`);
  };
  const createPrincipal = async (label, grants) => {
    const id = randomUUID();
    await migrator.query(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
      [id, issuer, `k5-${label}-${id}`, `K5 ${label}`],
    );
    for (const [action, scope] of grants)
      await migrator.query(
        'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
        [id, action, JSON.stringify(scope)],
      );
    principals.push(id);
    return id;
  };
  const platformGrant = (action) => [action, { kind: 'platform' }];
  const targetsFor = (actor, type, ids) =>
    result('SELECT cc.sync_job_targets($1,1,$2,$3,$4) AS result', [
      actor,
      customer,
      type,
      JSON.stringify(ids),
    ]);
  const createJob = async (actor, type, ids) => {
    const job = randomUUID();
    const targets = await targetsFor(actor, type, ids);
    const created = await result(
      'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
      [
        actor,
        1,
        customer,
        job,
        type === 'device' ? 'deviceSync' : 'userSync',
        'job_execution',
        targets.ids.length,
        targets.paths,
        randomUUID(),
        null,
        null,
      ],
    );
    if (created?.jobId) jobs.push(created.jobId);
    return { ...created, targets };
  };
  const countEntityJobs = async (type) =>
    Number(
      (
        await adminRow(
          "SELECT count(*) AS count FROM cc.jobs WHERE customer_id=$1 AND entity_type=$2 AND type IN ('deviceSync','userSync')",
          [customer, type],
        )
      ).count,
    );
  try {
    const devicesOnly = await createPrincipal('devices-only', [
      platformGrant('devices:read'),
    ]);
    const usersOnly = await createPrincipal('users-only', [
      platformGrant('users:read'),
    ]);

    await check(
      'a fresh database runs every migration through 094',
      async () => {
        const ids = (
          await migrator.query(
            'SELECT id FROM cc.schema_migrations ORDER BY id',
          )
        ).rows.map((row) => row.id);
        assert.deepEqual(ids.slice(-54), [
          '043-sync-by-id-jobs',
          '044-device-job-steps',
          '045-device-command-jobs',
          '046-export-jobs',
          '046-full-sync-jobs',
          '046-job-schedules',
          '047-job-execution-detail',
          '048-user-write-jobs',
          '049-sync-cleanup',
          '050-job-schedule-runs',
          '051-system-schedule-start',
          '051-user-value-jobs',
          '052-directory-sync-jobs',
          '053-import-validation-jobs',
          '054-device-preview-files',
          '055-user-schema-sync-jobs',
          '057-job-schedule-reads',
          '058-import-apply-jobs',
          '059-entity-held',
          '060-file-job-cleanup',
          '061-batch-pipeline-cleanup',
          '062-device-preview-cleanup',
          '063-user-write-cleanup',
          '064-poll-round-counts',
          '065-run-action-permissions',
          '066-audit-permission',
          '067-run-subject',
          '068-platform-actions',
          '069-entity-job-index',
          '070-soft-delete-access',
          '071-soft-delete-jobs',
          '072-soft-delete-entities',
          '073-soft-delete-credentials',
          '074-audit-records-read',
          '075-report-job-types',
          '076-job-send-admission',
          '077-batch-scope-screen',
          '078-recorded-job-values',
          '079-preview-scope-revision',
          '080-device-write-scope',
          '081-import-scope',
          '082-user-write-scope',
          '083-job-target-paths',
          '084-job-visibility',
          '085-job-visible-drop',
          '086-asset-scope-kinds',
          '087-user-protection',
          '088-user-account-jobs',
          '089-user-password-reset',
          '090-result-counts',
          '091-user-export-jobs',
          '092-user-import-jobs',
          '093-user-export-plan',
          '094-job-end-check',
        ]);
        assert.equal(ids.length, 98);
      },
    );

    await check(
      'the user inventory holds its tables, indexes, and record version',
      async () => {
        for (const table of [
          'cc.users',
          'cc.user_sync_state',
          'cc.user_attribute_categories',
        ])
          assert.notEqual(
            (await adminRow('SELECT to_regclass($1) AS name', [table])).name,
            null,
            `${table} exists`,
          );
        const indexes = (
          await migrator.query(
            "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname='cc' AND tablename='users'",
          )
        ).rows;
        for (const index of [
          'users_name',
          'users_email',
          'users_org_unit',
          'users_last_login',
          'users_freshness',
          'users_custom_schemas',
        ])
          assert.ok(
            indexes.some((row) => row.indexname === index),
            `${index} exists`,
          );
        assert.match(
          indexes.find((row) => row.indexname === 'users_custom_schemas')
            .indexdef,
          /gin .*jsonb_path_ops/,
        );
        await migrator.query(
          'INSERT INTO cc.users(customer_id,user_id,primary_email,org_unit_path,suspended,archived,two_step_enrolled,custom_schemas,last_entity_sync) VALUES($1,$2,$3,$4,false,false,true,$5,clock_timestamp())',
          [
            customer,
            '107000000000000000001',
            'robin.avery@example.org',
            '/Students/Grade 7',
            JSON.stringify({ StudentInfo: { Homeroom: 'B12' } }),
          ],
        );
        const version = async () =>
          Number(
            (
              await adminRow(
                'SELECT record_version FROM cc.users WHERE customer_id=$1 AND user_id=$2',
                [customer, '107000000000000000001'],
              )
            ).record_version,
          );
        assert.equal(await version(), 1);
        await migrator.query(
          'UPDATE cc.users SET title=$2 WHERE customer_id=$1 AND user_id=$3',
          [customer, 'Science lead', '107000000000000000001'],
        );
        assert.equal(await version(), 2);
        await migrator.query(
          'UPDATE cc.users SET title=title WHERE customer_id=$1 AND user_id=$2',
          [customer, '107000000000000000001'],
        );
        assert.equal(
          await version(),
          2,
          'An update that changes nothing keeps the version.',
        );
        await rejects(
          migrator.query(
            'UPDATE cc.users SET custom_schemas=$3 WHERE customer_id=$1 AND user_id=$2',
            [customer, '107000000000000000001', JSON.stringify([])],
          ),
        );
        await migrator.query(
          'DELETE FROM cc.users WHERE customer_id=$1 AND user_id=$2',
          [customer, '107000000000000000001'],
        );
      },
    );

    await check(
      'the schema cache holds one row for each category and its fields',
      async () => {
        const fields = [
          {
            fieldId: '00f1',
            fieldName: 'Homeroom',
            displayName: 'Homeroom',
            fieldType: 'STRING',
            multiValued: false,
            indexed: true,
            readAccessType: 'ADMINS_AND_SELF',
          },
        ];
        const insert = (schemaId, schemaName) =>
          migrator.query(
            'INSERT INTO cc.user_attribute_categories(customer_id,schema_id,schema_name,display_name,etag,fields) VALUES($1,$2,$3,$4,$5,$6)',
            [
              customer,
              schemaId,
              schemaName,
              'Student information',
              '"abc123"',
              JSON.stringify(fields),
            ],
          );
        await insert('schem-1', 'StudentInfo');
        assert.deepEqual(
          (
            await adminRow(
              'SELECT fields FROM cc.user_attribute_categories WHERE customer_id=$1 AND schema_id=$2',
              [customer, 'schem-1'],
            )
          ).fields,
          fields,
        );
        await rejects(insert('schem-2', 'StudentInfo'));
        await rejects(
          migrator.query(
            'INSERT INTO cc.user_attribute_categories(customer_id,schema_id,schema_name,display_name,fields) VALUES($1,$2,$3,$4,$5)',
            [customer, 'schem-3', 'Student Info', 'Student information', '[]'],
          ),
        );
        await migrator.query(
          'DELETE FROM cc.user_attribute_categories WHERE customer_id=$1',
          [customer],
        );
      },
    );

    const userJobsBefore = await countEntityJobs('user');
    const deviceJobsBefore = await countEntityJobs('device');

    await check(
      'a principal with only devices:read lists no user refresh job',
      async () => {
        const denied = await rejects(
          result('SELECT cc.entity_job_reader($1,1,$2) AS result', [
            devicesOnly,
            'user',
          ]),
          '42501',
        );
        assert.equal(denied.message, 'User read authority is required.');
        const creation = await rejects(
          createJob(devicesOnly, 'user', ['107000000000000000001']),
          '42501',
        );
        assert.equal(creation.message, 'User read authority is required.');
        assert.equal(await countEntityJobs('user'), userJobsBefore);
        const created = await createJob(usersOnly, 'user', [
          '107000000000000000001',
          '107000000000000000002',
        ]);
        const stored = await adminRow(
          'SELECT entity_type,type,target_count FROM cc.jobs WHERE job_id=$1',
          [created.jobId],
        );
        assert.equal(stored.entity_type, 'user');
        assert.equal(stored.type, 'userSync');
        assert.equal(stored.target_count, 2);
        assert.equal(await countEntityJobs('user'), userJobsBefore + 1);
        // The jobs list applies cc.job_visible, so a devices:read-only principal lists no user job.
        const visible = (actor, requester) =>
          adminRow(
            'SELECT cc.job_visible($1,1,$2,$3,NULL::text[]) AS visible',
            [actor, customer, requester],
          ).then((row) => row.visible);
        assert.equal(await visible(devicesOnly, usersOnly), false);
        assert.equal(await visible(usersOnly, usersOnly), true);
      },
    );

    await check(
      'a principal with only users:read starts no device refresh job',
      async () => {
        const denied = await rejects(
          createJob(usersOnly, 'device', ['k5-device-1']),
          '42501',
        );
        assert.equal(denied.message, 'Device read authority is required.');
        assert.equal(await countEntityJobs('device'), deviceJobsBefore);
        const created = await createJob(devicesOnly, 'device', ['k5-device-1']);
        const stored = await adminRow(
          'SELECT entity_type,type,target_count FROM cc.jobs WHERE job_id=$1',
          [created.jobId],
        );
        assert.equal(stored.entity_type, 'device');
        assert.equal(stored.type, 'deviceSync');
        assert.equal(stored.target_count, 1);
        assert.equal(await countEntityJobs('device'), deviceJobsBefore + 1);
      },
    );

    await check(
      'a refresh records target paths from the inventory of its entity type',
      async () => {
        const userId = `k7-user-${randomUUID().slice(0, 8)}`;
        const deviceId = `k7-device-${randomUUID().slice(0, 8)}`;
        const missingId = `k7-missing-${randomUUID().slice(0, 8)}`;
        const userPath = '/Students/Grade 7';
        const devicePath = '/Schools/North';
        const syncedAt = new Date().toISOString();
        assert.equal(
          await result('SELECT cc.upsert_users($1,$2,$3) AS result', [
            customer,
            JSON.stringify([
              {
                userId,
                primaryEmail: `${userId}@example.org`,
                orgUnitPath: userPath,
                suspended: false,
                archived: false,
                twoStepEnrolled: true,
                isAdmin: false,
                isDelegatedAdmin: false,
              },
            ]),
            syncedAt,
          ]),
          1,
          'The fixture user is stored.',
        );
        assert.equal(
          await result('SELECT cc.upsert_devices($1,$2,$3) AS result', [
            customer,
            JSON.stringify([
              {
                deviceId,
                serialNumber: `SN-${deviceId}`,
                model: 'Lenovo 100e Gen 4',
                assetTag: `HS-${deviceId}`,
                orgUnitPath: devicePath,
                lastContact: '2026-10-05T12:00:00.000Z',
                annotatedLocation: null,
                notes: null,
                status: 'ACTIVE',
              },
            ]),
            syncedAt,
          ]),
          1,
          'The fixture device is stored.',
        );
        const targetPaths = (jobId) =>
          adminRow(
            'SELECT target_org_unit_paths FROM cc.jobs WHERE job_id=$1',
            [jobId],
          ).then((row) => row.target_org_unit_paths);
        try {
          const userJob = await createJob(usersOnly, 'user', [userId]);
          assert.deepEqual(userJob.targets.ids, [userId]);
          assert.deepEqual(userJob.targets.paths, [userPath]);
          assert.deepEqual(await targetPaths(userJob.jobId), [userPath]);
          const deviceJob = await createJob(devicesOnly, 'device', [deviceId]);
          assert.deepEqual(deviceJob.targets.ids, [deviceId]);
          assert.deepEqual(deviceJob.targets.paths, [devicePath]);
          assert.deepEqual(await targetPaths(deviceJob.jobId), [devicePath]);
          // A user refresh reads cc.users only. A device ID never borrows a device path.
          const crossJob = await createJob(usersOnly, 'user', [deviceId]);
          assert.deepEqual(crossJob.targets.ids, [deviceId]);
          assert.equal(crossJob.targets.paths, null);
          assert.equal(await targetPaths(crossJob.jobId), null);
          // A device refresh reads cc.devices only. A user ID never borrows a user path.
          const crossDeviceJob = await createJob(devicesOnly, 'device', [
            userId,
          ]);
          assert.deepEqual(crossDeviceJob.targets.ids, [userId]);
          assert.equal(crossDeviceJob.targets.paths, null);
          assert.equal(await targetPaths(crossDeviceJob.jobId), null);
          // A missing target keeps its ID and makes the whole path list NULL.
          const missingJob = await createJob(usersOnly, 'user', [missingId]);
          assert.deepEqual(missingJob.targets.ids, [missingId]);
          assert.equal(missingJob.targets.paths, null);
          assert.equal(await targetPaths(missingJob.jobId), null);
        } finally {
          // The later full-sync and device checks read the whole inventory.
          await migrator.query(
            'DELETE FROM cc.users WHERE customer_id=$1 AND user_id=$2',
            [customer, userId],
          );
          await migrator.query(
            'DELETE FROM cc.devices WHERE customer_id=$1 AND device_id=$2',
            [customer, deviceId],
          );
        }
      },
    );

    await check(
      'the users:read action takes the platform scope only',
      async () => {
        const action = await adminRow(
          'SELECT scope_kinds FROM cc.application_actions WHERE action=$1',
          ['users:read'],
        );
        assert.deepEqual(action.scope_kinds, ['platform']);
        await migrator.query(
          'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
          [devicesOnly, 'users:read', JSON.stringify({ kind: 'platform' })],
        );
        await rejects(
          migrator.query(
            'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
            [
              devicesOnly,
              'users:read',
              JSON.stringify({
                kind: 'school',
                customerId: customer,
                schoolId: randomUUID(),
              }),
            ],
          ),
        );
        await migrator.query(
          "DELETE FROM cc.application_grants WHERE principal_id=$1 AND action='users:read'",
          [devicesOnly],
        );
      },
    );

    await check(
      'the runtime reads the gate and writes no user row',
      async () => {
        assert.equal(
          (
            await adminRow(
              'SELECT has_function_privilege($1,$2,$3) AS allowed',
              [role, 'cc.entity_job_reader(uuid,integer,text)', 'EXECUTE'],
            )
          ).allowed,
          true,
          'The runtime calls the typed gate.',
        );
        assert.equal(
          (
            await adminRow(
              'SELECT has_function_privilege($1,$2,$3) AS allowed',
              [role, 'cc.bump_user_record_version()', 'EXECUTE'],
            )
          ).allowed,
          false,
          'The trigger function stays with the migrator.',
        );
        await rejects(
          runtime.query(
            'INSERT INTO cc.users(customer_id,user_id,primary_email,org_unit_path,suspended,archived,two_step_enrolled,last_entity_sync) VALUES($1,$2,$3,$4,false,false,true,clock_timestamp())',
            [
              customer,
              '107000000000000000009',
              'writer@example.org',
              '/Students',
            ],
          ),
          '42501',
        );
        await rejects(runtime.query('SELECT cc.bump_user_record_version()'));
      },
    );

    await check(
      'the typed gate keeps PUBLIC out and refuses an untrusted role',
      async () => {
        const acl = await adminRow(
          `SELECT p.proacl IS NOT NULL AS acl_set,
            NOT EXISTS(SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee=0) AS no_public_grant
           FROM pg_proc p
           WHERE p.oid=to_regprocedure('cc.entity_job_reader(uuid,integer,text)')`,
        );
        assert.equal(acl.acl_set, true, 'The gate records an explicit ACL.');
        assert.equal(
          acl.no_public_grant,
          true,
          'The gate grants PUBLIC no EXECUTE.',
        );
        // A role with schema USAGE and no function grant is refused by the database.
        const name = `cc-k5-outsider-${randomUUID().slice(0, 8)}`;
        const adminSession = await connect('postgres', 'cc-app');
        let outsider;
        let created = false;
        try {
          await adminSession.query(
            `CREATE ROLE "${name}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`,
          );
          created = true;
          await adminSession.query(
            `GRANT CONNECT ON DATABASE "cc-app" TO "${name}"`,
          );
          await adminSession.query(`GRANT USAGE ON SCHEMA cc TO "${name}"`);
          outsider = await connect(name, 'cc-app');
          const granted = await outsider.query(
            `SELECT has_function_privilege(current_user,'cc.entity_job_reader(uuid,integer,text)','EXECUTE') AS granted`,
          );
          assert.equal(
            granted.rows[0].granted,
            false,
            'The gate grants an outsider no EXECUTE.',
          );
          const denied = await rejects(
            outsider.query('SELECT cc.entity_job_reader($1,1,$2) AS result', [
              usersOnly,
              'user',
            ]),
            '42501',
          );
          assert.match(
            denied.message,
            /permission denied for function entity_job_reader/,
          );
        } finally {
          if (outsider !== undefined) await close(outsider);
          if (created) {
            await adminSession.query(
              `REVOKE CONNECT ON DATABASE "cc-app" FROM "${name}"`,
            );
            await adminSession.query(
              `REVOKE USAGE ON SCHEMA cc FROM "${name}"`,
            );
            await adminSession.query(`DROP ROLE "${name}"`);
          }
          const remaining = (
            await adminSession.query(
              'SELECT rolname FROM pg_roles WHERE rolname=$1',
              [name],
            )
          ).rowCount;
          assert.equal(remaining, 0, 'the temporary role remains');
          await close(adminSession);
        }
      },
    );
    await check(
      'a full user sync stores raw customSchemas and marks a missing user removed',
      async () => {
        const jobId = randomUUID();
        const correlationId = randomUUID();
        await result(
          'SELECT cc.create_full_sync_job($1,$2,$3,$4,$5,$6,$7,$8) AS result',
          [
            usersOnly,
            1,
            customer,
            jobId,
            'userFullSync',
            'job_execution',
            correlationId,
            null,
          ],
        );
        jobs.push(jobId);
        await migrator.query(
          'INSERT INTO cc.users(customer_id,user_id,primary_email,org_unit_path,suspended,archived,two_step_enrolled,custom_schemas,last_entity_sync) VALUES($1,$2,$3,$4,false,false,true,$5,clock_timestamp())',
          [
            customer,
            '107000000000000000002',
            'gone@example.org',
            '/Students',
            JSON.stringify({}),
          ],
        );
        const observedAt = (
          await adminRow('SELECT clock_timestamp()::text AS now')
        ).now;
        const raw = { StudentInfo: { GradeLevel: 7, Homeroom: 'B12' } };
        const written = await result(
          'SELECT cc.upsert_users($1,$2,$3) AS result',
          [
            customer,
            JSON.stringify([
              {
                userId: '107000000000000000001',
                primaryEmail: 'robin.avery@example.org',
                orgUnitPath: '/Students/Grade 7',
                givenName: 'Robin',
                familyName: 'Avery',
                fullName: 'Robin Avery',
                suspended: false,
                suspensionReason: null,
                archived: false,
                lastLoginTime: null,
                creationTime: null,
                twoStepEnrolled: true,
                isAdmin: false,
                isDelegatedAdmin: false,
                department: null,
                title: null,
                aliases: [],
                customSchemas: raw,
              },
            ]),
            observedAt,
          ],
        );
        assert.equal(written, 1);
        const removed = await result(
          'SELECT cc.soft_delete_users($1,$2,$3) AS result',
          [customer, JSON.stringify(['107000000000000000002']), observedAt],
        );
        assert.deepEqual(removed, ['107000000000000000002']);
        const recorded = await result(
          'SELECT cc.record_full_sync($1,$2,$3,$4) AS result',
          [customer, jobId, observedAt, null],
        );
        assert.equal(Number(recorded.count), 1);
        const state = await adminRow(
          'SELECT user_count FROM cc.user_sync_state WHERE customer_id=$1',
          [customer],
        );
        assert.equal(state.user_count, 1);
        const sync = await result(
          'SELECT cc.user_sync_projection($1) AS result',
          [customer],
        );
        assert.equal(sync.failure, null);
        const kept = await adminRow(
          'SELECT primary_email,custom_schemas,removed_at FROM cc.users WHERE customer_id=$1 AND user_id=$2',
          [customer, '107000000000000000001'],
        );
        assert.equal(kept.primary_email, 'robin.avery@example.org');
        assert.deepEqual(kept.custom_schemas, raw);
        assert.equal(kept.removed_at, null);
        const gone = await adminRow(
          'SELECT removed_at FROM cc.users WHERE customer_id=$1 AND user_id=$2',
          [customer, '107000000000000000002'],
        );
        assert.notEqual(
          gone.removed_at,
          null,
          'A user that Google no longer returns stays with removed_at.',
        );
        const records = await result(
          'SELECT cc.page_user_records($1,$2,$3) AS result',
          [customer, '', 1000],
        );
        assert.deepEqual(
          records.map((entry) => entry.record.userId),
          ['107000000000000000001'],
          'Removed users stay out of the page.',
        );
        assert.deepEqual(records[0].record.customSchemas, raw);
        const listingStart = (
          await adminRow('SELECT clock_timestamp()::text AS now')
        ).now;
        const pageIds = await result(
          'SELECT cc.page_cached_entity_ids($1,$2,$3,$4,$5) AS result',
          [customer, 'user', listingStart, '', 1000],
        );
        assert.deepEqual(
          pageIds.filter((id) => id !== '107000000000000000001'),
          ['107000000000000000002'],
        );
      },
    );

    await check(
      'both user upserts write the admin flags, and an older observation never changes them',
      async () => {
        // Each migration file that replaces `cc.upsert_users` keeps both flags written.
        for (const file of [
          '020-user-sync.sql',
          '026-user-category-jobs.sql',
          '088-user-account-jobs.sql',
        ]) {
          const sql = await readFile(
            new URL(`./migrations/${file}`, import.meta.url),
            'utf8',
          );
          assert.match(sql, /is_admin=EXCLUDED\.is_admin/);
          assert.match(sql, /is_delegated_admin=EXCLUDED\.is_delegated_admin/);
        }
        const userId = `k5-admin-${randomUUID().slice(0, 8)}`;
        const page = (flags) =>
          JSON.stringify([
            {
              userId,
              primaryEmail: `${userId}@example.org`,
              orgUnitPath: '/Staff',
              suspended: false,
              archived: false,
              twoStepEnrolled: true,
              ...flags,
            },
          ]);
        const at = (offsetSeconds) =>
          new Date(Date.now() + offsetSeconds * 1000).toISOString();
        const stored = () =>
          adminRow(
            'SELECT is_admin,is_delegated_admin,record_version FROM cc.users WHERE customer_id=$1 AND user_id=$2',
            [customer, userId],
          );
        try {
          assert.equal(
            await result('SELECT cc.upsert_users($1,$2,$3) AS result', [
              customer,
              page({ isAdmin: true, isDelegatedAdmin: false }),
              at(0),
            ]),
            1,
            'The first observation stores the user.',
          );
          const created = await stored();
          assert.equal(created.is_admin, true);
          assert.equal(created.is_delegated_admin, false);
          assert.equal(Number(created.record_version), 1);
          // The Redis record carries both flags.
          const [entry] = await result(
            'SELECT cc.read_user_records($1,$2) AS result',
            [customer, JSON.stringify([userId])],
          );
          assert.equal(entry.record.isAdmin, true);
          assert.equal(entry.record.isDelegatedAdmin, false);
          // A flag change raises the record version, with no trigger edit.
          assert.equal(
            await result('SELECT cc.upsert_users($1,$2,$3) AS result', [
              customer,
              page({ isAdmin: false, isDelegatedAdmin: true }),
              at(60),
            ]),
            1,
            'A newer observation replaces both flags.',
          );
          const changed = await stored();
          assert.equal(changed.is_admin, false);
          assert.equal(changed.is_delegated_admin, true);
          assert.equal(Number(changed.record_version), 2);
          // An older observation never changes a stored flag.
          assert.equal(
            await result('SELECT cc.upsert_users($1,$2,$3) AS result', [
              customer,
              page({ isAdmin: true, isDelegatedAdmin: true }),
              at(-60),
            ]),
            0,
            'An older observation writes no row.',
          );
          const kept = await stored();
          assert.equal(kept.is_admin, false);
          assert.equal(kept.is_delegated_admin, true);
          assert.equal(Number(kept.record_version), 2);
        } finally {
          await migrator.query(
            'DELETE FROM cc.users WHERE customer_id=$1 AND user_id=$2',
            [customer, userId],
          );
        }
      },
    );

    await check(
      '020 grants EXECUTE to the runtime and keeps PUBLIC and an outsider out',
      async () => {
        for (const signature of [
          'cc.upsert_users(text,jsonb,timestamp with time zone)',
          'cc.soft_delete_users(text,jsonb,timestamp with time zone)',
          'cc.page_user_records(text,text,integer)',
          'cc.user_sync_projection(text)',
        ])
          assert.equal(
            (
              await adminRow(
                'SELECT has_function_privilege($1,$2,$3) AS allowed',
                [role, signature, 'EXECUTE'],
              )
            ).allowed,
            true,
            `The runtime executes ${signature}.`,
          );
        assert.equal(
          (
            await adminRow(
              'SELECT has_function_privilege($1,$2,$3) AS allowed',
              [role, 'cc.user_record(cc.users)', 'EXECUTE'],
            )
          ).allowed,
          false,
          'The runtime holds no direct EXECUTE on cc.user_record(cc.users).',
        );
        const acl = await adminRow(
          `SELECT p.proacl IS NOT NULL AS acl_set,
            NOT EXISTS(SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee=0) AS no_public_grant
           FROM pg_proc p
           WHERE p.oid=to_regprocedure('cc.upsert_users(text,jsonb,timestamp with time zone)')`,
        );
        assert.equal(acl.acl_set, true);
        assert.equal(acl.no_public_grant, true);
        const name = `cc-k7-outsider-${randomUUID().slice(0, 8)}`;
        const adminSession = await connect('postgres', 'cc-app');
        let outsider;
        let created = false;
        try {
          await adminSession.query(
            `CREATE ROLE "${name}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`,
          );
          created = true;
          await adminSession.query(
            `GRANT CONNECT ON DATABASE "cc-app" TO "${name}"`,
          );
          await adminSession.query(`GRANT USAGE ON SCHEMA cc TO "${name}"`);
          outsider = await connect(name, 'cc-app');
          const denied = await rejects(
            outsider.query(
              'SELECT cc.upsert_users($1,$2::jsonb,clock_timestamp()) AS result',
              [customer, '[]'],
            ),
            '42501',
          );
          assert.match(
            denied.message,
            /permission denied for function upsert_users/,
          );
        } finally {
          if (outsider !== undefined) await close(outsider);
          if (created) {
            await adminSession.query(
              `REVOKE CONNECT ON DATABASE "cc-app" FROM "${name}"`,
            );
            await adminSession.query(
              `REVOKE USAGE ON SCHEMA cc FROM "${name}"`,
            );
            await adminSession.query(`DROP ROLE "${name}"`);
          }
          const remaining = (
            await adminSession.query(
              'SELECT rolname FROM pg_roles WHERE rolname=$1',
              [name],
            )
          ).rowCount;
          assert.equal(remaining, 0, 'the temporary role remains');
          await close(adminSession);
        }
      },
    );
  } finally {
    try {
      await clearJobs(migrator, 'job_id=ANY($1::uuid[])', [jobs]);
      await migrator.query(
        'DELETE FROM cc.application_grants WHERE principal_id=ANY($1::uuid[])',
        [principals],
      );
      // Audit card 3: security events stay, and so do the principals they name (eng-lead
      // ruling P4).
      await migrator.query(
        `DELETE FROM cc.application_principals p
          WHERE p.id=ANY($1::uuid[]) AND NOT EXISTS (
            SELECT 1 FROM cc.security_events e
              WHERE e.actor_id=p.id OR e.target_id=p.id)`,
        [principals],
      );
      await migrator.query('DELETE FROM cc.users WHERE customer_id=$1', [
        customer,
      ]);
      await migrator.query(
        'DELETE FROM cc.user_sync_state WHERE customer_id=$1',
        [customer],
      );
      await migrator.query(
        'DELETE FROM cc.user_attribute_categories WHERE customer_id=$1',
        [customer],
      );
      await migrator.query('UPDATE cc.google_connection SET active=$1', [
        wasActive,
      ]);
    } catch {
      /* A failed cleanup leaves fixture rows in a disposable database. */
    }
  }
  if (failures.length)
    throw new Error(`User inventory checks failed: ${failures.join(' | ')}`);
  return results;
}
