import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { loadMigrations, migrate } from './index.mjs';

/**
 * Slice 9d: the old file-job tables and functions are gone, the Sheet export credential stays,
 * and the cancel of a file job is refused (design sections 4.5, 4.6, and 14).
 *
 * G1  Drop: `pg_proc` holds no function of Ruling 1, and `to_regclass` answers null for the six
 *     tables. No function body of schema `cc` names a dropped object after its `--` comments
 *     are stripped.
 * G2  Fresh installation: `migrate()` on an empty database runs every migration and every grant
 *     block.
 * G3  Export credential: the runtime role executes `cc.device_export_credential`. A person
 *     without the three export actions gets 42501. PUBLIC executes no function of the block.
 * G4  Cancel: `cc.request_job_cancel` refuses a typeless `device-export` row and a typeless
 *     `device-import` row with 22023. It writes no row and no security event. A typeless
 *     `user-attribute-update` row keeps its base answer.
 */

const DROPPED_FUNCTIONS = [
  'cc.create_device_export_job',
  'cc.create_device_import_job',
  'cc.claim_device_export_job',
  'cc.claim_device_import_job',
  'cc.renew_device_export_job',
  'cc.renew_device_import_job',
  'cc.store_device_import_lines',
  'cc.store_device_import_source',
  'cc.finish_device_export_job',
  'cc.start_device_export_sheet',
  'cc.finish_device_import_job',
  'cc.recover_device_file_jobs',
  'cc.cancel_device_import_plan',
  'cc.lock_device_import_plan',
  'cc.mark_device_import_changes',
  'cc.link_device_import_jobs',
];

const DROPPED_TABLES = [
  'device_export_targets',
  'device_export_jobs',
  'device_import_warnings',
  'device_import_rejections',
  'device_import_changes',
  'device_import_jobs',
];

const KEPT_SIGNATURE = 'cc.device_export_credential(uuid,integer,text,integer)';

const ENVELOPE = {
  format: 1,
  keyId: 'test-key',
  iv: 'abcdefghijklmnop',
  tag: 'abcdefghijklmnopqrstuv',
  ciphertext: 'Zml4dHVyZQ',
};

