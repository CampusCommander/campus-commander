import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// The retained detail cache checks after the batch pipeline left. The old pipeline loaders and
// their reads are gone with the pipeline; the detail cache tables, the expiry pass, the delete
// trigger, and the runtime grants stay. The new execution loader is covered by
// job-execution-detail.integration.mjs.
export async function qualifyJobDetail({
  runtime,
  migrator,
  connect,
  close,
  password,
}) {
  const connection = (
    await migrator.query(
      'SELECT customer_id,generation,active FROM cc.google_connection',
    )
  ).rows[0];
  const customer = connection.customer_id;
  const wasActive = connection.active;
  if (wasActive !== true)
    await migrator.query('UPDATE cc.google_connection SET active=true');
  const results = [];
  const failures = [];
  const jobs = [];
  const principals = [];
  const admin = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows);
  const adminRow = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows[0]);
  const count = async (text, values = []) =>
    Number((await adminRow(text, values)).count);
  const check = async (name, body) => {
    try {
      await body();
      results.push(`${name}: pass`);
    } catch (error) {
      failures.push(name);
      const detail =
        error.getResponse?.() ?? error.cause?.message ?? error.message;
      results.push(
        `${name}: FAIL ${typeof detail === 'string' ? detail : JSON.stringify(detail)}${error.cause?.message ? ` (${error.cause.message})` : ''}`,
      );
    }
    await clean();
    process.stderr.write(`check ${results.at(-1)}\n`);
  };
  const requester = randomUUID();
  principals.push(requester);
  await admin(
    `INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled)
      VALUES($1,'job-detail',$2,$2,true)`,
    [requester, `${requester}@example.org`],
  );
  const clean = async () => {
    for (const jobId of jobs.splice(0))
      await admin('DELETE FROM cc.jobs WHERE job_id=$1', [jobId]).catch(
        () => undefined,
      );
  };
  const makeJob = async () => {
    const jobId = randomUUID();
    jobs.push(jobId);
    const displayId = (
      await adminRow(
        "SELECT cc.job_display_id('UPD',nextval('cc.job_number_upd')) AS id",
      )
    ).id;
    await admin(
      `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,requested_by,
        generation,target_count,correlation_id)
      VALUES($1,$2,$3,'device-update','devices','completed',$4,$5,1,$6)`,
      [
        jobId,
        displayId,
        customer,
        requester,
        connection.generation,
        randomUUID(),
      ],
    );
    return jobId;
  };
  const seedDetail = async (jobId, { lastRead } = {}) => {
    const executionId = randomUUID();
    await admin(
      `INSERT INTO cc.job_detail_items(job_id,operation_number,field_position,batch,entity_id,
        serial_number,org_unit_path,field,baseline_value,requested_value,outcome,updated_at)
      VALUES($1,1,1,0,'detail-device','SN-detail-device','/School A','annotatedLocation',
        'old','new','succeeded',clock_timestamp())`,
      [jobId],
    );
    await admin(
      `INSERT INTO cc.job_detail_loads(job_id,batch,result_version,status)
      VALUES($1,0,1,'settled')`,
      [jobId],
    );
    await admin(
      `INSERT INTO cc.job_execution_detail_loads(job_id,batch,execution_id,state)
      VALUES($1,0,$2,'final')`,
      [jobId, executionId],
    );
    if (lastRead)
      await admin(
        `INSERT INTO cc.job_detail_reads(job_id,last_read_at)
        VALUES($1,clock_timestamp()-$2::interval)`,
        [jobId, lastRead],
      );
  };
  const rowCount = (table, jobId) =>
    count(`SELECT count(*)::int AS count FROM cc.${table} WHERE job_id=$1`, [
      jobId,
    ]);

  try {
    await check(
      'expiry keeps a job read 29 minutes ago and removes one read 31 minutes ago',
      async () => {
        const stale = await makeJob();
        const recent = await makeJob();
        await seedDetail(stale, { lastRead: '31 minutes' });
        await seedDetail(recent, { lastRead: '29 minutes' });
        const removed = (
          await adminRow('SELECT cc.expire_job_details() AS removed')
        ).removed;
        assert.ok(removed >= 1);
        for (const table of [
          'job_detail_items',
          'job_detail_loads',
          'job_execution_detail_loads',
          'job_detail_reads',
        ]) {
          assert.equal(await rowCount(table, stale), 0, `${table} removed.`);
          assert.ok(
            (await rowCount(table, recent)) > 0,
            `${table} kept for the recent read.`,
          );
        }
      },
    );

    await check(
      'a deleted job takes its detail rows, load rows, and read row with it',
      async () => {
        const jobId = await makeJob();
        await seedDetail(jobId, { lastRead: '1 minute' });
        assert.ok((await rowCount('job_detail_items', jobId)) > 0);
        await admin('DELETE FROM cc.jobs WHERE job_id=$1', [jobId]);
        jobs.splice(jobs.indexOf(jobId), 1);
        for (const table of [
          'job_detail_items',
          'job_detail_loads',
          'job_execution_detail_loads',
          'job_detail_reads',
        ])
          assert.equal(await rowCount(table, jobId), 0, `${table} cascades.`);
      },
    );

    await check(
      'the application role reads the tables and calls the retained functions, and another role is refused',
      async () => {
        const persistence = await admin(
          `SELECT relname,relpersistence FROM pg_class
            WHERE relnamespace='cc'::regnamespace
              AND relname IN ('job_detail_items','job_detail_loads','job_detail_reads')`,
        );
        assert.deepEqual(
          persistence
            .sort((left, right) => left.relname.localeCompare(right.relname))
            .map((row) => row.relpersistence),
          ['u', 'u', 'u'],
        );
        const grants = await admin(
          `SELECT table_name,privilege_type FROM information_schema.role_table_grants
            WHERE grantee='cc-app' AND table_name IN ('job_detail_items','job_detail_loads','job_detail_reads')
            ORDER BY table_name,privilege_type`,
        );
        assert.deepEqual(
          [...new Set(grants.map((row) => row.privilege_type))],
          ['SELECT'],
        );
        assert.equal(grants.length, 3);
        for (const [name, args] of [
          ['begin_job_' + 'detail_load', 'text,uuid'],
          ['replace_job_' + 'detail_batch', 'uuid,integer,integer,text,jsonb'],
        ]) {
          const signature = `cc.${name}(${args})`;
          assert.equal(
            (await adminRow('SELECT to_regprocedure($1) AS oid', [signature]))
              .oid,
            null,
            `${signature} is dropped.`,
          );
        }
        for (const signature of [
          'cc.finish_job_detail_load(uuid)',
          'cc.expire_job_details()',
        ])
          assert.equal(
            (
              await adminRow(
                'SELECT has_function_privilege($1,$2,$3) AS granted',
                ['cc-app', signature, 'EXECUTE'],
              )
            ).granted,
            true,
            `${signature} is executable by the application role.`,
          );
        assert.equal(
          (
            await adminRow(
              'SELECT has_function_privilege($1,$2,$3) AS granted',
              ['cc-app', 'cc.delete_job_detail_rows()', 'EXECUTE'],
            )
          ).granted,
          false,
          'The delete trigger is executable by no application role.',
        );
        const role = `cc-detail-probe-${randomUUID().slice(0, 8)}`;
        const superuser = await connect('postgres', 'cc-app');
        try {
          await superuser.query(
            `CREATE ROLE "${role}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`,
          );
          await superuser.query(
            `GRANT CONNECT ON DATABASE "cc-app" TO "${role}"`,
          );
          await superuser.query(`GRANT USAGE ON SCHEMA cc TO "${role}"`);
          const outsider = await connect(role, 'cc-app');
          try {
            for (const [text, values] of [
              ['SELECT cc.finish_job_detail_load($1)', [randomUUID()]],
              ['SELECT cc.expire_job_details()', []],
              ['SELECT cc.delete_job_detail_rows()', []],
              ['SELECT count(*) FROM cc.job_detail_items', []],
            ]) {
              await assert.rejects(
                () => outsider.query(text, values),
                (error) => error.code === '42501',
              );
            }
          } finally {
            await close(outsider);
          }
        } finally {
          await superuser
            .query(`REVOKE ALL ON DATABASE "cc-app" FROM "${role}"`)
            .catch(() => undefined);
          await superuser
            .query(`REVOKE ALL ON SCHEMA cc FROM "${role}"`)
            .catch(() => undefined);
          await superuser
            .query(`DROP ROLE IF EXISTS "${role}"`)
            .catch(() => undefined);
          await close(superuser);
        }
      },
    );
  } finally {
    await clean();
    for (const id of principals.splice(0)) {
      await admin('DELETE FROM cc.application_grants WHERE principal_id=$1', [
        id,
      ]).catch(() => undefined);
      await admin('DELETE FROM cc.application_principals WHERE id=$1', [
        id,
      ]).catch(() => undefined);
    }
    if (wasActive !== true)
      await migrator
        .query('UPDATE cc.google_connection SET active=$1', [wasActive])
        .catch(() => undefined);
  }
  if (failures.length)
    throw new Error(`Job detail checks failed: ${failures.join(' | ')}`);
  return results;
}
