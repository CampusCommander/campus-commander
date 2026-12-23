import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { loadMigrations, migrate } from './index.mjs';

/**
 * Jobs slice 5 removal C: the old user write storage, its functions, and the typeless cancel are
 * gone (design 4.6, section 7.2, section 8, card t_90d0a4c5).
 *
 * G1  Drop: pg_proc holds no function of Ruling 1, to_regclass answers null for the eight tables,
 *     and no function body of schema cc names a dropped object after its `--` comments are
 *     stripped.
 * G2  Fresh installation: migrate() on an empty database runs every migration and every grant
 *     block.
 * G3  Kept helpers: the eight helpers of the Source table and cc.user_attribute_writer exist.
 *     The runtime role executes cc.user_attribute_writer and cc.upsert_users. PUBLIC executes none.
 * G4  Category and value jobs: a userSchemaChange and a userAttributeUpdate job confirm, run, and
 *     finish.
 */

const KEPT_GRANTS = [
  'cc.user_schema_manager(uuid,integer)',
  'cc.job_failure_known(text)',
  'cc.store_user_attribute_categories(text,jsonb,timestamptz)',
  'cc.store_user_attribute_category(text,jsonb)',
  'cc.remove_user_category(text,text)',
  'cc.remove_user_attribute(text,text,text)',
  'cc.widen_user_attribute(text,text,text)',
  'cc.upsert_users(text,jsonb,timestamptz)',
  'cc.user_attribute_writer(uuid,integer)',
];

const ENVELOPE = {
  format: 1,
  keyId: 'test-key',
  iv: 'abcdefghijklmnop',
  tag: 'abcdefghijklmnopqrstuv',
  ciphertext: 'Zml4dHVyZQ',
};

