import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { clearJobs } from './job-cleanup.mjs';

/**
 * K22: the value job contract. The `users:write` and `users:bulk-actions` rows reach a fresh
 * platform administrator, and a `user-attribute-update` job takes a `UAT-` display ID and the one
 * write slot. Removal C drops the preview storage; the preview routes (K23) and the worker (K24)
 * use the file store and the jobConfig.
 */
export async function qualifyUserAttributeValues({
  runtime,
  migrator,
  issuer,
}) {
  const connection = (
    await migrator.query('SELECT * FROM cc.google_connection')
  ).rows[0];
  const customer = connection.customer_id;
  const generation = connection.generation;
  const principals = [];
  const jobs = [];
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
  const adminRow = (text, values = []) =>
    migrator.query(text, values).then((rows) => rows.rows[0]);
  const createPrincipal = async (label, grants = []) => {
    const id = randomUUID();
    await migrator.query(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
      [id, issuer, `k22-${label}-${id}`, `K22 ${label}`],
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
  /** One value job header of the kind that 027 adds. */
  const createValueJob = async (actor, displayId, status = 'accepted') => {
    const jobId = randomUUID();
    await migrator.query(
      `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,
        requested_by,generation,target_count,correlation_id)
       VALUES($1,$2,$3,'user-attribute-update','devices','user',$4,$5,$6,3,$7)`,
      [jobId, displayId, customer, status, actor, generation, randomUUID()],
    );
    jobs.push(jobId);
    return jobId;
  };
  const platformAdministrator = await adminRow(
    `SELECT id FROM cc.application_principals p
     WHERE cc.full_platform_administrator(p.id) ORDER BY p.created_at,p.id LIMIT 1`,
  );
  const writer = await createPrincipal('value-writer', [
    platformGrant('users:write'),
  ]);

  try {
    await check(
      'K22 users:write and users:bulk-actions take the platform scope only',
      async () => {
        for (const action of ['users:write', 'users:bulk-actions']) {
          const row = await adminRow(
            'SELECT scope_kinds FROM cc.application_actions WHERE action=$1',
            [action],
          );
          assert.deepEqual(row.scope_kinds, ['platform']);
          // A district scope holds neither action (S3-B6).
          await rejects(
            migrator.query(
              `INSERT INTO cc.application_grants(principal_id,action,scope)
               VALUES($1,$2,$3)`,
              [
                writer,
                action,
                JSON.stringify({ kind: 'district', customerId: customer }),
              ],
            ),
            'P0001',
          );
          // A school scope holds neither action (B section 11).
          await rejects(
            migrator.query(
              `INSERT INTO cc.application_grants(principal_id,action,scope)
               VALUES($1,$2,$3)`,
              [
                writer,
                action,
                JSON.stringify({
                  kind: 'school',
                  customerId: customer,
                  schoolId: randomUUID(),
                }),
              ],
            ),
            'P0001',
          );
        }
      },
    );

    await check(
      'K22 a fresh platform administrator session holds both value actions',
      async () => {
        assert.ok(
          platformAdministrator,
          'The harness confirms one platform administrator.',
        );
        for (const action of ['users:write', 'users:bulk-actions']) {
          const grants = await adminRow(
            `SELECT count(*)::integer AS grants FROM cc.application_grants
             WHERE principal_id=$1 AND action=$2 AND scope='{"kind":"platform"}'::jsonb`,
            [platformAdministrator.id, action],
          );
          assert.equal(
            grants.grants,
            1,
            `${action} reaches the administrator.`,
          );
        }
      },
    );

    await check(
      'K22 a value job takes a UAT display ID of the jobs table',
      async () => {
        const number = await adminRow(
          "SELECT cc.job_display_id('UAT',nextval('cc.job_number_uat')) AS display_id",
        );
        assert.match(number.display_id, /^UAT-\d{3,}$/);
        await createValueJob(writer, number.display_id);
        await rejects(
          adminRow(
            `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,
              requested_by,generation,target_count,correlation_id)
             VALUES($1,'UAT-1',$2,'user-attribute-update','devices','user','accepted',$3,$4,3,$5)`,
            [randomUUID(), customer, writer, generation, randomUUID()],
          ),
          '23514',
        );
      },
    );

    await check(
      'K22 a running value job holds the one write slot',
      async () => {
        const first = jobs[0];
        await migrator.query(
          "UPDATE cc.jobs SET status='running' WHERE job_id=$1",
          [first],
        );
        await rejects(createValueJob(writer, 'UAT-900', 'running'), '23505');
        // The narrowed slot covers the two user kinds only (section 2.1 row 1, J1), so a pipeline
        // device job runs beside a running value job.
        const pipeline = await adminRow(
          `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,
            requested_by,generation,target_count,correlation_id)
           VALUES($1,cc.job_display_id('UPD',nextval('cc.job_number_upd')),$2,'device-update',
            'devices','running',$3,$4,1,$5) RETURNING job_id`,
          [randomUUID(), customer, writer, generation, randomUUID()],
        );
        await clearJobs(migrator, 'job_id=$1', [pipeline.job_id]);
        await migrator.query(
          "UPDATE cc.jobs SET status='completed',finished_at=clock_timestamp() WHERE job_id=$1",
          [first],
        );
      },
    );
  } finally {
    for (const id of jobs) await clearJobs(migrator, 'job_id=$1', [id]);
    for (const id of principals) {
      await migrator.query(
        'DELETE FROM cc.application_grants WHERE principal_id=$1',
        [id],
      );
      await migrator.query(
        'DELETE FROM cc.application_principals WHERE id=$1',
        [id],
      );
    }
  }

  if (failures.length)
    throw new Error(
      `User attribute value checks failed: ${failures.join(' | ')}`,
    );
  return results;
}
