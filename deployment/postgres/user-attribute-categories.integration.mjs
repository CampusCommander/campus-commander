import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { clearJobs } from './job-cleanup.mjs';

/**
 * K14: the category job contract. The `users:schema-manage` row reaches a fresh platform
 * administrator, and a `user-schema-change` job takes a `CAT-` display ID and the one write slot.
 * Removal C drops the old plan storage; the plan routes (K15) and the worker (K16) use the file
 * store and the jobConfig.
 */
export async function qualifyUserAttributeCategories({ migrator, issuer }) {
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
      [id, issuer, `k14-${label}-${id}`, `K14 ${label}`],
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
  /** One category job header of the kind that 024 adds. */
  const createCategoryJob = async (actor, displayId, status = 'accepted') => {
    const jobId = randomUUID();
    await migrator.query(
      `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,
        requested_by,generation,target_count,correlation_id)
       VALUES($1,$2,$3,'user-schema-change','devices','user',$4,$5,$6,1,$7)`,
      [jobId, displayId, customer, status, actor, generation, randomUUID()],
    );
    jobs.push(jobId);
    return jobId;
  };
  const platformAdministrator = await adminRow(
    `SELECT id FROM cc.application_principals p
     WHERE cc.full_platform_administrator(p.id) ORDER BY p.created_at,p.id LIMIT 1`,
  );
  const manager = await createPrincipal('schema-manager', [
    platformGrant('users:schema-manage'),
  ]);

  try {
    await check(
      'K14 users:schema-manage takes the platform scope only',
      async () => {
        const row = await adminRow(
          "SELECT scope_kinds FROM cc.application_actions WHERE action='users:schema-manage'",
        );
        assert.deepEqual(row.scope_kinds, ['platform']);
        await rejects(
          migrator.query(
            `INSERT INTO cc.application_grants(principal_id,action,scope)
             VALUES($1,'users:schema-manage',$2)`,
            [
              manager,
              JSON.stringify({ kind: 'district', customerId: customer }),
            ],
          ),
          'P0001',
        );
        await rejects(
          migrator.query(
            `INSERT INTO cc.application_grants(principal_id,action,scope)
             VALUES($1,'users:schema-manage',$2)`,
            [
              manager,
              JSON.stringify({
                kind: 'school',
                customerId: customer,
                schoolId: randomUUID(),
              }),
            ],
          ),
          'P0001',
        );
      },
    );

    await check(
      'K14 a fresh platform administrator session holds users:schema-manage',
      async () => {
        assert.ok(
          platformAdministrator,
          'The harness confirms one platform administrator.',
        );
        const grants = await adminRow(
          `SELECT count(*)::integer AS grants FROM cc.application_grants
           WHERE principal_id=$1 AND action='users:schema-manage'
             AND scope='{"kind":"platform"}'::jsonb`,
          [platformAdministrator.id],
        );
        assert.equal(grants.grants, 1);
        // The runtime role reads the action row.
        const actions = await adminRow(
          "SELECT count(*)::integer AS actions FROM cc.application_actions WHERE action='users:schema-manage'",
        );
        assert.equal(actions.actions, 1);
      },
    );

    await check(
      'K14 a category job takes a CAT display ID of the jobs table',
      async () => {
        const number = await adminRow(
          "SELECT cc.job_display_id('CAT',nextval('cc.job_number_cat')) AS display_id",
        );
        assert.match(number.display_id, /^CAT-\d{3,}$/);
        await createCategoryJob(manager, number.display_id);
        await rejects(
          adminRow(
            `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,
              requested_by,generation,target_count,correlation_id)
             VALUES($1,'CAT-1',$2,'user-schema-change','devices','user','accepted',$3,$4,1,$5)`,
            [randomUUID(), customer, manager, generation, randomUUID()],
          ),
          '23514',
        );
      },
    );

    await check(
      'K14 a running category job holds the one write slot',
      async () => {
        const first = jobs[0];
        await migrator.query(
          "UPDATE cc.jobs SET status='running' WHERE job_id=$1",
          [first],
        );
        await rejects(
          adminRow(
            `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,
              requested_by,generation,target_count,correlation_id)
             VALUES($1,$2,$3,'user-schema-change','devices','user','running',$4,$5,1,$6)`,
            [
              randomUUID(),
              'CAT-002',
              customer,
              manager,
              generation,
              randomUUID(),
            ],
          ),
          '23505',
        );
        // The narrowed slot covers the two user kinds only (section 2.1 row 1, J1), so a pipeline
        // device job runs beside a running category job.
        const pipeline = await migrator.query(
          `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,
            requested_by,generation,target_count,correlation_id)
           VALUES($1,cc.job_display_id('UPD',nextval('cc.job_number_upd')),$2,'device-update',
            'devices','running',$3,$4,1,$5) RETURNING job_id`,
          [randomUUID(), customer, manager, generation, randomUUID()],
        );
        await clearJobs(migrator, 'job_id=$1', [pipeline.rows[0].job_id]);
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
      `User attribute category checks failed: ${failures.join(' | ')}`,
    );
  return results;
}