export async function qualifyUserWriteCleanup({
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
    const name = `cc-063-${randomUUID()}`;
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

  await check(
    'G1: no function or table of the removal list remains and no function body names one',
    async () => {
      const droppedFunctions = [
        'read_user_category_plan_base',
        'create_user_category_plan',
        'user_category_plan_projection',
        'read_user_category_plan',
        'user_category_job_receipt',
        'confirm_user_category_plan',
        'record_user_schema_change_start',
        'abandon_user_schema_change_start',
        'claim_user_schema_change',
        'begin_user_schema_change_write',
        'settle_user_schema_change',
        'recover_user_schema_change_jobs',
        'apply_user_category_change',
        'user_schema_change_stop_reason',
        'read_user_attribute_preview_base',
        'user_value_credential',
        'user_attribute_preview_projection',
        'create_user_attribute_preview',
        'append_user_attribute_preview_targets',
        'complete_user_attribute_preview',
        'read_user_attribute_preview',
        'read_user_attribute_preview_targets',
        'user_attribute_job_receipt',
        'confirm_user_attribute_preview',
        'user_attribute_terminal_status',
        'refresh_user_attribute_counters',
        'user_attribute_stop_reason',
        'user_attribute_work_fields',
        'user_attribute_work_row',
        'claim_user_attribute_updates',
        'settle_user_attribute_updates',
        'finish_user_attribute_job',
        'claim_user_attribute_verification',
        'skip_user_attribute_pending',
        'recover_user_attribute_jobs',
        'claim_user_attribute_verification_one',
        'settle_user_attribute_verification',
        'record_user_attribute_start',
        'abandon_user_attribute_start',
        'read_user_attribute_verification',
        'begin_user_attribute_write',
        'extend_user_attribute_attempt',
        'stop_user_attribute_job',
        'request_job_cancel',
        'admit_device_update_job',
      ];
      const droppedTables = [
        'user_attribute_preview_categories',
        'user_attribute_preview_changes',
        'user_attribute_target_values',
        'user_attribute_preview_targets',
        'user_attribute_update_jobs',
        'user_attribute_previews',
        'user_schema_change_jobs',
        'user_category_plans',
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
              [runtimeRole, 'cc.user_attribute_writer(uuid,integer)'],
            )
          ).rows[0].allowed,
          true,
          'the fresh install grants the kept writer',
        );
      });
    },
  );

  await check(
    'G3: the eight kept helpers and cc.user_attribute_writer exist with their grants',
    async () => {
      for (const signature of KEPT_GRANTS) {
        const found = await migrator.query(
          'SELECT to_regprocedure($1)::text AS name',
          [signature],
        );
        assert.notEqual(found.rows[0].name, null, `${signature} exists`);
      }
      for (const signature of [
        'cc.user_attribute_writer(uuid,integer)',
        'cc.upsert_users(text,jsonb,timestamptz)',
      ]) {
        const allowed = await migrator.query(
          `SELECT has_function_privilege($1,$2,'EXECUTE') AS allowed`,
          [runtimeRole, signature],
        );
        assert.equal(
          allowed.rows[0].allowed,
          true,
          `${signature} is executable by the runtime role`,
        );
      }
      for (const signature of KEPT_GRANTS) {
        const open = await migrator.query(
          `SELECT has_function_privilege('public',$1,'EXECUTE') AS allowed`,
          [signature],
        );
        assert.equal(
          open.rows[0].allowed,
          false,
          `${signature} is closed to PUBLIC`,
        );
      }
    },
  );

  await check(
    'G4: a userSchemaChange and a userAttributeUpdate job confirm, run, and finish',
    async () => {
      await withScratch(async ({ sql, runtime: scratchRuntime }) => {
        const customer = `C063${randomUUID().replaceAll('-', '').slice(0, 8)}`;
        const principal = randomUUID();
        const credential = randomUUID();
        const actor = principal;
        await sql.query(
          `INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled,permission_version)
           VALUES($1,'https://issuer.example.test',$2,'Fixture Principal',true,1)`,
          [principal, `subject-${randomUUID()}`],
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
        for (const action of [
          'users:schema-manage',
          'users:write',
          'users:bulk-actions',
          'users:read',
          'jobs:manage',
        ]) {
          await sql.query(
            `INSERT INTO cc.application_grants(principal_id,action,scope)
             VALUES($1,$2,$3::jsonb)`,
            [
              principal,
              action,
              JSON.stringify({ kind: 'district', customerId: customer }),
            ],
          );
        }
        await sql.query(
          `INSERT INTO cc.user_attribute_categories(customer_id,schema_id,schema_name,display_name,
             etag,fields,read_at)
           VALUES($1,'schema=r8a-edit','r8aEdit','r8aEdit','"e1"',$2::jsonb,clock_timestamp())`,
          [customer, JSON.stringify([{ fieldName: 'Tags' }])],
        );
        const userId = `r8a-${randomUUID().slice(0, 8)}`;
        await sql.query(
          `INSERT INTO cc.users(customer_id,user_id,primary_email,org_unit_path,suspended,archived,
             two_step_enrolled,custom_schemas,last_entity_sync)
           VALUES($1,$2,$3,'/Schools/R8a',false,false,false,$4::jsonb,clock_timestamp())`,
          [
            customer,
            userId,
            `${userId}@example.org`,
            JSON.stringify({ r8aEdit: { Tags: 'x' } }),
          ],
        );
        const call = async (text, values = []) =>
          (await scratchRuntime.query(text, values)).rows[0].result;
        const future = (
          await sql.query(
            `SELECT to_char((clock_timestamp()+interval '10 minutes') AT TIME ZONE 'UTC',
              'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at`,
          )
        ).rows[0].at;
        const beginExecution = async (jobId) =>
          (
            await call(
              'SELECT cc.begin_job_execution($1,$2,$3,$4,$5) AS result',
              [
                customer,
                jobId,
                'start',
                `kestra-${randomUUID()}`,
                ['updateApiData', 'verifyApiData', 'updateEntityCache'],
              ],
            )
          ).executionId;

        const categoryId = randomUUID();
        const plan = {
          createdBy: actor,
          permissionVersion: 1,
          expiresAt: future,
          action: 'edit-category',
          schemaId: 'schema=r8a-edit',
          schemaName: 'r8aEdit',
          baseEtag: '"e1"',
        };
        const categoryBegin = await call(
          `SELECT cc.begin_user_category_confirm($1,$2,$3,$4,$5,$6::jsonb,$7,$8) AS result`,
          [actor, 1, customer, 1, categoryId, JSON.stringify(plan), true, true],
        );
        assert.equal(categoryBegin.outcome, 'ready');
        await scratchRuntime.query('BEGIN');
        try {
          const created = await call(
            'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
            [
              actor,
              1,
              customer,
              categoryId,
              'userSchemaChange',
              'job_execution',
              1,
              null,
              randomUUID(),
              null,
              'edit-category',
            ],
          );
          assert.match(created.displayId, /^CAT-[0-9]+$/);
          const finished = await call(
            'SELECT cc.finish_user_category_confirm($1,$2,$3,$4,$5) AS result',
            [actor, 1, customer, categoryId, '/Schools/R8a'],
          );
          assert.deepEqual(finished, {
            outcome: 'finished',
            jobId: categoryId,
          });
          await scratchRuntime.query('COMMIT');
        } catch (error) {
          await scratchRuntime.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
        const categoryExecution = await beginExecution(categoryId);
        const categoryApplied = await call(
          'SELECT cc.apply_user_category_job($1,$2,$3,$4::jsonb) AS result',
          [
            customer,
            categoryExecution,
            0,
            JSON.stringify({
              key: 'schema=r8a-edit',
              outcome: 'succeeded',
              schemaName: 'r8aEdit',
              schema: null,
              categories: null,
              observedAt: new Date().toISOString(),
              removedFields: [],
              widenedFields: ['Tags'],
            }),
          ],
        );
        assert.deepEqual(categoryApplied, {
          applied: 1,
          schemaChanged: true,
        });
        const widened = (
          await sql.query(
            'SELECT custom_schemas FROM cc.users WHERE customer_id=$1 AND user_id=$2',
            [customer, userId],
          )
        ).rows[0].custom_schemas;
        assert.deepEqual(widened.r8aEdit.Tags, [{ value: 'x' }]);
        await call(
          'SELECT cc.finalize_job_execution($1,$2,$3,$4,$5,$6) AS result',
          [customer, categoryExecution, 'failed', 0, 1, 'request-failed'],
        );
        const categoryJobRow = (
          await sql.query(
            'SELECT scope_name,target_org_unit_paths FROM cc.jobs WHERE job_id=$1',
            [categoryId],
          )
        ).rows[0];
        assert.equal(categoryJobRow.scope_name, '/Schools/R8a');
        assert.equal(categoryJobRow.target_org_unit_paths, null);

        const valueId = randomUUID();
        const summary = {
          createdBy: actor,
          permissionVersion: 1,
          scopeRevision: 1,
          expiresAt: future,
          source: 'selection',
          etags: [{ schemaName: 'r8aEdit', etag: '"e1"' }],
        };
        const valueBegin = await call(
          `SELECT cc.begin_user_value_confirm($1,$2,$3,$4,$5,$6::jsonb,$7::boolean,
             $8::boolean,$9::boolean) AS result`,
          [
            actor,
            1,
            customer,
            1,
            valueId,
            JSON.stringify(summary),
            true,
            false,
            true,
          ],
        );
        assert.equal(valueBegin.outcome, 'ready');
        await scratchRuntime.query('BEGIN');
        try {
          const created = await call(
            'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
            [
              actor,
              1,
              customer,
              valueId,
              'userAttributeUpdate',
              'job_execution',
              1,
              null,
              randomUUID(),
              null,
              null,
            ],
          );
          assert.match(created.displayId, /^UAT-[0-9]+$/);
          const finished = await call(
            'SELECT cc.finish_user_value_confirm($1,$2,$3,$4,$5) AS result',
            [actor, 1, customer, valueId, true],
          );
          assert.deepEqual(finished, { outcome: 'finished', jobId: valueId });
          await scratchRuntime.query('COMMIT');
        } catch (error) {
          await scratchRuntime.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
        const valueExecution = await beginExecution(valueId);
        const observedAt = new Date(Date.now() + 60_000).toISOString();
        const valueApplied = await call(
          'SELECT cc.apply_user_attribute_job_values($1,$2,$3,$4::jsonb) AS result',
          [
            customer,
            valueExecution,
            0,
            JSON.stringify([
              {
                userId,
                observed: { r8aEdit: { Tags: [{ value: 'y' }] } },
                observedAt,
                covered: ['r8aEdit'],
              },
            ]),
          ],
        );
        assert.deepEqual(valueApplied, { applied: 1, changed: [userId] });
        const updated = (
          await sql.query(
            'SELECT custom_schemas FROM cc.users WHERE customer_id=$1 AND user_id=$2',
            [customer, userId],
          )
        ).rows[0].custom_schemas;
        assert.deepEqual(updated.r8aEdit.Tags, [{ value: 'y' }]);
        await call(
          'SELECT cc.finalize_job_execution($1,$2,$3,$4,$5,$6) AS result',
          [customer, valueExecution, 'failed', 0, 1, 'request-failed'],
        );
      });
    },
  );

  if (failures.length > 0) {
    throw new Error(`user-write-cleanup checks failed: ${failures.join(', ')}`);
  }
  return results;
}
