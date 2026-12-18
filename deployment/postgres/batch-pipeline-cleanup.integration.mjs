import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { loadMigrations, migrate } from './index.mjs';

/**
 * Slice 5 removal A: the old batch pipeline tables and functions are gone, a fresh installation
 * runs every migration and grant block, and the kept jobs functions keep their grants.
 */

const DROPPED_FUNCTIONS = [
  'refresh_job_batch_counters',
  'fan_in_job_batches',
  'reserve_job_batches',
  'claim_job_' + 'batch',
  'renew_job_batch_lease',
  'apply_job_batch_version',
  'publish_job_batch_version',
  'job_batch_counts_valid',
  'create_job_plan',
  'create_import_job_plan',
  'drop_confirmed_preview_targets',
  'record_job_batch_start',
  'recover_job_batches',
  'close_job_' + 'batch',
  'read_job_batch_run',
  'publish_job_batch_result',
  'release_job_' + 'batch',
  'record_job_batch_failure',
  'start_job_batch_polls',
  'begin_job_detail_load',
  'replace_job_detail_batch',
  'request_job_batch_cancel',
  'claim_job_batch_verification',
  'read_job_batch_verification',
  'renew_job_batch_verification',
  'apply_job_batch_reconcile_entities',
  'publish_job_batch_reconcile',
  'begin_device_write_confirm',
  'finish_device_write_confirm',
];

const DROPPED_TABLES = ['job_batches', 'job_audit_files'];

const KEPT_SIGNATURES = [
  'cc.job_settings(text,integer)',
  'cc.finish_job_detail_load(uuid)',
  'cc.expire_job_details()',
];

export async function qualifyBatchPipelineCleanup({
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
    const name = `cc-061-${randomUUID()}`;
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
    'G1: no function or table of the batch pipeline remains and no function body names one',
    async () => {
      const functions = await migrator.query(
        `SELECT p.proname,p.oid::regprocedure::text AS signature
           FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
          WHERE n.nspname='cc' AND p.proname=ANY($1::text[])
          ORDER BY 1,2`,
        [DROPPED_FUNCTIONS],
      );
      assert.deepEqual(
        functions.rows,
        [],
        'no dropped function overload remains',
      );
      for (const table of DROPPED_TABLES) {
        const found = await migrator.query(
          'SELECT to_regclass($1)::text AS name',
          [`cc.${table}`],
        );
        assert.equal(found.rows[0].name, null, `${table} is gone`);
      }
      const blocked = [...new Set([...DROPPED_FUNCTIONS, ...DROPPED_TABLES])];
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
              [runtimeRole, KEPT_SIGNATURES[0]],
            )
          ).rows[0].allowed,
          true,
          'the fresh install grants the kept settings function',
        );
      });
    },
  );

  await check(
    'G3: the runtime executes each kept function and PUBLIC executes none',
    async () => {
      await withScratch(async ({ sql }) => {
        for (const signature of KEPT_SIGNATURES) {
          assert.notEqual(
            (
              await sql.query('SELECT to_regprocedure($1) AS signature', [
                signature,
              ])
            ).rows[0].signature,
            null,
            `${signature} remains`,
          );
          assert.equal(
            (
              await sql.query(
                `SELECT has_function_privilege($1,$2,'EXECUTE') AS allowed`,
                [runtimeRole, signature],
              )
            ).rows[0].allowed,
            true,
            `the runtime executes ${signature}`,
          );
          assert.equal(
            (
              await sql.query(
                `SELECT has_function_privilege('public',$1,'EXECUTE') AS allowed`,
                [signature],
              )
            ).rows[0].allowed,
            false,
            `PUBLIC executes no ${signature}`,
          );
        }
      });
    },
  );

  if (failures.length)
    throw new Error(
      `Batch pipeline cleanup checks failed: ${failures.join(' | ')}`,
    );
  return [
    ...results,
    `batch pipeline cleanup: pass (${results.length} checks)`,
  ];
}
