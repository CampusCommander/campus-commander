import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { clearJobs } from './job-cleanup.mjs';

const workspace = resolve(import.meta.dirname, '../..');
const load = (path) => import(pathToFileURL(resolve(workspace, path)).href);

/**
 * The end check of eng-lead ruling R41 (c): the claim and the try record of migration 094, the
 * dual-process lock, the limit of five tries, the four waits, the rights, and the JobService check
 * with a real database and a small orchestration double.
 */
export async function qualifyJobEndCheck({
  runtime,
  migrator,
  connect,
  close,
}) {
  const { JobService } = await load('api/src/app/jobs/job-service.ts');
  const connection = (
    await migrator.query('SELECT * FROM cc.google_connection LIMIT 1')
  ).rows[0];
  const customer = connection.customer_id;
  const generation = connection.generation;
  const owner = (
    await migrator.query('SELECT id FROM cc.application_principals LIMIT 1')
  ).rows[0].id;
  const results = [];
  const failures = [];
  const jobIds = [];
  const admin = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows);
  const adminRow = async (text, values = []) => (await admin(text, values))[0];
  const claim = async (client, limit = 1000) => {
    const rows = await client
      .query('SELECT cc.claim_open_executions($1) AS result', [limit])
      .then((answer) => answer.rows);
    return rows[0]?.result ?? [];
  };
  const record = async (client, executionId, tries) => {
    const rows = await client
      .query('SELECT cc.record_end_try($1,$2) AS result', [executionId, tries])
      .then((answer) => answer.rows);
    return rows[0]?.result;
  };
  const waitSeconds = async (executionId, client = migrator) =>
    Number(
      (
        await client.query(
          `SELECT extract(epoch FROM (end_check_at-clock_timestamp()))::text AS wait
           FROM cc.job_executions WHERE execution_id=$1`,
          [executionId],
        )
      ).rows[0].wait,
    );
  const check = async (name, body) => {
    const named = `stuck-jobs: ${name}`;
    try {
      await body();
      results.push(`${named}: pass`);
    } catch (error) {
      failures.push(named);
      results.push(`${named}: FAIL ${error.message}`);
      process.stderr.write(`check ${results.at(-1)}\n`);
      process.stderr.write(
        `${String(error.stack).split('\n').slice(0, 8).join('\n')}\n`,
      );
      return;
    }
    process.stderr.write(`check ${results.at(-1)}\n`);
  };

  const makeJob = async ({ reset = false, deleted = false } = {}) => {
    const jobId = randomUUID();
    const correlationId = randomUUID();
    jobIds.push(jobId);
    if (reset) {
      await admin(
        `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,
           requested_by,generation,correlation_id,created_at,started_at,type,workflow,config_path)
         VALUES($1,cc.job_display_id('UAC',nextval('cc.job_number_uac')),$2,
           'user-password-reset','all-devices','running',$3,$4,$5,clock_timestamp(),
           clock_timestamp(),'userPasswordReset','api_request',$6)`,
        [
          jobId,
          customer,
          owner,
          generation,
          correlationId,
          `${jobId}/jobConfig.json`,
        ],
      );
    } else {
      await admin(
        `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,
           requested_by,generation,correlation_id,created_at,started_at
           ${deleted ? ',deleted_at,deleted_by' : ''})
         VALUES($1,cc.job_display_id('REF',nextval('cc.job_number_ref')),$2,
           'inventory-refresh','all-devices','running',$3,$4,$5,clock_timestamp(),
           clock_timestamp()${deleted ? ',clock_timestamp(),$3' : ''})`,
        [jobId, customer, owner, generation, correlationId],
      );
    }
    return { jobId, correlationId };
  };

  const makeExecution = async (
    job,
    {
      executionId = randomUUID(),
      kestra = `endcheck-${randomUUID()}`,
      status = 'running',
      tries = 0,
      checkAt = null,
      begunAt = new Date(),
      withBatch = false,
      number = 1,
    } = {},
  ) => {
    const finished = [
      'completed',
      'completed-with-errors',
      'failed',
      'needs-review',
      'cancelled',
    ].includes(status)
      ? new Date()
      : null;
    await admin(
      `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,
         kestra_execution_id,status,folder_path,started_at,finished_at,end_check_at,
         end_tries,begun_at,run_subject)
       VALUES($1,$2,$3,'start',$4,$5,$6,clock_timestamp(),$7,$8,$9,$10,$11)`,
      [
        executionId,
        job.jobId,
        number,
        kestra,
        status,
        `${job.jobId}/${executionId}`,
        finished,
        checkAt,
        tries,
        begunAt,
        owner,
      ],
    );
    if (withBatch) {
      await admin(
        `INSERT INTO cc.job_execution_steps(execution_id,step_name,position,status,
           batch_count,batches_done,started_at)
         VALUES($1,'updateApiData',0,'running',2,1,clock_timestamp())`,
        [executionId],
      );
      await admin(
        `INSERT INTO cc.job_execution_batches(execution_id,step_name,batch,status,
           attempt,item_count,success_count,failure_count)
         VALUES($1,'updateApiData',0,'running',1,2,0,0),
           ($1,'updateApiData',1,'pending',null,2,0,0)`,
        [executionId],
      );
    }
    return {
      executionId,
      jobId: job.jobId,
      correlationId: job.correlationId,
      kestra,
    };
  };

  const openRuntime = async () => {
    const client = await connect('cc-app', 'cc-app');
    return client;
  };

  const serviceFor = (client, orchestration, logged = []) =>
    new JobService({
      database: {
        connection: { query: (text, values) => client.query(text, values) },
      },
      cache: {
        publish: async () => 1,
        increment: async () => 1,
      },
      orchestration,
      logger: { log: (message) => logged.push(message) },
    });

  try {
    await check('two processes claim no row twice', async () => {
      const jobA = await makeJob();
      const rowA = await makeExecution(jobA, {
        executionId: '00000000-0000-4000-8000-000000000001',
      });
      const jobB = await makeJob();
      const rowB = await makeExecution(jobB, {
        executionId: '00000000-0000-4000-8000-000000000002',
      });
      const first = await openRuntime();
      const second = await openRuntime();
      try {
        await first.query('BEGIN');
        const claimedA = await claim(first, 1);
        assert.equal(claimedA.length, 1, 'the first process claims one row');
        await second.query("SET statement_timeout='1500ms'");
        const claimedB = await claim(second, 100);
        const idsA = claimedA.map((row) => row.executionId);
        const idsB = claimedB.map((row) => row.executionId);
        assert.equal(
          idsA.filter((id) => idsB.includes(id)).length,
          0,
          'no row is claimed by both processes',
        );
        const both = [...idsA, ...idsB];
        assert.ok(
          both.includes(rowA.executionId) && both.includes(rowB.executionId),
          'both due fixture rows were claimed',
        );
        for (const row of [...claimedA, ...claimedB]) {
          if (![rowA.executionId, rowB.executionId].includes(row.executionId))
            continue;
          const owner = idsA.includes(row.executionId) ? first : second;
          const seconds = await waitSeconds(row.executionId, owner);
          assert.ok(
            seconds > 55 && seconds <= 60.5,
            `the claim moves end_check_at 60 seconds ahead (${seconds})`,
          );
        }
        await first.query('COMMIT');
        await second.query('COMMIT');
        const again = await claim(runtime, 100);
        assert.equal(
          again.some((row) =>
            [rowA.executionId, rowB.executionId].includes(row.executionId),
          ),
          false,
          'the 60-second mark keeps both from a second claim',
        );
      } finally {
        await first.query('ROLLBACK').catch(() => undefined);
        await second.query('ROLLBACK').catch(() => undefined);
        await close(first);
        await close(second);
      }
    });

    await check('two processes with one old claim give one try', async () => {
      const job = await makeJob();
      const row = await makeExecution(job);
      const first = await openRuntime();
      const second = await openRuntime();
      try {
        const answers = await Promise.all([
          record(first, row.executionId, 0),
          record(second, row.executionId, 0),
        ]);
        assert.equal(
          answers.filter((answer) => answer === true).length,
          1,
          'one old claim gives one true answer',
        );
        let state = await adminRow(
          'SELECT end_tries FROM cc.job_executions WHERE execution_id=$1',
          [row.executionId],
        );
        assert.equal(state.end_tries, 1);
        const seconds = await waitSeconds(row.executionId);
        assert.ok(
          seconds > 290 && seconds <= 300.5,
          `after try 1 the next check waits 5 minutes (${seconds})`,
        );
        assert.equal(await record(first, row.executionId, 0), false);
        state = await adminRow(
          'SELECT end_tries FROM cc.job_executions WHERE execution_id=$1',
          [row.executionId],
        );
        assert.equal(state.end_tries, 1, 'a stale try writes nothing');
      } finally {
        await close(first);
        await close(second);
      }
    });

    await check('an ended execution gets no claim and no try', async () => {
      const endedJob = await makeJob();
      const ended = await makeExecution(endedJob, { status: 'failed' });
      const controlJob = await makeJob();
      const control = await makeExecution(controlJob);
      const claimed = await claim(runtime, 1000);
      const ids = claimed.map((row) => row.executionId);
      assert.ok(
        ids.includes(control.executionId),
        'an open due execution is claimed',
      );
      assert.equal(
        ids.includes(ended.executionId),
        false,
        'an ended execution is not claimed',
      );
      const before = await adminRow(
        `SELECT end_check_at,end_tries,status,finished_at
         FROM cc.job_executions WHERE execution_id=$1`,
        [ended.executionId],
      );
      assert.equal(before.end_check_at, null);
      assert.equal(before.end_tries, 0);
      assert.equal(
        await record(runtime, ended.executionId, 0),
        false,
        'an ended execution takes no try',
      );
      const after = await adminRow(
        `SELECT end_check_at,end_tries,status,finished_at
         FROM cc.job_executions WHERE execution_id=$1`,
        [ended.executionId],
      );
      assert.deepEqual(after, before);
    });

    await check('an open password reset gets no claim', async () => {
      const job = await makeJob({ reset: true });
      const reset = await makeExecution(job, {
        kestra: `api:${job.jobId}`,
      });
      const controlJob = await makeJob();
      const control = await makeExecution(controlJob);
      const claimed = await claim(runtime, 1000);
      const ids = claimed.map((row) => row.executionId);
      assert.ok(ids.includes(control.executionId));
      assert.equal(
        ids.includes(reset.executionId),
        false,
        'the api:<job> execution ID is outside the ID form',
      );
      const row = await adminRow(
        'SELECT end_check_at,end_tries FROM cc.job_executions WHERE execution_id=$1',
        [reset.executionId],
      );
      assert.equal(row.end_check_at, null);
      assert.equal(row.end_tries, 0);
    });

    await check(
      'the age boundary is ten minutes and a deleted job gets no claim',
      async () => {
        const job = await makeJob();
        const young = await makeExecution(job, { number: 1 });
        const old = await makeExecution(job, { number: 2 });
        const deletedJob = await makeJob({ deleted: true });
        const deleted = await makeExecution(deletedJob);
        await admin(
          `UPDATE cc.job_executions
           SET begun_at=clock_timestamp()-interval '590 seconds',
             end_check_at=clock_timestamp()-interval '1 second'
           WHERE execution_id=$1`,
          [young.executionId],
        );
        await admin(
          `UPDATE cc.job_executions
           SET begun_at=clock_timestamp()-interval '610 seconds',
             end_check_at=clock_timestamp()-interval '1 second'
           WHERE execution_id=$1`,
          [old.executionId],
        );
        const claimed = await claim(runtime, 1000);
        const byId = new Map(
          claimed.map((entry) => [entry.executionId, entry]),
        );
        assert.equal(
          byId.get(young.executionId)?.old,
          false,
          '590 seconds is not older than 10 minutes',
        );
        assert.equal(
          byId.get(old.executionId)?.old,
          true,
          '610 seconds is older than 10 minutes',
        );
        assert.equal(
          byId.has(deleted.executionId),
          false,
          'an execution of a deleted job is not due',
        );
        const deletedState = await adminRow(
          `SELECT end_check_at,end_tries FROM cc.job_executions
           WHERE execution_id=$1`,
          [deleted.executionId],
        );
        assert.deepEqual(deletedState, { end_check_at: null, end_tries: 0 });
      },
    );

    await check('the fifth try is the last one', async () => {
      const job = await makeJob();
      const row = await makeExecution(job);
      const expected = [300, 1800, 10800, 86400];
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        await admin(
          `UPDATE cc.job_executions
           SET end_check_at=clock_timestamp()-interval '1 second'
           WHERE execution_id=$1`,
          [row.executionId],
        );
        const claimed = await claim(runtime, 1000);
        const found = claimed.find(
          (entry) => entry.executionId === row.executionId,
        );
        assert.ok(found, `try ${attempt} has a claim`);
        assert.equal(found.tries, attempt - 1);
        assert.equal(await record(runtime, row.executionId, attempt - 1), true);
        const state = await adminRow(
          `SELECT end_tries FROM cc.job_executions WHERE execution_id=$1`,
          [row.executionId],
        );
        assert.equal(state.end_tries, attempt);
        if (attempt <= 4) {
          const seconds = await waitSeconds(row.executionId);
          const wanted = expected[attempt - 1];
          assert.ok(
            seconds > wanted - 5 && seconds <= wanted + 0.5,
            `after try ${attempt} the wait is ${wanted}s (${seconds})`,
          );
        }
      }
      await admin(
        `UPDATE cc.job_executions
         SET end_check_at=clock_timestamp()-interval '1 second'
         WHERE execution_id=$1`,
        [row.executionId],
      );
      for (let run = 0; run < 100; run += 1) {
        const claimed = await claim(runtime, 1000);
        assert.equal(
          claimed.some((entry) => entry.executionId === row.executionId),
          false,
          `timer run ${run + 1} gives no claim after the fifth try`,
        );
      }
      assert.equal(await record(runtime, row.executionId, 4), false);
      const finalState = await adminRow(
        `SELECT end_tries,status,finished_at FROM cc.job_executions
         WHERE execution_id=$1`,
        [row.executionId],
      );
      assert.equal(finalState.end_tries, 5);
      assert.equal(finalState.status, 'running');
      assert.equal(finalState.finished_at, null);
    });

    await check(
      'only the runtime role executes the two functions',
      async () => {
        const rows = await admin(
          `SELECT p.proname,p.prosecdef,p.proconfig,
           has_function_privilege('cc-app',p.oid,'EXECUTE') AS runtime_exec,
           has_function_privilege('cc-kestra',p.oid,'EXECUTE') AS other_exec,
           CASE WHEN p.proacl IS NULL THEN true ELSE
             EXISTS(SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee=0)
           END AS public_exec
         FROM pg_proc p
         WHERE p.pronamespace='cc'::regnamespace AND
           p.proname IN ('claim_open_executions','record_end_try')
         ORDER BY p.proname`,
        );
        assert.equal(rows.length, 2);
        for (const row of rows) {
          assert.equal(
            row.prosecdef,
            true,
            `${row.proname} is SECURITY DEFINER`,
          );
          assert.match(row.proname, /^(claim_open_executions|record_end_try)$/);
          assert.equal(
            (row.proconfig ?? []).some(
              (value) =>
                value.replace(/\s+/g, '') === 'search_path=pg_catalog,cc',
            ),
            true,
            `${row.proname} has the fixed search path`,
          );
          assert.equal(
            row.runtime_exec,
            true,
            `${row.proname} grants the runtime`,
          );
          assert.equal(
            row.other_exec,
            false,
            `${row.proname} grants no other role`,
          );
          assert.equal(
            row.public_exec,
            false,
            `${row.proname} grants PUBLIC nothing`,
          );
        }
      },
    );

    await check(
      'neither function writes a status, a count, or an outcome',
      async () => {
        const job = await makeJob();
        const row = await makeExecution(job, { withBatch: true });
        const snapshot = async () => ({
          job: await adminRow(
            `SELECT status,succeeded,failed,unknown,skipped,expired,cancelled,
             revision,finished_at
           FROM cc.jobs WHERE job_id=$1`,
            [job.jobId],
          ),
          execution: await adminRow(
            `SELECT status,current_step,success_count,failure_count,failure,
             finished_at,started_at,cancel_requested_at
           FROM cc.job_executions WHERE execution_id=$1`,
            [row.executionId],
          ),
          step: await adminRow(
            `SELECT status,batch_count,batches_done,finished_at
           FROM cc.job_execution_steps WHERE execution_id=$1`,
            [row.executionId],
          ),
          batches: await admin(
            `SELECT batch,status,attempt,success_count,failure_count,finished_at
           FROM cc.job_execution_batches WHERE execution_id=$1 ORDER BY batch`,
            [row.executionId],
          ),
        });
        const before = await snapshot();
        await admin(
          `UPDATE cc.job_executions
         SET end_check_at=clock_timestamp()-interval '1 second'
         WHERE execution_id=$1`,
          [row.executionId],
        );
        const claimed = await claim(runtime, 1000);
        assert.ok(
          claimed.some((entry) => entry.executionId === row.executionId),
        );
        assert.equal(await record(runtime, row.executionId, 0), true);
        const after = await snapshot();
        assert.deepEqual(
          after,
          before,
          'the job, execution, step, and batch state stay unchanged',
        );
      },
    );

    await check(
      'neither function ends a job while its flow or one of its batch flows lives',
      async () => {
        const job = await makeJob();
        const row = await makeExecution(job, { withBatch: true });
        await admin(
          `UPDATE cc.job_executions
         SET end_check_at=clock_timestamp()-interval '1 second'
         WHERE execution_id=$1`,
          [row.executionId],
        );
        await claim(runtime, 1000);
        await record(runtime, row.executionId, 0);
        const execution = await adminRow(
          `SELECT status,finished_at FROM cc.job_executions WHERE execution_id=$1`,
          [row.executionId],
        );
        assert.equal(execution.status, 'running');
        assert.equal(execution.finished_at, null);
        const batches = await admin(
          `SELECT status FROM cc.job_execution_batches
         WHERE execution_id=$1 ORDER BY batch`,
          [row.executionId],
        );
        assert.deepEqual(
          batches.map((batch) => batch.status),
          ['running', 'pending'],
        );
      },
    );

    await check('no transaction stays open during a Kestra call', async () => {
      const job = await makeJob();
      const row = await makeExecution(job);
      const pid = (
        await runtime
          .query('SELECT pg_backend_pid() AS pid')
          .then((answer) => answer.rows)
      )[0].pid;
      let observed;
      const observer = await openRuntime();
      const orchestration = {
        jobFlowEnded: async (kestra) => {
          if (kestra !== row.kestra) return false;
          for (let attempt = 0; attempt < 40; attempt++) {
            observed = (
              await observer.query(
                'SELECT state FROM pg_stat_activity WHERE pid=$1',
                [pid],
              )
            ).rows[0];
            if (observed?.state !== 'active') break;
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          return true;
        },
        startJobFinalize: async () => 'execution-1',
      };
      try {
        const service = serviceFor(runtime, orchestration);
        assert.equal(await service.finishEndedJobs(), true);
        assert.equal(
          observed?.state,
          'idle',
          `the runtime connection is idle during the Kestra call (${observed?.state})`,
        );
      } finally {
        await close(observer);
      }
    });

    await check('the claim takes no lock on a job row', async () => {
      const job = await makeJob();
      const row = await makeExecution(job);
      const client = await openRuntime();
      try {
        await client.query('BEGIN');
        const claimed = await claim(client, 1000);
        assert.ok(
          claimed.some((entry) => entry.executionId === row.executionId),
        );
        const locked = await adminRow(
          `SELECT job_id FROM cc.jobs WHERE job_id=$1 FOR UPDATE NOWAIT`,
          [job.jobId],
        );
        assert.equal(locked.job_id, job.jobId);
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
        await close(client);
      }
    });

    await check(
      'two API processes run the check at the same time, 50 times',
      async () => {
        const second = await openRuntime();
        try {
          for (let round = 1; round <= 50; round += 1) {
            const job = await makeJob();
            const row = await makeExecution(job);
            const starts = new Map();
            const orchestration = {
              jobFlowEnded: async (kestra) => kestra === row.kestra,
              startJobFinalize: async (ids) => {
                starts.set(
                  ids.executionId,
                  (starts.get(ids.executionId) ?? 0) + 1,
                );
                return 'execution-start';
              },
            };
            const a = serviceFor(runtime, orchestration);
            const b = serviceFor(second, orchestration);
            const answers = await Promise.all([
              a.finishEndedJobs(),
              b.finishEndedJobs(),
            ]);
            assert.deepEqual(answers, [true, true], `round ${round}`);
            assert.equal(
              starts.get(row.executionId),
              1,
              `round ${round}: each try has one start`,
            );
            const state = await adminRow(
              'SELECT end_tries FROM cc.job_executions WHERE execution_id=$1',
              [row.executionId],
            );
            assert.equal(state.end_tries, 1, `round ${round}: one try`);
          }
        } finally {
          await close(second);
        }
      },
    );

    await check(
      'a finalize that ends the row between the claim and the try gives no start',
      async () => {
        const job = await makeJob();
        const row = await makeExecution(job);
        const started = [];
        const orchestration = {
          jobFlowEnded: async (kestra) => {
            if (kestra !== row.kestra) return false;
            await runtime.query(
              'SELECT cc.finalize_job_execution($1,$2,$3,$4,$5,$6) AS result',
              [customer, row.executionId, 'failed', 0, 0, 'interrupted'],
            );
            return true;
          },
          startJobFinalize: async (ids) => {
            started.push(ids);
            return 'execution-start';
          },
        };
        const service = serviceFor(runtime, orchestration);
        assert.equal(await service.finishEndedJobs(), true);
        assert.deepEqual(started, []);
        const state = await adminRow(
          `SELECT end_tries,status,finished_at FROM cc.job_executions
         WHERE execution_id=$1`,
          [row.executionId],
        );
        assert.equal(state.end_tries, 0);
        assert.equal(state.status, 'failed');
        assert.notEqual(state.finished_at, null);
      },
    );

    await check(
      'a worker that dies at each finalize gets five starts and five log lines',
      async () => {
        const job = await makeJob();
        const row = await makeExecution(job);
        const logged = [];
        let starts = 0;
        const orchestration = {
          jobFlowEnded: async (kestra) => kestra === row.kestra,
          startJobFinalize: async () => {
            starts += 1;
            return 'execution-start';
          },
        };
        const service = serviceFor(runtime, orchestration, logged);
        for (let tryNumber = 1; tryNumber <= 5; tryNumber += 1) {
          await admin(
            `UPDATE cc.job_executions
           SET end_check_at=clock_timestamp()-interval '1 second'
           WHERE execution_id=$1`,
            [row.executionId],
          );
          assert.equal(await service.finishEndedJobs(), true);
          assert.equal(starts, tryNumber, `start ${tryNumber}`);
          assert.equal(logged.length, tryNumber, `log ${tryNumber}`);
        }
        await admin(
          `UPDATE cc.job_executions
         SET end_check_at=clock_timestamp()-interval '1 second'
         WHERE execution_id=$1`,
          [row.executionId],
        );
        for (let run = 0; run < 100; run += 1) {
          assert.equal(await service.finishEndedJobs(), true);
        }
        assert.equal(starts, 5);
        assert.equal(logged.length, 5);
        for (const [index, line] of logged.entries()) {
          assert.ok(line.includes(row.jobId), line);
          assert.ok(line.includes(row.executionId), line);
          assert.ok(line.includes(`try ${index + 1} of 5`), line);
        }
      },
    );
  } finally {
    for (const id of jobIds) {
      await migrator
        .query('DELETE FROM cc.job_publications WHERE job_id=$1', [id])
        .catch(() => undefined);
    }
    await clearJobs(migrator, 'job_id=ANY($1::uuid[])', [jobIds]).catch(
      (error) => {
        failures.push(`cleanup: ${error.message}`);
        results.push(`job end check cleanup: FAIL ${error.message}`);
      },
    );
  }
  if (failures.length)
    throw new Error(`Job end check checks failed: ${failures.join(' | ')}`);
  return results;
}
