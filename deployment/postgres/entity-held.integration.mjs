import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { clearJobs } from './job-cleanup.mjs';

/**
 * The held execution read of design section 2.5 and the 2026-12-17 ruling (slice 10c).
 *
 * G2  each of the five terminal statuses holds no row; a queued execution with no batch row holds
 *     every item, and a finished release-step batch is reported in `released`
 * G8  a null argument raises 22023, another customer answers no row, the runtime role holds
 *     EXECUTE, and PUBLIC holds none
 */
export async function qualifyEntityHeld({ runtime, migrator, connect, close }) {
  const [connection] = (
    await migrator.query(
      'SELECT customer_id, generation FROM cc.google_connection LIMIT 1',
    )
  ).rows;
  const customer = connection.customer_id;
  const results = [];
  const failures = [];
  const jobs = [];
  const actor = randomUUID();

  const admin = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows);
  const adminRow = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows[0]);
  const heldTypes = [
    'deviceSync',
    'deviceUpdate',
    'deviceStatus',
    'deviceImportApply',
  ];
  const held = async (owner = customer) =>
    (
      await runtime.query(
        'SELECT * FROM cc.entity_held_executions($1,$2::text[],$3)',
        [owner, heldTypes, 'updateEntityCache'],
      )
    ).rows;
  const rejectCode = (promise, code) =>
    assert.rejects(promise, (error) => {
      assert.equal(
        error.code,
        code,
        `expected SQLSTATE ${code}, got ${error.code}: ${error.message}`,
      );
      return true;
    });
  const check = async (name, body) => {
    try {
      await body();
      results.push(`${name}: pass`);
    } catch (error) {
      failures.push(name);
      results.push(
        `${name}: FAIL ${error.code ? `${error.code} ` : ''}${error.message}`,
      );
    }
    await clean();
    process.stderr.write(`check ${results.at(-1)}\n`);
  };

  const makeJob = async ({ target = 5, batchSize = 2 } = {}) => {
    const jobId = randomUUID();
    await admin(
      `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,requested_by,
        generation,target_count,batch_size,type,workflow,config_path,correlation_id)
       VALUES($1,cc.job_display_id('UPD',nextval('cc.job_number_upd')),$2,'device-update','devices',
        'accepted',$3,$4,$5,$6,'deviceUpdate','held_test',$7,$8)`,
      [
        jobId,
        customer,
        actor,
        connection.generation,
        target,
        batchSize,
        `${jobId}/jobConfig.json`,
        randomUUID(),
      ],
    );
    jobs.push(jobId);
    return jobId;
  };

  const makeExecution = async (
    jobId,
    { number = 1, status = 'queued' } = {},
  ) => {
    const executionId = randomUUID();
    const terminal = [
      'completed',
      'completed-with-errors',
      'failed',
      'needs-review',
      'cancelled',
    ].includes(status);
    const started = status !== 'queued';
    const cancelled = status === 'cancelled';
    const success = status === 'completed-with-errors' ? 1 : 0;
    const failure =
      status === 'completed-with-errors' || status === 'failed' ? 1 : 0;
    await admin(
      `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,
        status,folder_path,started_at,finished_at,success_count,failure_count,
        cancel_requested_at,cancel_requested_by,run_subject)
       VALUES($1,$2,$3,'start',$4,$5,$6,
        CASE WHEN $7 THEN clock_timestamp() END,
        CASE WHEN $8 THEN clock_timestamp() END,$9,$10,
        CASE WHEN $11 THEN clock_timestamp() END,
        CASE WHEN $11 THEN $12::uuid END,(SELECT requested_by FROM cc.jobs WHERE job_id=$2))`,
      [
        executionId,
        jobId,
        number,
        randomUUID(),
        status,
        `${jobId}/${executionId}`,
        started,
        terminal,
        success,
        failure,
        cancelled,
        actor,
      ],
    );
    return executionId;
  };

  const makeBatch = (executionId, step, batch, status, itemCount) =>
    admin(
      `INSERT INTO cc.job_execution_batches(execution_id,step_name,batch,status,attempt,
        item_count,success_count,failure_count,started_at,finished_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,clock_timestamp(),
        CASE WHEN $4 IN ('succeeded','failed','cancelled') THEN clock_timestamp() END)`,
      [
        executionId,
        step,
        batch,
        status,
        status === 'cancelled' ? null : 1,
        itemCount,
        status === 'succeeded' ? itemCount : 0,
        status === 'failed' ? itemCount : 0,
      ],
    );

  async function clean() {
    const batch = jobs.splice(0);
    if (batch.length > 0)
      await clearJobs(admin, 'job_id=ANY($1::uuid[])', [batch]).catch(
        () => undefined,
      );
  }

  await admin(
    `INSERT INTO cc.application_principals(id,issuer,subject,display_name)
     VALUES($1,$2,$3,$4)`,
    [actor, 'https://held.example.test', actor, 'Held actor'],
  );

  try {
    await check(
      'G2: each terminal execution holds no row and a queued execution with no batch row holds every item',
      async () => {
        const terminalJob = await makeJob();
        let number = 0;
        for (const status of [
          'completed',
          'completed-with-errors',
          'failed',
          'needs-review',
          'cancelled',
        ]) {
          number += 1;
          await makeExecution(terminalJob, { number, status });
        }
        assert.deepEqual(await held(), [], 'a terminal execution holds a row');

        const queuedJob = await makeJob();
        const executionId = await makeExecution(queuedJob, {
          status: 'queued',
        });
        const rows = await held();
        assert.equal(rows.length, 1);
        assert.equal(rows[0].job_id, queuedJob);
        assert.equal(rows[0].execution_id, executionId);
        assert.equal(rows[0].type, 'deviceUpdate');
        assert.equal(Number(rows[0].batch_size), 2);
        assert.equal(Number(rows[0].target_count), 5);
        assert.deepEqual(rows[0].released, []);
      },
    );

    await check(
      'G2: the release-step batches that ended are released and a running batch is not',
      async () => {
        const jobId = await makeJob({ target: 7, batchSize: 2 });
        const executionId = await makeExecution(jobId, { status: 'running' });
        await admin(
          `INSERT INTO cc.job_execution_steps(execution_id,step_name,position,status,
            batch_count,batches_done,started_at)
           VALUES($1,'updateEntityCache',0,'running',4,2,clock_timestamp()),
             ($1,'verifyApiData',1,'running',1,1,clock_timestamp())`,
          [executionId],
        );
        await makeBatch(executionId, 'updateEntityCache', 0, 'succeeded', 2);
        await makeBatch(executionId, 'updateEntityCache', 1, 'failed', 2);
        await makeBatch(executionId, 'updateEntityCache', 2, 'running', 2);
        await makeBatch(executionId, 'updateEntityCache', 3, 'cancelled', 1);
        await makeBatch(executionId, 'verifyApiData', 0, 'succeeded', 2);
        const rows = await held();
        assert.equal(rows.length, 1);
        assert.deepEqual(rows[0].released, [0, 1, 3]);
      },
    );

    await check(
      'G8: a null argument raises 22023, another customer answers no row, and only the runtime role holds EXECUTE',
      async () => {
        const jobId = await makeJob();
        await makeExecution(jobId, { status: 'queued' });
        assert.equal((await held()).length, 1);
        assert.deepEqual(await held('C0othercustomer'), []);
        await rejectCode(
          runtime.query(
            "SELECT * FROM cc.entity_held_executions(NULL,ARRAY['deviceUpdate'],'updateEntityCache')",
          ),
          '22023',
        );
        await rejectCode(
          runtime.query(
            "SELECT * FROM cc.entity_held_executions($1,ARRAY[]::text[],'updateEntityCache')",
            [customer],
          ),
          '22023',
        );
        await rejectCode(
          runtime.query(
            "SELECT * FROM cc.entity_held_executions($1,NULL,'updateEntityCache')",
            [customer],
          ),
          '22023',
        );
        await rejectCode(
          runtime.query(
            "SELECT * FROM cc.entity_held_executions($1,ARRAY['deviceUpdate'],NULL)",
            [customer],
          ),
          '22023',
        );
        const signature = 'cc.entity_held_executions(text,text[],text)';
        assert.equal(
          (
            await adminRow(
              'SELECT has_function_privilege($1,$2,$3) AS granted',
              ['cc-app', signature, 'EXECUTE'],
            )
          ).granted,
          true,
        );
        assert.equal(
          (
            await adminRow(
              `SELECT COALESCE(bool_or(a.grantee=0),false) AS public_grant
                FROM pg_proc p LEFT JOIN aclexplode(p.proacl) a ON true
                WHERE p.oid=to_regprocedure($1)`,
              [signature],
            )
          ).public_grant,
          false,
        );
        await migrator.query(
          'GRANT CONNECT ON DATABASE "cc-app" TO "cc-kestra"',
        );
        const other = await connect('cc-kestra', 'cc-app');
        try {
          await rejectCode(
            other.query(
              "SELECT * FROM cc.entity_held_executions($1,ARRAY['deviceUpdate'],'updateEntityCache')",
              [customer],
            ),
            '42501',
          );
        } finally {
          await close(other);
          await migrator.query(
            'REVOKE ALL ON DATABASE "cc-app" FROM "cc-kestra"',
          );
        }
      },
    );
  } finally {
    await clean();
    await admin('DELETE FROM cc.application_principals WHERE id=$1', [
      actor,
    ]).catch(() => undefined);
  }
  if (failures.length > 0)
    throw new Error(`Entity held checks failed: ${failures.join(' | ')}`);
  return results;
}