export async function qualifyFileJobCleanup({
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
  const adminRow = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows[0]);
  const runtimeRole = (await runtime.query('SELECT current_user AS name'))
    .rows[0].name;

  const withScratch = async (run) => {
    const admin = await connect('postgres', 'postgres');
    const name = `cc-060-${randomUUID()}`;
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
    const customer = `C060${label}${randomUUID().replaceAll('-', '').slice(0, 6)}`;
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

  /** One typeless header of the named kind, as an old-model row looks. */
  const seedTypelessJob = async (
    sql,
    {
      customer,
      principal,
      kind,
      prefix,
      sequence,
      entityType = 'device',
      scopeKind = 'rows',
      status = 'running',
    },
  ) => {
    const jobId = randomUUID();
    const displayId = (
      await sql.query(
        `SELECT cc.job_display_id($1,nextval($2::regclass)) AS id`,
        [prefix, sequence],
      )
    ).rows[0].id;
    await sql.query(
      `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,
         requested_by,generation,target_count,correlation_id,created_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,1,1,$9,clock_timestamp())`,
      [
        jobId,
        displayId,
        customer,
        kind,
        scopeKind,
        entityType,
        status,
        principal,
        randomUUID(),
      ],
    );
    return { jobId, displayId };
  };

  const jobSnapshot = async (sql, jobId) =>
    (
      await sql.query(
        'SELECT to_jsonb(j) AS row FROM cc.jobs j WHERE j.job_id=$1',
        [jobId],
      )
    ).rows[0].row;

  await check(
    'G1: no function or table of the removal list remains',
    async () => {
      const functions = await migrator.query(
        `SELECT p.proname,p.oid::regprocedure::text AS signature
           FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
          WHERE n.nspname='cc' AND p.proname=ANY($1::text[])
          ORDER BY 1,2`,
        [DROPPED_FUNCTIONS.map((name) => name.slice('cc.'.length))],
      );
      assert.deepEqual(
        functions.rows,
        [],
        'no dropped function overload remains',
      );
      for (const table of DROPPED_TABLES) {
        const found = await adminRow('SELECT to_regclass($1)::text AS name', [
          `cc.${table}`,
        ]);
        assert.equal(found.name, null, `${table} is gone`);
      }
      const blocked = [
        ...new Set([
          ...DROPPED_FUNCTIONS.map((name) => name.slice('cc.'.length)),
          ...DROPPED_TABLES,
        ]),
      ];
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
              [runtimeRole, KEPT_SIGNATURE],
            )
          ).rows[0].allowed,
          true,
          `the fresh install grants ${KEPT_SIGNATURE}`,
        );
      });
    },
  );

  await check(
    'G3: the runtime executes the export credential, a person without the three actions gets 42501, and PUBLIC holds nothing',
    async () => {
      await withScratch(async ({ sql, runtime: scratchRuntime }) => {
        assert.notEqual(
          (
            await sql.query('SELECT to_regprocedure($1) AS signature', [
              KEPT_SIGNATURE,
            ])
          ).rows[0].signature,
          null,
          'the export credential remains',
        );
        assert.equal(
          (
            await sql.query(
              `SELECT has_function_privilege('cc-app',$1,'EXECUTE') AS allowed`,
              [KEPT_SIGNATURE],
            )
          ).rows[0].allowed,
          true,
          'the runtime executes the export credential',
        );
        assert.equal(
          (
            await sql.query(
              `SELECT has_function_privilege('public',$1,'EXECUTE') AS allowed`,
              [KEPT_SIGNATURE],
            )
          ).rows[0].allowed,
          false,
          'PUBLIC executes no function of the block',
        );
        const { customer, principal } = await seedCustomer(sql, 'Cred');
        await seedGrant(sql, principal, 'devices:read', customer);
        await seedGrant(sql, principal, 'devices:bulk-actions', customer);
        await assert.rejects(
          () =>
            scratchRuntime.query(
              'SELECT cc.device_export_credential($1,1,$2,1) AS result',
              [principal, customer],
            ),
          (error) => {
            assert.equal(error.code, '42501');
            assert.equal(error.message, 'Export devices requires permission.');
            return true;
          },
        );
      });
    },
  );

  await check(
    'G4: the cancel refuses a typeless export and import row, writes nothing, and keeps the value-job answer',
    async () => {
      await withScratch(async ({ sql, runtime: scratchRuntime }) => {
        const { customer, principal } = await seedCustomer(sql, 'Cancel');
        const exported = await seedTypelessJob(sql, {
          customer,
          principal,
          kind: 'device-export',
          prefix: 'EXP',
          sequence: 'cc.job_number_exp',
        });
        const imported = await seedTypelessJob(sql, {
          customer,
          principal,
          kind: 'device-import',
          prefix: 'IMP',
          sequence: 'cc.job_number_imp',
        });
        for (const { jobId, displayId } of [exported, imported]) {
          const before = await jobSnapshot(sql, jobId);
          const correlation = randomUUID();
          await assert.rejects(
            () =>
              scratchRuntime.query(
                'SELECT cc.request_job_cancel($1,$2,$3,$4,$5) AS result',
                [principal, 1, customer, displayId, correlation],
              ),
            (error) => {
              assert.equal(error.code, '22023');
              return true;
            },
          );
          assert.deepEqual(
            await jobSnapshot(sql, jobId),
            before,
            `${displayId} is unchanged`,
          );
          assert.equal(
            (
              await sql.query(
                `SELECT count(*)::int AS count FROM cc.security_events
                  WHERE actor_id=$1 OR correlation_id=$2`,
                [principal, correlation],
              )
            ).rows[0].count,
            0,
            `${displayId} writes no security event`,
          );
        }
        // A typeless value job keeps its base answer: the cancel reaches its kind branch and
        // refuses because the job holds no eligible target, before any lock or write.
        const valueJob = await seedTypelessJob(sql, {
          customer,
          principal,
          kind: 'user-attribute-update',
          prefix: 'UAT',
          sequence: 'cc.job_number_uat',
          entityType: 'user',
          scopeKind: 'devices',
        });
        const beforeValue = await jobSnapshot(sql, valueJob.jobId);
        const correlation = randomUUID();
        await assert.rejects(
          () =>
            scratchRuntime.query(
              'SELECT cc.request_job_cancel($1,$2,$3,$4,$5) AS result',
              [principal, 1, customer, valueJob.displayId, correlation],
            ),
          (error) => {
            assert.equal(error.code, 'P0001');
            assert.equal(error.detail, 'nothing-to-stop');
            return true;
          },
        );
        assert.deepEqual(
          await jobSnapshot(sql, valueJob.jobId),
          beforeValue,
          'the value job is unchanged',
        );
        assert.equal(
          (
            await sql.query(
              `SELECT count(*)::int AS count FROM cc.security_events
                WHERE actor_id=$1 OR correlation_id=$2`,
              [principal, correlation],
            )
          ).rows[0].count,
          0,
          'the value-job refusal writes no security event',
        );
      });
    },
  );

  if (failures.length)
    throw new Error(`file job cleanup: ${failures.join(' | ')}`);
  return results;
}
