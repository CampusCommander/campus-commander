import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createJobFileStore, jobConfigPath } from '@campus/job-files';
import { jobDetailSchema } from '@campus/application-contracts';
import { clearJobs } from './job-cleanup.mjs';

/** The workspace root, for the production API modules that the read checks load. */
const workspace = resolve(import.meta.dirname, '../..');
const load = (path) => import(pathToFileURL(resolve(workspace, path)).href);

/**
 * Job execution slice 3: the schema of design sections 4.1 to 4.4, the status and write-once
 * triggers of section 4, and the seven state functions of design section 6.2.
 *
 * Guards of the card, each with one check:
 * G1  a function of another customer is refused with 22023 and writes nothing
 * G2  a repeated Kestra execution answers the same row and writes nothing
 * G3  a one-off job takes one start execution and refuses a schedule trigger
 * G4  a schedule trigger needs an enabled schedule that is not past its end date
 * G5  a job without a type refuses an execution
 * G6  a lower or other attempt answers stale and leaves the batch row byte-identical
 * G7  a repeated finish of a terminal batch answers done and keeps batches_done
 * G8  every terminal status of every table refuses a further transition, also as the owner
 * G9  every write-once column refuses a change, also as the owner, in the five tables
 * G10 a step with open batches cannot become succeeded
 * G11 a success status with an open step raises, and a failure status closes the open children
 * G12 each state change raises the revision and adds one publication, with status_changed set
 * G13 the runtime role reads the three state tables, holds the seven functions, writes no state
 *     table, reads no schedule row, and PUBLIC holds none
 * G14 no table or new job column holds an entity ID, an entity value, JSON, or an array
 * G15 the schedule shapes, bounds, minute precision, zone, and one schedule per job
 */
export async function qualifyJobExecutions({
  runtime,
  migrator,
  connect,
  close,
}) {
  const results = [];
  const failures = [];
  const jobs = [];
  const devices = [];
  const principals = [];
  const seeded = { connection: false, credential: null, principal: null };
  /** The artifact root of the slice 10a Deprovision detail (review E1). */
  let artifactsRoot;
  const issuer = 'https://jobs-execution.example.test';
  const timezone = 'America/New_York';
  const otherCustomer = 'C0othercustomer';
  const admin = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows);
  const adminRow = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows[0]);
  const runtimeRow = (text, values = []) =>
    runtime.query(text, values).then((answer) => answer.rows[0]);
  const call = (text, values = []) =>
    runtimeRow(text, values).then((row) => row.result);
  const check = async (name, body) => {
    try {
      await body();
      results.push(`${name}: pass`);
    } catch (error) {
      failures.push(name);
      results.push(
        `${name}: FAIL ${error.code ? `${error.code} ` : ''}${error.message} [${(
          error.stack ?? ''
        )
          .split('\n')
          .slice(1, 4)
          .map((line) => line.trim())
          .join(' | ')}]`,
      );
    }
    await clean();
    process.stderr.write(`check ${results.at(-1)}\n`);
  };
  const rejectCode = (promise, code) =>
    assert.rejects(promise, (error) => {
      assert.equal(
        error.code,
        code,
        `expected SQLSTATE ${code}, got ${error.code}: ${error.message}`,
      );
      return true;
    });

  // The suite takes the connection of the run, and creates one example connection when it runs
  // alone, as direct-grants.integration.mjs:269-304 does.
  let connection = (
    await adminRow('SELECT customer_id FROM cc.google_connection LIMIT 1')
  )?.customer_id;
  const requester = await principal('requester');
  if (!connection) {
    connection = 'C0jobexecfixture';
    const credential = randomUUID();
    await admin(
      'INSERT INTO cc.google_credentials(id,generation,customer_id,envelope,client_id,delegated_subject) VALUES($1,6001,$2,NULL,$3,$4)',
      [credential, connection, '123456', 'admin@example.org'],
    );
    seeded.credential = credential;
    await admin(
      `INSERT INTO cc.google_connection(customer_id,credential_id,generation,observation,observed_at,confirmed_by,encryption_key_id)
       VALUES($1,$2,6001,$3::jsonb,clock_timestamp(),$4,'fixture-key')`,
      [
        connection,
        credential,
        JSON.stringify({
          customerId: connection,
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
        requester,
      ],
    );
    seeded.connection = true;
  }
  const customerId = connection;
  // The start path repeats the active-connection check after its last lock (slice 7a, 043), so the
  // suite runs against an active connection and restores the previous state for later suites.
  const connectionState = await adminRow(
    'SELECT active FROM cc.google_connection WHERE singleton',
  );
  if (connectionState?.active !== true)
    await admin('UPDATE cc.google_connection SET active=true WHERE singleton');

  async function principal(label) {
    const id = randomUUID();
    await admin(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
      [id, issuer, id, `Jobs execution ${label}`],
    );
    principals.push(id);
    if (!seeded.principal) seeded.principal = id;
    return id;
  }

  let display = 990000;
  const makeJob = async ({ typed = true, paths = null } = {}) => {
    const jobId = randomUUID();
    display += 1;
    await admin(
      `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,requested_by,
        generation,correlation_id,target_count,target_org_unit_paths,type,workflow,config_path)
       VALUES($1,$2,$3,'device-update','devices','accepted',$4,1,$5,1,$9,$6,$7,$8)`,
      [
        jobId,
        `UPD-${display}`,
        customerId,
        requester,
        randomUUID(),
        typed ? 'deviceUpdate' : null,
        typed ? 'device_update' : null,
        typed ? `${jobId}/jobConfig.json` : null,
        paths,
      ],
    );
    jobs.push(jobId);
    return jobId;
  };

  const startDate = new Date().toISOString().slice(0, 10);
  const scheduleInsert = (jobId, over = {}) =>
    admin(
      `INSERT INTO cc.job_schedules(schedule_id,job_id,frequency,weekdays,week_interval,week_anchor,
        month_edge,month_weekday,month_weekday_position,run_time,timezone,start_date,end_date,enabled,
        kestra_flow_id,created_by,created_at,changed_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,
         COALESCE($17::timestamptz,clock_timestamp()),COALESCE($18::timestamptz,clock_timestamp()))`,
      [
        over.schedule_id ?? randomUUID(),
        jobId,
        over.frequency ?? 'daily',
        over.weekdays ?? null,
        over.week_interval ?? null,
        over.week_anchor ?? null,
        over.month_edge ?? null,
        over.month_weekday ?? null,
        over.month_weekday_position ?? null,
        over.run_time ?? '08:30',
        over.timezone ?? timezone,
        over.start_date === undefined ? startDate : over.start_date,
        over.end_date ?? null,
        over.enabled ?? true,
        over.kestra_flow_id ?? 'schedule_daily',
        over.created_by ?? requester,
        over.created_at ?? null,
        over.changed_at ?? null,
      ],
    );

  const createExecution = (jobId, options = {}) =>
    call('SELECT cc.create_job_execution($1,$2,$3,$4,$5) AS result', [
      options.customer ?? customerId,
      jobId,
      options.trigger ?? 'start',
      options.kestra ?? `kestra-${randomUUID()}`,
      options.steps ?? ['split'],
    ]);
  const startStep = (executionId, step, items = null, customer = customerId) =>
    call('SELECT cc.start_job_execution_step($1,$2,$3,$4) AS result', [
      customer,
      executionId,
      step,
      items,
    ]);
  const claimBatch = (
    executionId,
    step,
    batch,
    attempt,
    customer = customerId,
  ) =>
    call('SELECT cc.claim_job_execution_batch($1,$2,$3,$4,$5) AS result', [
      customer,
      executionId,
      step,
      batch,
      attempt,
    ]);
  const finishBatch = (
    executionId,
    step,
    batch,
    attempt,
    status,
    success,
    failure,
    customer = customerId,
  ) =>
    call(
      'SELECT cc.finish_job_execution_batch($1,$2,$3,$4,$5,$6,$7,$8) AS result',
      [customer, executionId, step, batch, attempt, status, success, failure],
    );
  const finishStep = (executionId, step, status, customer = customerId) =>
    call('SELECT cc.finish_job_execution_step($1,$2,$3,$4) AS result', [
      customer,
      executionId,
      step,
      status,
    ]);
  const recordPollRound = (
    executionId,
    step,
    batch,
    attempt,
    success,
    failure,
    customer = customerId,
  ) =>
    call(
      'SELECT cc.record_job_execution_poll_round($1,$2,$3,$4,$5,$6,$7) AS result',
      [customer, executionId, step, batch, attempt, success, failure],
    );
  const setAwaiting = (executionId, awaiting, customer = customerId) =>
    call('SELECT cc.set_job_execution_awaiting($1,$2,$3) AS result', [
      customer,
      executionId,
      awaiting,
    ]);
  const finalizeExecution = (
    executionId,
    status,
    success,
    failure,
    code = null,
    customer = customerId,
  ) =>
    call('SELECT cc.finalize_job_execution($1,$2,$3,$4,$5,$6) AS result', [
      customer,
      executionId,
      status,
      success,
      failure,
      code,
    ]);
  const finishBatchFull = (
    executionId,
    step,
    batch,
    attempt,
    status,
    success,
    failure,
    skipped,
    paths,
    customer = customerId,
  ) =>
    call(
      'SELECT cc.finish_job_execution_batch($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS result',
      [
        customer,
        executionId,
        step,
        batch,
        attempt,
        status,
        success,
        failure,
        skipped,
        paths,
      ],
    );
  const finalizeExecutionFull = (
    executionId,
    status,
    success,
    failure,
    code,
    skipped,
    customer = customerId,
  ) =>
    call('SELECT cc.finalize_job_execution($1,$2,$3,$4,$5,$6,$7) AS result', [
      customer,
      executionId,
      status,
      success,
      failure,
      code,
      skipped,
    ]);
  // Migration 090: the four counts of the entries that are not a failed item. A test names only
  // the counts that it sets, and a named null reaches the function.
  const countValues = ({
    skipped = 0,
    cancelled = 0,
    unknown = 0,
    expired = 0,
  }) => [skipped, cancelled, unknown, expired];
  const finishCounted = (
    executionId,
    step,
    attempt,
    status,
    success,
    failure,
    counts,
  ) =>
    call(
      `SELECT cc.finish_job_execution_batch($1,$2,$3,0,$4,$5,$6,$7,p_skipped=>$8,p_cancelled=>$9,
        p_unknown=>$10,p_expired=>$11) AS result`,
      [
        customerId,
        executionId,
        step,
        attempt,
        status,
        success,
        failure,
        ...countValues(counts),
      ],
    );
  const recordCounted = (
    executionId,
    step,
    attempt,
    success,
    failure,
    counts,
  ) =>
    call(
      `SELECT cc.record_job_execution_poll_round($1,$2,$3,0,$4,$5,$6,p_skipped=>$7,
        p_cancelled=>$8,p_unknown=>$9,p_expired=>$10) AS result`,
      [
        customerId,
        executionId,
        step,
        attempt,
        success,
        failure,
        ...countValues(counts),
      ],
    );
  const finalizeCounted = (
    executionId,
    status,
    success,
    failure,
    code,
    counts,
  ) =>
    call(
      `SELECT cc.finalize_job_execution($1,$2,$3,$4,$5,$6,p_skipped=>$7,p_cancelled=>$8,
        p_unknown=>$9,p_expired=>$10) AS result`,
      [
        customerId,
        executionId,
        status,
        success,
        failure,
        code,
        ...countValues(counts),
      ],
    );

  const executionText = (id) =>
    adminRow(
      'SELECT to_jsonb(e)::text AS row FROM cc.job_executions e WHERE e.execution_id=$1',
      [id],
    ).then((row) => row.row);
  const stepText = (id, step) =>
    adminRow(
      'SELECT to_jsonb(s)::text AS row FROM cc.job_execution_steps s WHERE s.execution_id=$1 AND s.step_name=$2',
      [id, step],
    ).then((row) => row.row);
  const batchText = (id, step, batch) =>
    adminRow(
      'SELECT to_jsonb(b)::text AS row FROM cc.job_execution_batches b WHERE b.execution_id=$1 AND b.step_name=$2 AND b.batch=$3',
      [id, step, batch],
    ).then((row) => row.row);
  const revisionOf = async (jobId) =>
    Number(
      (
        await adminRow(
          'SELECT revision::int AS revision FROM cc.jobs WHERE job_id=$1',
          [jobId],
        )
      ).revision,
    );
  const publicationsOf = async (jobId) =>
    Number(
      (
        await adminRow(
          'SELECT count(*)::int AS count FROM cc.job_publications WHERE job_id=$1',
          [jobId],
        )
      ).count,
    );
  const stateOf = async (jobId) => ({
    revision: await revisionOf(jobId),
    publications: await publicationsOf(jobId),
  });
  const lastPublication = (jobId) =>
    adminRow(
      `SELECT status_changed FROM cc.job_publications WHERE job_id=$1
        ORDER BY publication_id DESC LIMIT 1`,
      [jobId],
    );
  const assertChange = async (jobId, before, statusChanged) => {
    assert.equal(
      await revisionOf(jobId),
      before.revision + 1,
      'revision raised',
    );
    assert.equal(
      await publicationsOf(jobId),
      before.publications + 1,
      'one publication added',
    );
    assert.equal(
      (await lastPublication(jobId)).status_changed,
      statusChanged,
      'the publication status_changed flag',
    );
  };
  const assertNoWrite = async (jobId, row, before, text) => {
    assert.deepEqual(
      await stateOf(jobId),
      before,
      'the job revision and outbox',
    );
    if (row) assert.equal(await row(), text, 'the row is unchanged');
  };

  async function clean() {
    for (const jobId of jobs.splice(0))
      await clearJobs(admin, 'job_id=$1', [jobId]).catch(() => undefined);
    for (const deviceId of devices.splice(0))
      await admin(
        'DELETE FROM cc.devices WHERE customer_id=$1 AND device_id=$2',
        [customerId, deviceId],
      ).catch(() => undefined);
  }

  try {
    // -------------------------------------------------------------------------------------------
    // The tables, their constraints, and their write-once triggers.
    // -------------------------------------------------------------------------------------------
    await check(
      'the execution table holds its state, identity, folder, failure, and cancel rules',
      async () => {
        const jobId = await makeJob();
        let numbers = 0;
        const insert = (over = {}) => {
          numbers += 1;
          const executionId = over.execution_id ?? randomUUID();
          return admin(
            `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,
              status,folder_path,finished_at,started_at,success_count,failure_count,failure,
              cancel_requested_at,cancel_requested_by,run_subject)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,(SELECT requested_by FROM cc.jobs WHERE job_id=$2))`,
            [
              executionId,
              over.job_id ?? jobId,
              over.number ?? numbers,
              over.trigger ?? 'start',
              over.kestra_execution_id ?? randomUUID(),
              over.status ?? 'queued',
              over.folder_path ?? `${over.job_id ?? jobId}/${executionId}`,
              over.finished_at ?? null,
              over.started_at ?? null,
              over.success_count ?? 0,
              over.failure_count ?? 0,
              over.failure ?? null,
              over.cancel_requested_at ?? null,
              over.cancel_requested_by ?? null,
            ],
          );
        };
        await insert();
        await rejectCode(insert({ number: 0 }), '23514');
        await rejectCode(insert({ trigger: 'bogus' }), '23514');
        await rejectCode(
          insert({ folder_path: `${jobId}/${randomUUID()}` }),
          '23514',
        );
        await rejectCode(insert({ finished_at: new Date() }), '23514');
        await rejectCode(
          insert({ status: 'running', started_at: null }),
          '23514',
        );
        // Review ruling R2: the table keeps the failure-code rule for completed; the per-type
        // count rules live in cc.finalize_job_execution because a table CHECK cannot see the type.
        const completedWithFailure = await insert({
          status: 'completed',
          started_at: new Date(),
          finished_at: new Date(),
          failure_count: 1,
        });
        assert.ok(completedWithFailure);
        await rejectCode(
          insert({
            status: 'completed',
            started_at: new Date(),
            finished_at: new Date(),
            failure_count: 1,
            failure: 'request-failed',
          }),
          '23514',
        );
        const allRejected = await insert({
          status: 'completed-with-errors',
          started_at: new Date(),
          finished_at: new Date(),
          success_count: 0,
          failure_count: 1,
        });
        assert.ok(allRejected);
        const zeroFailure = await insert({
          status: 'completed-with-errors',
          started_at: new Date(),
          finished_at: new Date(),
          success_count: 0,
          failure_count: 0,
        });
        assert.ok(zeroFailure);
        await rejectCode(
          insert({ status: 'cancelled', finished_at: new Date() }),
          '23514',
        );
        await rejectCode(insert({ cancel_requested_at: new Date() }), '23514');
        await rejectCode(insert({ failure: 'not-a-code' }), '23514');
        const running = await adminRow(
          'SELECT status,started_at FROM cc.job_executions WHERE job_id=$1 AND status=$2',
          [jobId, 'running'],
        );
        assert.equal(running, undefined, 'no refused row lands');
        // The same kestra execution ID takes one row.
        const kestra = randomUUID();
        await insert({ kestra_execution_id: kestra });
        await rejectCode(insert({ kestra_execution_id: kestra }), '23505');
        // The execution number is unique within its job.
        await rejectCode(insert({ number: 1 }), '23505');
      },
    );

    await check(
      'the execution table records the run subject and begin time with the start check and both audit indexes',
      async () => {
        const jobId = await makeJob();
        const missingId = randomUUID();
        await rejectCode(
          admin(
            `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,
              folder_path)
             VALUES($1,$2,1,'start',$3,$4)`,
            [missingId, jobId, randomUUID(), `${jobId}/${missingId}`],
          ),
          '23514',
        );
        const started = await createExecution(jobId, { steps: ['split'] });
        const row = await adminRow(
          `SELECT e.run_subject,j.requested_by,e.begun_at
             FROM cc.job_executions e JOIN cc.jobs j ON j.job_id=e.job_id
            WHERE e.execution_id=$1`,
          [started.executionId],
        );
        assert.equal(row.requested_by, requester);
        assert.equal(row.run_subject, requester);
        assert.ok(
          row.begun_at instanceof Date,
          'begun_at holds the begin time',
        );
        const unknownSubjectId = randomUUID();
        await rejectCode(
          admin(
            `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,
              folder_path,run_subject)
             VALUES($1,$2,2,'start',$3,$4,$5)`,
            [
              unknownSubjectId,
              jobId,
              randomUUID(),
              `${jobId}/${unknownSubjectId}`,
              randomUUID(),
            ],
          ),
          '23503',
        );
        const indexes = await admin(
          `SELECT indexdef FROM pg_indexes
            WHERE schemaname='cc' AND tablename='job_executions'`,
        );
        assert.ok(
          indexes.some((entry) =>
            entry.indexdef.includes('(begun_at DESC, execution_id DESC)'),
          ),
          'the begin time index exists',
        );
        assert.ok(
          indexes.some((entry) =>
            entry.indexdef.includes(
              '(run_subject, begun_at DESC, execution_id DESC)',
            ),
          ),
          'the run subject index exists',
        );
      },
    );

    await check(
      'the step and batch tables hold their count rules',
      async () => {
        const jobId = await makeJob();
        const { executionId } = await createExecution(jobId, {
          steps: ['split'],
        });
        const step = (over = {}) =>
          admin(
            `INSERT INTO cc.job_execution_steps(execution_id,step_name,position,status,
              batch_count,batches_done)
             VALUES($1,$2,$3,$4,$5,$6)`,
            [
              executionId,
              over.step_name ?? 'stepOne',
              over.position ?? 0,
              over.status ?? 'pending',
              over.batch_count ?? null,
              over.batches_done ?? null,
            ],
          );
        await rejectCode(step({ batch_count: 2 }), '23514');
        await rejectCode(
          step({ step_name: 'stepTwo', batch_count: 2, batches_done: 3 }),
          '23514',
        );
        await rejectCode(
          step({
            step_name: 'stepThree',
            status: 'succeeded',
            batch_count: 2,
            batches_done: 1,
          }),
          '23514',
        );
        await rejectCode(step({ step_name: 'Bad' }), '23514');
        await rejectCode(
          step({ step_name: 'stepFour', position: -1 }),
          '23514',
        );
        await step({ step_name: 'extra', status: 'pending' });
        const batch = (over = {}) =>
          admin(
            `INSERT INTO cc.job_execution_batches(execution_id,step_name,batch,status,attempt,
              item_count,success_count,failure_count)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
            [
              executionId,
              over.step_name ?? 'extra',
              over.batch ?? 0,
              over.status ?? 'pending',
              over.attempt ?? null,
              over.item_count ?? 2,
              over.success_count ?? 0,
              over.failure_count ?? 0,
            ],
          );
        await batch();
        await rejectCode(batch({ batch: -1 }), '23514');
        await rejectCode(batch({ batch: 1, item_count: 0 }), '23514');
        await batch({
          batch: 1,
          status: 'succeeded',
          attempt: 0,
          success_count: 1,
        });
        await batch({
          batch: 2,
          status: 'succeeded',
          attempt: 0,
          success_count: 0,
          failure_count: 0,
        });
        await rejectCode(
          batch({ batch: 3, success_count: 2, failure_count: 1 }),
          '23514',
        );
        await rejectCode(batch({ batch: 3, status: 'running' }), '23514');
        await batch({
          batch: 3,
          status: 'succeeded',
          attempt: 0,
          success_count: 2,
          failure_count: 0,
        });
        await rejectCode(
          batch({ batch: 4, step_name: 'no-such-step' }),
          '23503',
        );
      },
    );

    await check(
      'the job model columns move together, stay write-once, and keep the config path',
      async () => {
        const jobId = await makeJob();
        await rejectCode(
          admin('UPDATE cc.jobs SET workflow=$2 WHERE job_id=$1', [
            jobId,
            'other_flow',
          ]),
          '22023',
        );
        await rejectCode(
          admin('UPDATE cc.jobs SET config_path=$2 WHERE job_id=$1', [
            jobId,
            `${jobId}/other.json`,
          ]),
          '22023',
        );
        await rejectCode(
          admin('UPDATE cc.jobs SET type=$2 WHERE job_id=$1', [
            jobId,
            'deviceExport',
          ]),
          '22023',
        );
        const plain = await makeJob({ typed: false });
        await rejectCode(
          admin('UPDATE cc.jobs SET type=$2 WHERE job_id=$1', [
            plain,
            'deviceSync',
          ]),
          '23514',
        );
        await rejectCode(
          admin(
            'UPDATE cc.jobs SET type=$2,workflow=$3,config_path=$4 WHERE job_id=$1',
            [plain, 'deviceSync', 'device_sync', `${plain}/wrong.json`],
          ),
          '23514',
        );
        await admin(
          'UPDATE cc.jobs SET type=$2,workflow=$3,config_path=$4 WHERE job_id=$1',
          [plain, 'deviceSync', 'device_sync', `${plain}/jobConfig.json`],
        );
        const stored = await adminRow(
          'SELECT type,workflow,config_path FROM cc.jobs WHERE job_id=$1',
          [plain],
        );
        assert.deepEqual(stored, {
          type: 'deviceSync',
          workflow: 'device_sync',
          config_path: `${plain}/jobConfig.json`,
        });
        await rejectCode(
          admin(
            'UPDATE cc.jobs SET type=$2,workflow=$3,config_path=$4 WHERE job_id=$1',
            [plain, 'deviceExport', 'device_export', `${plain}/jobConfig.json`],
          ),
          '22023',
        );
      },
    );

    await check(
      'the schedule table holds each rule kind, its fields, and every bound',
      async () => {
        const daily = await makeJob();
        const weekly = await makeJob();
        const first = await makeJob();
        const last = await makeJob();
        const thirdWednesday = await makeJob();
        const lastSunday = await makeJob();
        await scheduleInsert(daily);
        await scheduleInsert(weekly, {
          frequency: 'weekly',
          weekdays: [1, 3, 5],
          week_interval: 2,
          week_anchor: startDate,
          kestra_flow_id: 'schedule_weekly',
        });
        await scheduleInsert(first, {
          frequency: 'monthly-day',
          month_edge: 'first',
          kestra_flow_id: 'schedule_first_day',
        });
        await scheduleInsert(last, {
          frequency: 'monthly-day',
          month_edge: 'last',
          kestra_flow_id: 'schedule_last_day',
        });
        await scheduleInsert(thirdWednesday, {
          frequency: 'monthly-weekday',
          month_weekday: 3,
          month_weekday_position: '3',
          kestra_flow_id: 'schedule_third_wednesday',
        });
        await scheduleInsert(lastSunday, {
          frequency: 'monthly-weekday',
          month_weekday: 7,
          month_weekday_position: 'last',
          kestra_flow_id: 'schedule_last_sunday',
        });
        const stored = await admin(
          `SELECT frequency,weekdays,week_interval,week_anchor,month_edge,month_weekday,
            month_weekday_position,start_date FROM cc.job_schedules ORDER BY kestra_flow_id`,
        );
        assert.deepEqual(
          stored.map((row) => ({
            frequency: row.frequency,
            weekdays: row.weekdays,
            week_interval: row.week_interval,
            week_anchor:
              row.week_anchor === null
                ? null
                : row.week_anchor.toISOString().slice(0, 10),
            month_edge: row.month_edge,
            month_weekday: row.month_weekday,
            month_weekday_position: row.month_weekday_position,
          })),
          [
            {
              frequency: 'daily',
              weekdays: null,
              week_interval: null,
              week_anchor: null,
              month_edge: null,
              month_weekday: null,
              month_weekday_position: null,
            },
            {
              frequency: 'monthly-day',
              weekdays: null,
              week_interval: null,
              week_anchor: null,
              month_edge: 'first',
              month_weekday: null,
              month_weekday_position: null,
            },
            {
              frequency: 'monthly-day',
              weekdays: null,
              week_interval: null,
              week_anchor: null,
              month_edge: 'last',
              month_weekday: null,
              month_weekday_position: null,
            },
            {
              frequency: 'monthly-weekday',
              weekdays: null,
              week_interval: null,
              week_anchor: null,
              month_edge: null,
              month_weekday: 7,
              month_weekday_position: 'last',
            },
            {
              frequency: 'monthly-weekday',
              weekdays: null,
              week_interval: null,
              week_anchor: null,
              month_edge: null,
              month_weekday: 3,
              month_weekday_position: '3',
            },
            {
              frequency: 'weekly',
              weekdays: [1, 3, 5],
              week_interval: 2,
              week_anchor: startDate,
              month_edge: null,
              month_weekday: null,
              month_weekday_position: null,
            },
          ],
        );
        // The schema stores no day-of-month number.
        assert.equal(
          (
            await adminRow(
              `SELECT count(*)::int AS count FROM information_schema.columns
                WHERE table_schema='cc' AND table_name='job_schedules' AND
                  column_name='month_day'`,
            )
          ).count,
          0,
          'no month_day column exists',
        );
        // One schedule per job.
        await rejectCode(scheduleInsert(daily), '23505');
        const shapes = await makeJob();
        // weekly: one or more ISO weekdays, a week interval, and an anchor date.
        await rejectCode(
          scheduleInsert(shapes, {
            frequency: 'weekly',
            weekdays: [0],
            week_interval: 2,
            week_anchor: startDate,
          }),
          '23514',
        );
        await rejectCode(
          scheduleInsert(shapes, {
            frequency: 'weekly',
            weekdays: [8],
            week_interval: 2,
            week_anchor: startDate,
          }),
          '23514',
        );
        await rejectCode(
          scheduleInsert(shapes, {
            frequency: 'weekly',
            weekdays: [2, 2],
            week_interval: 2,
            week_anchor: startDate,
          }),
          '23514',
        );
        await rejectCode(
          scheduleInsert(shapes, {
            frequency: 'weekly',
            weekdays: [],
            week_interval: 2,
            week_anchor: startDate,
          }),
          '23514',
        );
        await rejectCode(
          scheduleInsert(shapes, {
            frequency: 'weekly',
            week_interval: 2,
            week_anchor: startDate,
          }),
          '23514',
        );
        await rejectCode(
          scheduleInsert(shapes, {
            frequency: 'weekly',
            weekdays: [1],
            week_anchor: startDate,
          }),
          '23514',
        );
        await rejectCode(
          scheduleInsert(shapes, {
            frequency: 'weekly',
            weekdays: [1],
            week_interval: 0,
            week_anchor: startDate,
          }),
          '23514',
        );
        await rejectCode(
          scheduleInsert(shapes, {
            frequency: 'weekly',
            weekdays: [1],
            week_interval: 2,
          }),
          '23514',
        );
        await rejectCode(
          scheduleInsert(shapes, {
            frequency: 'weekly',
            weekdays: [1],
            week_interval: 2,
            week_anchor: startDate,
            month_edge: 'first',
          }),
          '23514',
        );
        // monthly-day: first or last only.
        await rejectCode(
          scheduleInsert(shapes, { frequency: 'monthly-day' }),
          '23514',
        );
        await rejectCode(
          scheduleInsert(shapes, {
            frequency: 'monthly-day',
            month_edge: 'middle',
          }),
          '23514',
        );
        await rejectCode(
          scheduleInsert(shapes, {
            frequency: 'monthly-day',
            month_edge: 'first',
            month_weekday: 3,
          }),
          '23514',
        );
        // monthly-weekday: an ISO weekday and an ordinal 1 to 5 or last.
        await rejectCode(
          scheduleInsert(shapes, {
            frequency: 'monthly-weekday',
            month_weekday_position: '3',
          }),
          '23514',
        );
        await rejectCode(
          scheduleInsert(shapes, {
            frequency: 'monthly-weekday',
            month_weekday: 3,
          }),
          '23514',
        );
        await rejectCode(
          scheduleInsert(shapes, {
            frequency: 'monthly-weekday',
            month_weekday: 0,
            month_weekday_position: '3',
          }),
          '23514',
        );
        await rejectCode(
          scheduleInsert(shapes, {
            frequency: 'monthly-weekday',
            month_weekday: 8,
            month_weekday_position: '3',
          }),
          '23514',
        );
        await rejectCode(
          scheduleInsert(shapes, {
            frequency: 'monthly-weekday',
            month_weekday: 3,
            month_weekday_position: '0',
          }),
          '23514',
        );
        await rejectCode(
          scheduleInsert(shapes, {
            frequency: 'monthly-weekday',
            month_weekday: 3,
            month_weekday_position: '6',
          }),
          '23514',
        );
        await rejectCode(
          scheduleInsert(shapes, {
            frequency: 'monthly-weekday',
            month_weekday: 3,
            month_weekday_position: 'first',
          }),
          '23514',
        );
        await rejectCode(
          scheduleInsert(shapes, {
            frequency: 'monthly-weekday',
            month_weekday: 3,
            month_weekday_position: '3',
            weekdays: [1],
          }),
          '23514',
        );
        // daily holds none of the other fields.
        await rejectCode(scheduleInsert(shapes, { weekdays: [1] }), '23514');
        await rejectCode(scheduleInsert(shapes, { week_interval: 2 }), '23514');
        await rejectCode(
          scheduleInsert(shapes, {
            month_weekday: 3,
            month_weekday_position: '3',
          }),
          '23514',
        );
        // The start date is required, and the end date cannot precede it.
        await rejectCode(scheduleInsert(shapes, { start_date: null }), '23502');
        await rejectCode(
          scheduleInsert(shapes, { end_date: '2000-01-01' }),
          '23514',
        );
        // Minute precision, the IANA zone, and the posix/ and right/ copies.
        await rejectCode(
          scheduleInsert(shapes, { run_time: '08:30:15' }),
          '23514',
        );
        await rejectCode(
          scheduleInsert(shapes, { run_time: '08:30:00.5' }),
          '23514',
        );
        await rejectCode(
          scheduleInsert(shapes, { timezone: 'Not/AZone' }),
          '23514',
        );
        await rejectCode(
          scheduleInsert(shapes, { timezone: 'posix/America/New_York' }),
          '23514',
        );
        await rejectCode(
          scheduleInsert(shapes, { timezone: 'right/America/New_York' }),
          '23514',
        );
        await rejectCode(
          scheduleInsert(shapes, {
            created_at: '2000-01-01T00:00:00Z',
            changed_at: '1999-01-01T00:00:00Z',
          }),
          '23514',
        );
        // The schedule identity columns are write-once.
        const scheduleId = stored.length
          ? (
              await adminRow(
                'SELECT schedule_id FROM cc.job_schedules WHERE job_id=$1',
                [daily],
              )
            ).schedule_id
          : null;
        for (const statement of [
          'UPDATE cc.job_schedules SET schedule_id=$2 WHERE schedule_id=$1',
          'UPDATE cc.job_schedules SET job_id=$2 WHERE schedule_id=$1',
          'UPDATE cc.job_schedules SET created_by=$2 WHERE schedule_id=$1',
          'UPDATE cc.job_schedules SET created_at=clock_timestamp() WHERE schedule_id=$1',
        ])
          await rejectCode(
            admin(
              statement,
              statement.includes('$2')
                ? [scheduleId, randomUUID()]
                : [scheduleId],
            ),
            '22023',
          );
        await admin(
          'UPDATE cc.job_schedules SET enabled=false,changed_by=$2,changed_at=clock_timestamp() WHERE schedule_id=$1',
          [scheduleId, requester],
        );
        assert.equal(
          (
            await adminRow(
              'SELECT enabled FROM cc.job_schedules WHERE schedule_id=$1',
              [scheduleId],
            )
          ).enabled,
          false,
        );
        // The week fields of a weekly rule are mutable, and the same rule is refused when it fails
        // its bounds again.
        await rejectCode(
          admin(
            'UPDATE cc.job_schedules SET week_interval=0 WHERE schedule_id=$1',
            [scheduleId],
          ),
          '23514',
        );
      },
    );

    // -------------------------------------------------------------------------------------------
    // The status graph of every table, through the functions and as the owner role.
    // -------------------------------------------------------------------------------------------
    await check(
      'the execution status graph refuses every transition out of a terminal row, also as the owner',
      async () => {
        const terminal = {};
        const completed = await makeJob();
        const completedRun = await createExecution(completed, {
          steps: ['split'],
        });
        await startStep(completedRun.executionId, 'split');
        await finishStep(completedRun.executionId, 'split', 'succeeded');
        await finalizeExecution(completedRun.executionId, 'completed', 2, 0);
        terminal.completed = completedRun.executionId;
        const errors = await makeJob();
        const errorsRun = await createExecution(errors, { steps: ['split'] });
        await startStep(errorsRun.executionId, 'split');
        await finishStep(errorsRun.executionId, 'split', 'succeeded');
        await finalizeExecution(
          errorsRun.executionId,
          'completed-with-errors',
          3,
          2,
        );
        terminal['completed-with-errors'] = errorsRun.executionId;
        const failed = await makeJob();
        const failedRun = await createExecution(failed);
        await finalizeExecution(
          failedRun.executionId,
          'failed',
          0,
          2,
          'network-failure',
        );
        terminal.failed = failedRun.executionId;
        const review = await makeJob();
        const reviewRun = await createExecution(review, { steps: ['split'] });
        await startStep(reviewRun.executionId, 'split');
        await finalizeExecution(reviewRun.executionId, 'needs-review', 1, 1);
        terminal['needs-review'] = reviewRun.executionId;
        const cancelled = await makeJob();
        const cancelledRun = await createExecution(cancelled);
        await admin(
          `UPDATE cc.job_executions SET cancel_requested_at=clock_timestamp(),
            cancel_requested_by=$2 WHERE execution_id=$1`,
          [cancelledRun.executionId, requester],
        );
        await finalizeExecution(cancelledRun.executionId, 'cancelled', 0, 0);
        terminal.cancelled = cancelledRun.executionId;
        for (const [status, executionId] of Object.entries(terminal)) {
          const target = status === 'needs-review' ? 'failed' : 'needs-review';
          const before = await executionText(executionId);
          await rejectCode(
            admin(
              'UPDATE cc.job_executions SET status=$2 WHERE execution_id=$1',
              [executionId, target],
            ),
            '22023',
          );
          assert.equal(
            await executionText(executionId),
            before,
            `${status} holds its row`,
          );
          // A terminal row never changes, even without a status change.
          await rejectCode(
            admin(
              'UPDATE cc.job_executions SET finished_at=clock_timestamp() WHERE execution_id=$1',
              [executionId],
            ),
            '22023',
          );
          assert.equal(
            await executionText(executionId),
            before,
            `${status} holds its time`,
          );
        }
        // The non-terminal edges hold their own graph.
        const fresh = await makeJob();
        const freshRun = await createExecution(fresh);
        await rejectCode(
          admin(
            "UPDATE cc.job_executions SET status='completed',finished_at=clock_timestamp() WHERE execution_id=$1",
            [freshRun.executionId],
          ),
          '22023',
        );
        await rejectCode(
          admin(
            "UPDATE cc.job_executions SET status='awaiting-devices' WHERE execution_id=$1",
            [freshRun.executionId],
          ),
          '22023',
        );
        await startStep(freshRun.executionId, 'split');
        await rejectCode(
          admin(
            "UPDATE cc.job_executions SET status='queued',started_at=NULL WHERE execution_id=$1",
            [freshRun.executionId],
          ),
          '22023',
        );
      },
    );

    await check(
      'the step status graph refuses every transition out of a terminal row, also as the owner',
      async () => {
        const jobId = await makeJob();
        const { executionId } = await createExecution(jobId, {
          steps: ['split', 'updateApiData', 'cancelledStep', 'skippedStep'],
        });
        await startStep(executionId, 'split');
        await finishStep(executionId, 'split', 'succeeded');
        await startStep(executionId, 'updateApiData');
        await finishStep(executionId, 'updateApiData', 'failed');
        await finishStep(executionId, 'cancelledStep', 'cancelled');
        await finishStep(executionId, 'skippedStep', 'skipped');
        for (const [step, status] of [
          ['split', 'succeeded'],
          ['updateApiData', 'failed'],
          ['cancelledStep', 'cancelled'],
          ['skippedStep', 'skipped'],
        ]) {
          const before = await stepText(executionId, step);
          await rejectCode(
            admin(
              'UPDATE cc.job_execution_steps SET status=$3 WHERE execution_id=$1 AND step_name=$2',
              [executionId, step, 'pending'],
            ),
            '22023',
          );
          assert.equal(await stepText(executionId, step), before, status);
          await rejectCode(
            admin(
              'UPDATE cc.job_execution_steps SET finished_at=clock_timestamp() WHERE execution_id=$1 AND step_name=$2',
              [executionId, step],
            ),
            '22023',
          );
          assert.equal(await stepText(executionId, step), before, status);
        }
        const fresh = await makeJob();
        const freshRun = await createExecution(fresh, {
          steps: ['split', 'updateApiData'],
        });
        await rejectCode(
          admin(
            "UPDATE cc.job_execution_steps SET status='succeeded' WHERE execution_id=$1 AND step_name='split'",
            [freshRun.executionId],
          ),
          '22023',
        );
        await startStep(freshRun.executionId, 'split');
        await rejectCode(
          admin(
            "UPDATE cc.job_execution_steps SET status='skipped' WHERE execution_id=$1 AND step_name='split'",
            [freshRun.executionId],
          ),
          '22023',
        );
      },
    );

    await check(
      'the batch status graph refuses every transition out of a terminal row, also as the owner',
      async () => {
        const jobId = await makeJob();
        const { executionId } = await createExecution(jobId, {
          steps: ['split'],
        });
        await startStep(executionId, 'split', [2, 2, 2]);
        await claimBatch(executionId, 'split', 0, 0);
        await finishBatch(executionId, 'split', 0, 0, 'succeeded', 2, 0);
        await claimBatch(executionId, 'split', 1, 0);
        await finishBatch(executionId, 'split', 1, 0, 'failed', 0, 2);
        await claimBatch(executionId, 'split', 2, 0);
        await finishBatch(executionId, 'split', 2, 0, 'cancelled', 0, 0);
        for (const batch of [0, 1, 2]) {
          const before = await batchText(executionId, 'split', batch);
          await rejectCode(
            admin(
              'UPDATE cc.job_execution_batches SET status=$3 WHERE execution_id=$1 AND step_name=$2 AND batch=$4',
              [executionId, 'split', 'pending', batch],
            ),
            '22023',
          );
          assert.equal(await batchText(executionId, 'split', batch), before);
          await rejectCode(
            admin(
              'UPDATE cc.job_execution_batches SET finished_at=clock_timestamp() WHERE execution_id=$1 AND step_name=$2 AND batch=$3',
              [executionId, 'split', batch],
            ),
            '22023',
          );
          assert.equal(await batchText(executionId, 'split', batch), before);
        }
        const fresh = await makeJob();
        const freshRun = await createExecution(fresh, { steps: ['split'] });
        await startStep(freshRun.executionId, 'split', [2]);
        await rejectCode(
          admin(
            "UPDATE cc.job_execution_batches SET status='succeeded' WHERE execution_id=$1 AND step_name='split' AND batch=0",
            [freshRun.executionId],
          ),
          '22023',
        );
        await claimBatch(freshRun.executionId, 'split', 0, 1);
        await rejectCode(
          admin(
            "UPDATE cc.job_execution_batches SET status='pending' WHERE execution_id=$1 AND step_name='split' AND batch=0",
            [freshRun.executionId],
          ),
          '22023',
        );
        await rejectCode(
          admin(
            'UPDATE cc.job_execution_batches SET attempt=0 WHERE execution_id=$1 AND step_name=$2 AND batch=0',
            [freshRun.executionId, 'split'],
          ),
          '22023',
        );
      },
    );

    // -------------------------------------------------------------------------------------------
    // The write-once columns of the five tables, as the owner role.
    // -------------------------------------------------------------------------------------------
    await check(
      'the write-once columns of the five tables refuse a change, also as the owner',
      async () => {
        const jobId = await makeJob();
        const otherJob = await makeJob();
        const { executionId } = await createExecution(jobId, {
          steps: ['split'],
        });
        await startStep(executionId, 'split', [2]);
        await claimBatch(executionId, 'split', 0, 1);
        const untouched = await makeJob();
        const untouchedRun = await createExecution(untouched);
        await admin(
          `UPDATE cc.job_executions SET cancel_requested_at=clock_timestamp(),
            cancel_requested_by=$2 WHERE execution_id=$1`,
          [untouchedRun.executionId, requester],
        );
        for (const [statement, values] of [
          [
            'UPDATE cc.job_executions SET execution_id=$2 WHERE execution_id=$1',
            [executionId, randomUUID()],
          ],
          [
            'UPDATE cc.job_executions SET job_id=$2 WHERE execution_id=$1',
            [executionId, otherJob],
          ],
          [
            'UPDATE cc.job_executions SET number=$2 WHERE execution_id=$1',
            [executionId, 99],
          ],
          [
            'UPDATE cc.job_executions SET trigger=$2 WHERE execution_id=$1',
            [executionId, 'schedule'],
          ],
          [
            'UPDATE cc.job_executions SET kestra_execution_id=$2 WHERE execution_id=$1',
            [executionId, randomUUID()],
          ],
          [
            'UPDATE cc.job_executions SET folder_path=$2 WHERE execution_id=$1',
            [executionId, 'x'],
          ],
          [
            'UPDATE cc.job_executions SET started_at=clock_timestamp() WHERE execution_id=$1',
            [executionId],
          ],
          [
            'UPDATE cc.job_executions SET cancel_requested_at=NULL,cancel_requested_by=NULL WHERE execution_id=$1',
            [untouchedRun.executionId],
          ],
          [
            'UPDATE cc.job_executions SET cancel_requested_by=$2 WHERE execution_id=$1',
            [untouchedRun.executionId, otherJob],
          ],
        ])
          await rejectCode(admin(statement, values), '22023');
        for (const [statement, values] of [
          [
            'UPDATE cc.job_execution_steps SET execution_id=$2 WHERE execution_id=$1',
            [executionId, randomUUID()],
          ],
          [
            'UPDATE cc.job_execution_steps SET step_name=$2 WHERE execution_id=$1',
            [executionId, 'other'],
          ],
          [
            'UPDATE cc.job_execution_steps SET position=9 WHERE execution_id=$1',
            [executionId],
          ],
          [
            'UPDATE cc.job_execution_steps SET batch_count=9 WHERE execution_id=$1',
            [executionId],
          ],
          [
            'UPDATE cc.job_execution_steps SET started_at=clock_timestamp() WHERE execution_id=$1',
            [executionId],
          ],
          [
            'UPDATE cc.job_execution_batches SET execution_id=$2 WHERE execution_id=$1',
            [executionId, randomUUID()],
          ],
          [
            'UPDATE cc.job_execution_batches SET step_name=$2 WHERE execution_id=$1',
            [executionId, 'other'],
          ],
          [
            'UPDATE cc.job_execution_batches SET batch=9 WHERE execution_id=$1',
            [executionId],
          ],
          [
            'UPDATE cc.job_execution_batches SET item_count=9 WHERE execution_id=$1',
            [executionId],
          ],
          [
            'UPDATE cc.job_execution_batches SET started_at=clock_timestamp() WHERE execution_id=$1',
            [executionId],
          ],
        ])
          await rejectCode(admin(statement, values), '22023');
      },
    );

    // -------------------------------------------------------------------------------------------
    // The create function: G2, G3, G4, G5, and the step insert.
    // -------------------------------------------------------------------------------------------
    await check('create refuses a job without a type', async () => {
      const plain = await makeJob({ typed: false });
      await rejectCode(createExecution(plain), '22023');
      assert.equal(
        (
          await adminRow(
            'SELECT count(*)::int AS count FROM cc.job_executions WHERE job_id=$1',
            [plain],
          )
        ).count,
        0,
      );
    });

    await check(
      'create answers a repeated Kestra execution with the same row and one execution',
      async () => {
        const jobId = await makeJob();
        const kestra = `kestra-${randomUUID()}`;
        const first = await createExecution(jobId, {
          kestra,
          steps: ['split', 'updateApiData'],
        });
        assert.equal(first.number, 1);
        assert.equal(first.folderPath, `${jobId}/${first.executionId}`);
        assert.equal(first.publication.statusChanged, true);
        const before = await stateOf(jobId);
        const second = await createExecution(jobId, {
          kestra,
          steps: ['split', 'updateApiData'],
        });
        assert.equal(second.executionId, first.executionId);
        assert.equal(second.number, first.number);
        assert.equal(second.folderPath, first.folderPath);
        assert.equal(second.publication, null);
        await assertNoWrite(jobId, null, before);
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::int AS count FROM cc.job_executions WHERE job_id=$1',
              [jobId],
            )
          ).count,
          1,
        );
        // A second job cannot take the Kestra execution of the first.
        const otherJob = await makeJob();
        await rejectCode(createExecution(otherJob, { kestra }), '22023');
      },
    );

    await check(
      'create refuses a second execution of a one-off job and a schedule trigger',
      async () => {
        const jobId = await makeJob();
        const first = await createExecution(jobId, { trigger: 'start' });
        assert.equal(first.number, 1);
        const before = await stateOf(jobId);
        await rejectCode(createExecution(jobId, { trigger: 'start' }), '22023');
        await rejectCode(
          createExecution(jobId, { trigger: 'schedule' }),
          '22023',
        );
        await assertNoWrite(jobId, null, before);
      },
    );

    await check(
      'create takes the schedule trigger only while the schedule is enabled and not past its end date',
      async () => {
        const jobId = await makeJob();
        await scheduleInsert(jobId);
        await admin(
          'UPDATE cc.job_schedules SET start_date=(clock_timestamp() AT TIME ZONE $2)::date, end_date=(clock_timestamp() AT TIME ZONE $2)::date WHERE job_id=$1',
          [jobId, timezone],
        );
        const first = await createExecution(jobId, { trigger: 'schedule' });
        const second = await createExecution(jobId, { trigger: 'schedule' });
        assert.equal(first.number, 1);
        assert.equal(second.number, 2);
        await rejectCode(createExecution(jobId, { trigger: 'start' }), '22023');
        await admin(
          'UPDATE cc.job_schedules SET enabled=false WHERE job_id=$1',
          [jobId],
        );
        await rejectCode(
          createExecution(jobId, { trigger: 'schedule' }),
          '22023',
        );
        await admin(
          `UPDATE cc.job_schedules SET enabled=true,
            start_date=(clock_timestamp() AT TIME ZONE $2)::date - 2,
            end_date=(clock_timestamp() AT TIME ZONE $2)::date - 1 WHERE job_id=$1`,
          [jobId, timezone],
        );
        await rejectCode(
          createExecution(jobId, { trigger: 'schedule' }),
          '22023',
        );
      },
    );

    await check(
      'create inserts one pending step per entry with its order, and the folder path',
      async () => {
        const jobId = await makeJob();
        const created = await createExecution(jobId, {
          steps: ['split', 'updateApiData', 'finalize'],
        });
        const execution = await adminRow(
          'SELECT status,current_step,started_at,finished_at,folder_path,success_count,failure_count FROM cc.job_executions WHERE execution_id=$1',
          [created.executionId],
        );
        assert.deepEqual(execution, {
          status: 'queued',
          current_step: null,
          started_at: null,
          finished_at: null,
          folder_path: `${jobId}/${created.executionId}`,
          success_count: 0,
          failure_count: 0,
        });
        const steps = await admin(
          'SELECT step_name,position,status,batch_count,batches_done FROM cc.job_execution_steps WHERE execution_id=$1 ORDER BY position',
          [created.executionId],
        );
        assert.deepEqual(steps, [
          {
            step_name: 'split',
            position: 0,
            status: 'pending',
            batch_count: null,
            batches_done: null,
          },
          {
            step_name: 'updateApiData',
            position: 1,
            status: 'pending',
            batch_count: null,
            batches_done: null,
          },
          {
            step_name: 'finalize',
            position: 2,
            status: 'pending',
            batch_count: null,
            batches_done: null,
          },
        ]);
        await rejectCode(
          createExecution(jobId, {
            kestra: `kestra-${randomUUID()}`,
            steps: ['split', 'split'],
          }),
          '22023',
        );
        await rejectCode(
          createExecution(jobId, {
            kestra: `kestra-${randomUUID()}`,
            steps: [],
          }),
          '22023',
        );
      },
    );

    // -------------------------------------------------------------------------------------------
    // The step, batch, awaiting, and finalize functions.
    // -------------------------------------------------------------------------------------------
    await check(
      'start moves a pending step and the queued execution to running and answers a repeat',
      async () => {
        const jobId = await makeJob();
        const { executionId } = await createExecution(jobId, {
          steps: ['split', 'updateApiData', 'send'],
        });
        const before = await stateOf(jobId);
        const started = await startStep(executionId, 'split');
        assert.equal(started.outcome, 'running');
        assert.equal(started.statusChanged, true);
        await assertChange(jobId, before, true);
        const execution = await adminRow(
          'SELECT status,current_step,started_at FROM cc.job_executions WHERE execution_id=$1',
          [executionId],
        );
        assert.equal(execution.status, 'running');
        assert.equal(execution.current_step, 'split');
        assert.notEqual(execution.started_at, null);
        const state = await stateOf(jobId);
        const repeat = await startStep(executionId, 'split');
        assert.equal(repeat.outcome, 'running');
        assert.equal(repeat.publication, null);
        await assertNoWrite(jobId, null, state);
        // A step with batches inserts one pending batch per item count.
        const beforeBatches = await stateOf(jobId);
        const second = await startStep(executionId, 'updateApiData', [2, 1]);
        assert.equal(second.statusChanged, false);
        await assertChange(jobId, beforeBatches, false);
        const step = await adminRow(
          'SELECT status,batch_count,batches_done,started_at FROM cc.job_execution_steps WHERE execution_id=$1 AND step_name=$2',
          [executionId, 'updateApiData'],
        );
        assert.equal(step.status, 'running');
        assert.equal(step.batch_count, 2);
        assert.equal(step.batches_done, 0);
        assert.notEqual(step.started_at, null);
        const batches = await admin(
          'SELECT batch,item_count,status,attempt FROM cc.job_execution_batches WHERE execution_id=$1 AND step_name=$2 ORDER BY batch',
          [executionId, 'updateApiData'],
        );
        assert.deepEqual(batches, [
          { batch: 0, item_count: 2, status: 'pending', attempt: null },
          { batch: 1, item_count: 1, status: 'pending', attempt: null },
        ]);
        const repeated = await startStep(executionId, 'updateApiData', [2, 1]);
        assert.equal(repeated.outcome, 'running');
        assert.equal(repeated.publication, null);
        await rejectCode(
          startStep(executionId, 'updateApiData', [3, 1]),
          '22023',
        );
        // An empty batch list is a shape of its own. Its repeat succeeds, and a NULL start over
        // it refuses. The stored batch_count keeps the empty list apart from an unbatched start.
        const emptyBefore = await stateOf(jobId);
        const emptyStart = await startStep(executionId, 'send', []);
        assert.equal(emptyStart.outcome, 'running');
        assert.equal(emptyStart.statusChanged, false);
        await assertChange(jobId, emptyBefore, false);
        const emptyStep = await adminRow(
          'SELECT status,batch_count,batches_done FROM cc.job_execution_steps WHERE execution_id=$1 AND step_name=$2',
          [executionId, 'send'],
        );
        assert.equal(emptyStep.status, 'running');
        assert.equal(emptyStep.batch_count, 0);
        assert.equal(emptyStep.batches_done, 0);
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::int AS count FROM cc.job_execution_batches WHERE execution_id=$1 AND step_name=$2',
              [executionId, 'send'],
            )
          ).count,
          0,
        );
        const emptyState = await stateOf(jobId);
        const emptyStepRow = await stepText(executionId, 'send');
        const emptyExecutionRow = await executionText(executionId);
        const emptyRepeat = await startStep(executionId, 'send', []);
        assert.equal(emptyRepeat.outcome, 'running');
        assert.equal(emptyRepeat.publication, null);
        await assertNoWrite(
          jobId,
          () => stepText(executionId, 'send'),
          emptyState,
          emptyStepRow,
        );
        await assertNoWrite(
          jobId,
          () => executionText(executionId),
          emptyState,
          emptyExecutionRow,
        );
        await rejectCode(startStep(executionId, 'send', null), '22023');
        await rejectCode(startStep(executionId, 'send', [2]), '22023');
        assert.equal(await stepText(executionId, 'send'), emptyStepRow);
        await rejectCode(startStep(executionId, 'finalize'), '22023');
      },
    );

    await check(
      'claim fences the attempt, answers done with its counts, and carries cancelRequested',
      async () => {
        const jobId = await makeJob();
        const { executionId } = await createExecution(jobId, {
          steps: ['split'],
        });
        await startStep(executionId, 'split', [2, 3]);
        const before = await stateOf(jobId);
        const claimed = await claimBatch(executionId, 'split', 0, 1);
        assert.equal(claimed.outcome, 'running');
        assert.equal(claimed.cancelRequested, false);
        await assertChange(jobId, before, false);
        const row = await batchText(executionId, 'split', 0);
        let parsed = JSON.parse(row);
        assert.equal(parsed.status, 'running');
        assert.equal(parsed.attempt, 1);
        assert.notEqual(parsed.started_at, null);
        const running = await batchText(executionId, 'split', 0);
        assert.equal(
          (await claimBatch(executionId, 'split', 0, 1)).outcome,
          'running',
        );
        assert.equal(await batchText(executionId, 'split', 0), running);
        assert.equal(
          (await claimBatch(executionId, 'split', 0, 0)).outcome,
          'stale',
        );
        assert.equal(await batchText(executionId, 'split', 0), running);
        assert.equal(
          (await claimBatch(executionId, 'split', 0, 2)).outcome,
          'running',
        );
        parsed = JSON.parse(await batchText(executionId, 'split', 0));
        assert.equal(parsed.attempt, 2);
        // A cancel request marks every later answer.
        await admin(
          `UPDATE cc.job_executions SET cancel_requested_at=clock_timestamp(),
            cancel_requested_by=$2 WHERE execution_id=$1`,
          [executionId, requester],
        );
        const cancelled = await claimBatch(executionId, 'split', 1, 0);
        assert.equal(cancelled.outcome, 'running');
        assert.equal(cancelled.cancelRequested, true);
        const terminal = await finishBatch(
          executionId,
          'split',
          1,
          0,
          'succeeded',
          3,
          0,
        );
        assert.equal(terminal.outcome, 'succeeded');
        assert.equal(terminal.cancelRequested, true);
        const done = await claimBatch(executionId, 'split', 1, 0);
        assert.equal(done.outcome, 'done');
        assert.equal(done.successCount, 3);
        assert.equal(done.failureCount, 0);
        assert.equal(done.cancelRequested, true);
      },
    );

    await check(
      'finish fences the attempt, answers stale or done, and raises batches_done once',
      async () => {
        const jobId = await makeJob();
        const { executionId } = await createExecution(jobId, {
          steps: ['split'],
        });
        await startStep(executionId, 'split', [2, 1]);
        await claimBatch(executionId, 'split', 0, 1);
        await claimBatch(executionId, 'split', 0, 2);
        const running = await batchText(executionId, 'split', 0);
        const before = await stateOf(jobId);
        assert.equal(
          (await finishBatch(executionId, 'split', 0, 1, 'succeeded', 2, 0))
            .outcome,
          'stale',
        );
        assert.equal(await batchText(executionId, 'split', 0), running);
        assert.equal(
          (await finishBatch(executionId, 'split', 0, 3, 'succeeded', 2, 0))
            .outcome,
          'stale',
        );
        assert.equal(await batchText(executionId, 'split', 0), running);
        await assertNoWrite(jobId, null, before);
        const finished = await finishBatch(
          executionId,
          'split',
          0,
          2,
          'succeeded',
          2,
          0,
        );
        assert.equal(finished.outcome, 'succeeded');
        assert.equal(finished.successCount, 2);
        assert.equal(finished.failureCount, 0);
        await assertChange(jobId, before, false);
        const doneRow = await batchText(executionId, 'split', 0);
        const step = await adminRow(
          'SELECT batches_done FROM cc.job_execution_steps WHERE execution_id=$1 AND step_name=$2',
          [executionId, 'split'],
        );
        assert.equal(step.batches_done, 1);
        const state = await stateOf(jobId);
        const repeat = await finishBatch(
          executionId,
          'split',
          0,
          2,
          'succeeded',
          2,
          0,
        );
        assert.equal(repeat.outcome, 'done');
        assert.equal(repeat.successCount, 2);
        assert.equal(repeat.failureCount, 0);
        assert.equal(await batchText(executionId, 'split', 0), doneRow);
        assert.equal(
          (
            await adminRow(
              'SELECT batches_done FROM cc.job_execution_steps WHERE execution_id=$1 AND step_name=$2',
              [executionId, 'split'],
            )
          ).batches_done,
          1,
        );
        await assertNoWrite(jobId, null, state);
        // A failed batch keeps its counts and the step count rises.
        await claimBatch(executionId, 'split', 1, 0);
        await finishBatch(executionId, 'split', 1, 0, 'failed', 0, 1);
        assert.equal(
          (
            await adminRow(
              'SELECT batches_done FROM cc.job_execution_steps WHERE execution_id=$1 AND step_name=$2',
              [executionId, 'split'],
            )
          ).batches_done,
          2,
        );
      },
    );

    await check(
      'record poll round writes counts on a running batch of the same attempt, answers done or stale, and publishes only a count change',
      async () => {
        const jobId = await makeJob();
        const { executionId } = await createExecution(jobId, {
          steps: ['pollCommands'],
        });
        await startStep(executionId, 'pollCommands', [20, 2]);
        await claimBatch(executionId, 'pollCommands', 0, 7);
        const running = await batchText(executionId, 'pollCommands', 0);
        const before = await stateOf(jobId);
        // Another attempt and a pending batch answer stale and write nothing.
        assert.deepEqual(
          await recordPollRound(executionId, 'pollCommands', 0, 6, 2, 0),
          { outcome: 'stale' },
        );
        assert.deepEqual(
          await recordPollRound(executionId, 'pollCommands', 1, 7, 0, 0),
          { outcome: 'stale' },
        );
        // Counts above item_count or below zero raise 22023.
        await rejectCode(
          recordPollRound(executionId, 'pollCommands', 0, 7, 19, 2),
          '22023',
        );
        await rejectCode(
          recordPollRound(executionId, 'pollCommands', 0, 7, -1, 0),
          '22023',
        );
        assert.equal(await batchText(executionId, 'pollCommands', 0), running);
        await assertNoWrite(jobId, null, before);
        // The running batch of the same attempt takes both counts and keeps its status.
        const recorded = await recordPollRound(
          executionId,
          'pollCommands',
          0,
          7,
          2,
          0,
        );
        assert.equal(recorded.outcome, 'running');
        assert.equal(recorded.successCount, 2);
        assert.equal(recorded.failureCount, 0);
        assert.notEqual(recorded.publication, null);
        await assertChange(jobId, before, false);
        const row = JSON.parse(await batchText(executionId, 'pollCommands', 0));
        assert.equal(row.status, 'running');
        assert.equal(row.attempt, 7);
        assert.equal(row.success_count, 2);
        assert.equal(row.failure_count, 0);
        assert.equal(row.finished_at, null);
        // The same counts again write nothing and publish nothing.
        const counted = await batchText(executionId, 'pollCommands', 0);
        const state = await stateOf(jobId);
        const repeated = await recordPollRound(
          executionId,
          'pollCommands',
          0,
          7,
          2,
          0,
        );
        assert.equal(repeated.outcome, 'running');
        assert.equal(repeated.publication, null);
        assert.equal(await batchText(executionId, 'pollCommands', 0), counted);
        await assertNoWrite(jobId, null, state);
        // A later round changes the counts and publishes a job change.
        const changed = await recordPollRound(
          executionId,
          'pollCommands',
          0,
          7,
          2,
          1,
        );
        assert.equal(changed.outcome, 'running');
        assert.equal(changed.failureCount, 1);
        await assertChange(jobId, state, false);
        // A terminal batch answers done with its counts and writes nothing.
        await finishBatch(
          executionId,
          'pollCommands',
          0,
          7,
          'succeeded',
          20,
          0,
        );
        const terminalState = await stateOf(jobId);
        const terminalRow = await batchText(executionId, 'pollCommands', 0);
        const done = await recordPollRound(
          executionId,
          'pollCommands',
          0,
          7,
          3,
          1,
        );
        assert.equal(done.outcome, 'done');
        assert.equal(done.successCount, 20);
        assert.equal(done.failureCount, 0);
        assert.equal(
          await batchText(executionId, 'pollCommands', 0),
          terminalRow,
        );
        await assertNoWrite(jobId, null, terminalState);
      },
    );

    await check(
      'finish step holds its transitions and refuses a succeeded step with an open batch',
      async () => {
        const jobId = await makeJob();
        const { executionId } = await createExecution(jobId, {
          steps: ['split', 'updateApiData', 'finalize', 'extra'],
        });
        await startStep(executionId, 'split', [2]);
        await claimBatch(executionId, 'split', 0, 0);
        // The table CHECK holds batches_done = batch_count for a succeeded step.
        await rejectCode(
          finishStep(executionId, 'split', 'succeeded'),
          '23514',
        );
        const state = await stateOf(jobId);
        await finishBatch(executionId, 'split', 0, 0, 'cancelled', 0, 0);
        const before = await stateOf(jobId);
        const succeeded = await finishStep(executionId, 'split', 'succeeded');
        assert.equal(succeeded.outcome, 'succeeded');
        await assertChange(jobId, before, false);
        assert.notEqual(state.revision, before.revision);
        await startStep(executionId, 'updateApiData');
        assert.equal(
          (await finishStep(executionId, 'updateApiData', 'failed')).outcome,
          'failed',
        );
        assert.equal(
          (await finishStep(executionId, 'finalize', 'skipped')).outcome,
          'skipped',
        );
        assert.equal(
          (await finishStep(executionId, 'extra', 'cancelled')).outcome,
          'cancelled',
        );
        // A terminal step refuses another transition.
        await rejectCode(finishStep(executionId, 'split', 'failed'), '22023');
        // A pending step cannot succeed.
        const next = await makeJob();
        const nextRun = await createExecution(next, { steps: ['split'] });
        await rejectCode(
          finishStep(nextRun.executionId, 'split', 'succeeded'),
          '22023',
        );
      },
    );

    await check(
      'awaiting moves the running execution to awaiting-devices and back once',
      async () => {
        const jobId = await makeJob();
        const { executionId } = await createExecution(jobId, {
          steps: ['split'],
        });
        await startStep(executionId, 'split');
        const before = await stateOf(jobId);
        const awaiting = await setAwaiting(executionId, true);
        assert.equal(awaiting.outcome, 'awaiting-devices');
        await assertChange(jobId, before, true);
        const row = await adminRow(
          'SELECT status,started_at FROM cc.job_executions WHERE execution_id=$1',
          [executionId],
        );
        assert.equal(row.status, 'awaiting-devices');
        assert.notEqual(row.started_at, null);
        const state = await stateOf(jobId);
        const repeated = await setAwaiting(executionId, true);
        assert.equal(repeated.outcome, 'awaiting-devices');
        assert.equal(repeated.publication, null);
        await assertNoWrite(jobId, null, state);
        const back = await setAwaiting(executionId, false);
        assert.equal(back.outcome, 'running');
        assert.equal(
          (
            await adminRow(
              'SELECT status FROM cc.job_executions WHERE execution_id=$1',
              [executionId],
            )
          ).status,
          'running',
        );
        const settled = await stateOf(jobId);
        const repeatBack = await setAwaiting(executionId, false);
        assert.equal(repeatBack.outcome, 'running');
        assert.equal(repeatBack.publication, null);
        await assertNoWrite(jobId, null, settled);
        // An awaiting execution takes a terminal status.
        await setAwaiting(executionId, true);
        const review = await finalizeExecution(
          executionId,
          'needs-review',
          1,
          1,
        );
        assert.equal(review.outcome, 'done');
        await rejectCode(setAwaiting(executionId, false), '22023');
      },
    );

    await check(
      'finalize refuses a success status with an open step and closes the children on a failure',
      async () => {
        const open = await makeJob();
        const openRun = await createExecution(open, { steps: ['split'] });
        await startStep(openRun.executionId, 'split', [2, 1]);
        await claimBatch(openRun.executionId, 'split', 0, 0);
        await rejectCode(
          finalizeExecution(openRun.executionId, 'completed', 2, 0),
          '22023',
        );
        await rejectCode(
          finalizeExecution(openRun.executionId, 'completed-with-errors', 3, 2),
          '22023',
        );
        const failed = await finalizeExecution(
          openRun.executionId,
          'failed',
          0,
          3,
          'network-failure',
        );
        assert.equal(failed.outcome, 'done');
        const batches = await admin(
          'SELECT batch,status,finished_at FROM cc.job_execution_batches WHERE execution_id=$1 ORDER BY batch',
          [openRun.executionId],
        );
        assert.equal(batches[0].status, 'failed');
        assert.equal(batches[1].status, 'cancelled');
        assert.ok(batches.every((row) => row.finished_at !== null));
        const steps = await admin(
          'SELECT step_name,status FROM cc.job_execution_steps WHERE execution_id=$1',
          [openRun.executionId],
        );
        assert.deepEqual(steps, [{ step_name: 'split', status: 'failed' }]);
        const execution = await adminRow(
          'SELECT status,success_count,failure_count,failure,finished_at,current_step FROM cc.job_executions WHERE execution_id=$1',
          [openRun.executionId],
        );
        assert.equal(execution.status, 'failed');
        assert.equal(execution.success_count, 0);
        assert.equal(execution.failure_count, 3);
        assert.equal(execution.failure, 'network-failure');
        assert.notEqual(execution.finished_at, null);
        assert.equal(execution.current_step, null);
      },
    );

    await check(
      'finalize holds the completed and completed-with-errors counts and the failure code',
      async () => {
        const jobId = await makeJob();
        const first = await createExecution(jobId, { steps: ['split'] });
        await startStep(first.executionId, 'split');
        await finishStep(first.executionId, 'split', 'succeeded');
        const completed = await finalizeExecution(
          first.executionId,
          'completed',
          2,
          0,
        );
        assert.equal(completed.outcome, 'done');
        const storedCompleted = await adminRow(
          'SELECT status,success_count,failure_count,failure,finished_at FROM cc.job_executions WHERE execution_id=$1',
          [first.executionId],
        );
        assert.equal(storedCompleted.status, 'completed');
        assert.equal(storedCompleted.success_count, 2);
        assert.equal(storedCompleted.failure_count, 0);
        assert.equal(storedCompleted.failure, null);
        assert.notEqual(storedCompleted.finished_at, null);
        const secondJob = await makeJob();
        const second = await createExecution(secondJob, {
          kestra: `kestra-${randomUUID()}`,
          steps: ['split'],
        });
        await startStep(second.executionId, 'split');
        await finishStep(second.executionId, 'split', 'succeeded');
        const withErrors = await finalizeExecution(
          second.executionId,
          'completed-with-errors',
          3,
          2,
        );
        assert.equal(withErrors.outcome, 'done');
        const stored = await adminRow(
          'SELECT status,success_count,failure_count FROM cc.job_executions WHERE execution_id=$1',
          [second.executionId],
        );
        assert.deepEqual(stored, {
          status: 'completed-with-errors',
          success_count: 3,
          failure_count: 2,
        });
        // The counts of the two statuses hold.
        const thirdJob = await makeJob();
        const third = await createExecution(thirdJob, {
          kestra: `kestra-${randomUUID()}`,
          steps: ['split'],
        });
        await startStep(third.executionId, 'split');
        await finishStep(third.executionId, 'split', 'succeeded');
        await rejectCode(
          finalizeExecution(third.executionId, 'completed', 2, 1),
          '22023',
        );
        await rejectCode(
          finalizeExecution(
            third.executionId,
            'completed',
            2,
            0,
            'network-failure',
          ),
          '22023',
        );
        await rejectCode(
          finalizeExecution(third.executionId, 'completed-with-errors', 2, 0),
          '22023',
        );
        const allRejectedJob = await makeJob();
        const allRejected = await createExecution(allRejectedJob, {
          kestra: `kestra-${randomUUID()}`,
          steps: ['split'],
        });
        await startStep(allRejected.executionId, 'split');
        await finishStep(allRejected.executionId, 'split', 'failed');
        const rejectedAnswer = await finalizeExecution(
          allRejected.executionId,
          'completed-with-errors',
          0,
          2,
        );
        assert.equal(rejectedAnswer.outcome, 'done');
        const storedRejected = await adminRow(
          'SELECT status,success_count,failure_count FROM cc.job_executions WHERE execution_id=$1',
          [allRejected.executionId],
        );
        assert.deepEqual(storedRejected, {
          status: 'completed-with-errors',
          success_count: 0,
          failure_count: 2,
        });
        const fourthJob = await makeJob();
        const fourth = await createExecution(fourthJob, {
          kestra: `kestra-${randomUUID()}`,
          steps: ['split'],
        });
        await startStep(fourth.executionId, 'split');
        await finishStep(fourth.executionId, 'split', 'succeeded');
        await rejectCode(
          finalizeExecution(fourth.executionId, 'failed', 0, 1, 'not-a-code'),
          '22023',
        );
      },
    );

    await check(
      'finalize cancels the open children with a cancel request and refuses one without',
      async () => {
        const jobId = await makeJob();
        const plain = await createExecution(jobId, { steps: ['split'] });
        await rejectCode(
          finalizeExecution(plain.executionId, 'cancelled', 0, 0),
          '22023',
        );
        const cancelledJob = await makeJob();
        const cancelled = await createExecution(cancelledJob, {
          kestra: `kestra-${randomUUID()}`,
          steps: ['split', 'finalize'],
        });
        await startStep(cancelled.executionId, 'split', [2, 1]);
        await claimBatch(cancelled.executionId, 'split', 0, 0);
        await admin(
          `UPDATE cc.job_executions SET cancel_requested_at=clock_timestamp(),
            cancel_requested_by=$2 WHERE execution_id=$1`,
          [cancelled.executionId, requester],
        );
        const result = await finalizeExecution(
          cancelled.executionId,
          'cancelled',
          0,
          0,
        );
        assert.equal(result.outcome, 'done');
        const batches = await admin(
          'SELECT batch,status FROM cc.job_execution_batches WHERE execution_id=$1 ORDER BY batch',
          [cancelled.executionId],
        );
        assert.deepEqual(
          batches.map(({ status }) => status),
          ['cancelled', 'cancelled'],
        );
        const steps = await admin(
          'SELECT step_name,status FROM cc.job_execution_steps WHERE execution_id=$1 ORDER BY position',
          [cancelled.executionId],
        );
        assert.deepEqual(
          steps.map(({ status }) => status),
          ['cancelled', 'cancelled'],
        );
        const execution = await adminRow(
          'SELECT status,cancel_requested_by FROM cc.job_executions WHERE execution_id=$1',
          [cancelled.executionId],
        );
        assert.equal(execution.status, 'cancelled');
        assert.equal(execution.cancel_requested_by, requester);
      },
    );

    await check(
      'finalize answers a repeated summary with done and refuses another set of values',
      async () => {
        const jobId = await makeJob();
        const { executionId } = await createExecution(jobId, {
          steps: ['split'],
        });
        await startStep(executionId, 'split');
        await finishStep(executionId, 'split', 'succeeded');
        await finalizeExecution(executionId, 'failed', 1, 2, 'network-failure');
        const before = await stateOf(jobId);
        const repeat = await finalizeExecution(
          executionId,
          'failed',
          1,
          2,
          'network-failure',
        );
        assert.equal(repeat.outcome, 'done');
        assert.equal(repeat.publication, null);
        await assertNoWrite(jobId, null, before);
        await rejectCode(
          finalizeExecution(executionId, 'failed', 1, 2, 'interrupted'),
          '22023',
        );
        await rejectCode(
          finalizeExecution(executionId, 'needs-review', 1, 2),
          '22023',
        );
        await rejectCode(
          finalizeExecution(executionId, 'failed', 2, 2, 'network-failure'),
          '22023',
        );
        await assertNoWrite(jobId, null, before);
      },
    );

    // -------------------------------------------------------------------------------------------
    // G12: every state change raises the revision and adds one publication.
    // -------------------------------------------------------------------------------------------
    await check(
      'each state change raises the revision by one and adds one publication with status_changed',
      async () => {
        const jobId = await makeJob();
        const kestra = `kestra-${randomUUID()}`;
        let state = await stateOf(jobId);
        const created = await createExecution(jobId, {
          kestra,
          steps: ['split'],
        });
        assert.equal(created.publication.statusChanged, true);
        await assertChange(jobId, state, true);
        state = await stateOf(jobId);
        assert.equal(
          (await startStep(created.executionId, 'split', [2])).statusChanged,
          true,
        );
        await assertChange(jobId, state, true);
        state = await stateOf(jobId);
        await claimBatch(created.executionId, 'split', 0, 1);
        await assertChange(jobId, state, false);
        state = await stateOf(jobId);
        await finishBatch(
          created.executionId,
          'split',
          0,
          1,
          'succeeded',
          2,
          0,
        );
        await assertChange(jobId, state, false);
        state = await stateOf(jobId);
        await finishStep(created.executionId, 'split', 'succeeded');
        await assertChange(jobId, state, false);
        state = await stateOf(jobId);
        await setAwaiting(created.executionId, true);
        await assertChange(jobId, state, true);
        state = await stateOf(jobId);
        await setAwaiting(created.executionId, false);
        await assertChange(jobId, state, true);
        state = await stateOf(jobId);
        await finalizeExecution(created.executionId, 'completed', 2, 0);
        await assertChange(jobId, state, true);
        // The no-write answers add nothing.
        state = await stateOf(jobId);
        const repeated = await createExecution(jobId, {
          kestra,
          steps: ['split'],
        });
        assert.equal(repeated.executionId, created.executionId);
        assert.equal(repeated.publication, null);
        await assertNoWrite(jobId, null, state);
      },
    );

    // -------------------------------------------------------------------------------------------
    // G1: the customer fence of every function.
    // -------------------------------------------------------------------------------------------
    await check(
      'each function refuses another customer with 22023 and writes nothing',
      async () => {
        const jobId = await makeJob();
        const { executionId } = await createExecution(jobId, {
          steps: ['split', 'updateApiData'],
        });
        await startStep(executionId, 'split', [2]);
        await claimBatch(executionId, 'split', 0, 1);
        const before = await stateOf(jobId);
        const rows = {
          execution: await executionText(executionId),
          step: await stepText(executionId, 'split'),
          batch: await batchText(executionId, 'split', 0),
        };
        await rejectCode(
          createExecution(jobId, { customer: otherCustomer, steps: ['split'] }),
          '22023',
        );
        await rejectCode(
          startStep(executionId, 'updateApiData', null, otherCustomer),
          '22023',
        );
        await rejectCode(
          claimBatch(executionId, 'split', 0, 2, otherCustomer),
          '22023',
        );
        await rejectCode(
          finishBatch(
            executionId,
            'split',
            0,
            1,
            'failed',
            0,
            2,
            otherCustomer,
          ),
          '22023',
        );
        await rejectCode(
          finishStep(executionId, 'updateApiData', 'failed', otherCustomer),
          '22023',
        );
        await rejectCode(
          recordPollRound(executionId, 'split', 0, 1, 0, 0, otherCustomer),
          '22023',
        );
        await rejectCode(
          setAwaiting(executionId, true, otherCustomer),
          '22023',
        );
        await rejectCode(
          finalizeExecution(
            executionId,
            'failed',
            0,
            2,
            'network-failure',
            otherCustomer,
          ),
          '22023',
        );
        await assertNoWrite(jobId, null, before);
        assert.deepEqual(
          {
            execution: await executionText(executionId),
            step: await stepText(executionId, 'split'),
            batch: await batchText(executionId, 'split', 0),
          },
          rows,
        );
      },
    );

    // -------------------------------------------------------------------------------------------
    // OU access S2-B1: skipped counts, run paths, and the replaced function signatures.
    // -------------------------------------------------------------------------------------------
    await check(
      'S2B1 the skipped count columns hold their default and refuse a negative count',
      async () => {
        for (const table of ['job_execution_batches', 'job_executions']) {
          const column = await adminRow(
            `SELECT data_type,is_nullable,column_default FROM information_schema.columns
              WHERE table_schema='cc' AND table_name=$1 AND column_name='skipped_count'`,
            [table],
          );
          assert.deepEqual(column, {
            data_type: 'integer',
            is_nullable: 'NO',
            column_default: '0',
          });
        }
        const jobId = await makeJob();
        const { executionId } = await createExecution(jobId, {
          steps: ['split'],
        });
        assert.equal(
          (
            await adminRow(
              'SELECT skipped_count FROM cc.job_executions WHERE execution_id=$1',
              [executionId],
            )
          ).skipped_count,
          0,
        );
        await startStep(executionId, 'split', [1]);
        await claimBatch(executionId, 'split', 0, 1);
        assert.equal(
          (
            await adminRow(
              'SELECT skipped_count FROM cc.job_execution_batches WHERE execution_id=$1 AND step_name=$2 AND batch=0',
              [executionId, 'split'],
            )
          ).skipped_count,
          0,
        );
        await rejectCode(
          admin(
            'UPDATE cc.job_executions SET skipped_count=-1 WHERE execution_id=$1',
            [executionId],
          ),
          '23514',
        );
        await rejectCode(
          admin(
            'UPDATE cc.job_execution_batches SET skipped_count=-1 WHERE execution_id=$1 AND step_name=$2 AND batch=0',
            [executionId, 'split'],
          ),
          '23514',
        );
      },
    );

    await check(
      'S2B1 finish stores the skip count and grows the job paths with each path once',
      async () => {
        const jobId = await makeJob({
          paths: ['/Schools/Smith', '/Schools/Jones'],
        });
        const { executionId } = await createExecution(jobId, {
          steps: ['split'],
        });
        await startStep(executionId, 'split', [4]);
        await claimBatch(executionId, 'split', 0, 1);
        const answer = await finishBatchFull(
          executionId,
          'split',
          0,
          1,
          'succeeded',
          1,
          2,
          1,
          ['/Schools/Smith/Students', '/Schools/Jones', '/Schools/Jones'],
        );
        assert.equal(answer.outcome, 'succeeded');
        assert.equal(answer.successCount, 1);
        assert.equal(answer.failureCount, 2);
        const batch = await adminRow(
          'SELECT status,skipped_count,success_count,failure_count FROM cc.job_execution_batches WHERE execution_id=$1 AND step_name=$2 AND batch=0',
          [executionId, 'split'],
        );
        assert.deepEqual(batch, {
          status: 'succeeded',
          skipped_count: 1,
          success_count: 1,
          failure_count: 2,
        });
        assert.deepEqual(
          (
            await adminRow(
              'SELECT target_org_unit_paths FROM cc.jobs WHERE job_id=$1',
              [jobId],
            )
          ).target_org_unit_paths,
          ['/Schools/Smith', '/Schools/Jones', '/Schools/Smith/Students'],
        );
      },
    );

    await check(
      'S2B1 a NULL job path list stays NULL and a NULL run path list changes no path',
      async () => {
        const nullJob = await makeJob({ paths: null });
        const nullExec = await createExecution(nullJob, { steps: ['split'] });
        await startStep(nullExec.executionId, 'split', [2]);
        await claimBatch(nullExec.executionId, 'split', 0, 1);
        await finishBatchFull(
          nullExec.executionId,
          'split',
          0,
          1,
          'succeeded',
          2,
          0,
          0,
          ['/Schools/Smith/Students'],
        );
        assert.equal(
          (
            await adminRow(
              'SELECT target_org_unit_paths FROM cc.jobs WHERE job_id=$1',
              [nullJob],
            )
          ).target_org_unit_paths,
          null,
        );
        const listJob = await makeJob({ paths: ['/Schools/Smith'] });
        const listExec = await createExecution(listJob, { steps: ['split'] });
        await startStep(listExec.executionId, 'split', [2]);
        await claimBatch(listExec.executionId, 'split', 0, 1);
        await finishBatchFull(
          listExec.executionId,
          'split',
          0,
          1,
          'succeeded',
          2,
          0,
          0,
          null,
        );
        assert.deepEqual(
          (
            await adminRow(
              'SELECT target_org_unit_paths FROM cc.jobs WHERE job_id=$1',
              [listJob],
            )
          ).target_org_unit_paths,
          ['/Schools/Smith'],
        );
      },
    );

    await check(
      'S2B1 a repeated finish of a terminal batch answers done and changes no count and no path',
      async () => {
        const jobId = await makeJob({ paths: ['/Schools/Smith'] });
        const { executionId } = await createExecution(jobId, {
          steps: ['split'],
        });
        await startStep(executionId, 'split', [3]);
        await claimBatch(executionId, 'split', 0, 1);
        await finishBatchFull(executionId, 'split', 0, 1, 'failed', 1, 1, 1, [
          '/Schools/Jones/Students',
        ]);
        const batchBefore = await batchText(executionId, 'split', 0);
        const jobBefore = await stateOf(jobId);
        const pathsBefore = (
          await adminRow(
            'SELECT target_org_unit_paths FROM cc.jobs WHERE job_id=$1',
            [jobId],
          )
        ).target_org_unit_paths;
        const repeated = await finishBatchFull(
          executionId,
          'split',
          0,
          1,
          'succeeded',
          2,
          0,
          0,
          ['/District Office'],
        );
        assert.equal(repeated.outcome, 'done');
        assert.equal(repeated.successCount, 1);
        assert.equal(repeated.failureCount, 1);
        assert.equal(await batchText(executionId, 'split', 0), batchBefore);
        assert.deepEqual(await stateOf(jobId), jobBefore);
        assert.deepEqual(
          (
            await adminRow(
              'SELECT target_org_unit_paths FROM cc.jobs WHERE job_id=$1',
              [jobId],
            )
          ).target_org_unit_paths,
          pathsBefore,
        );
      },
    );

    await check(
      'S2B1 a finish call with the old eight arguments stores zero skipped and keeps the paths',
      async () => {
        const jobId = await makeJob({ paths: ['/Schools/Smith'] });
        const { executionId } = await createExecution(jobId, {
          steps: ['split'],
        });
        await startStep(executionId, 'split', [1]);
        await claimBatch(executionId, 'split', 0, 1);
        const answer = await finishBatch(
          executionId,
          'split',
          0,
          1,
          'succeeded',
          1,
          0,
        );
        assert.equal(answer.outcome, 'succeeded');
        assert.equal(
          (
            await adminRow(
              'SELECT skipped_count FROM cc.job_execution_batches WHERE execution_id=$1 AND step_name=$2 AND batch=0',
              [executionId, 'split'],
            )
          ).skipped_count,
          0,
        );
        assert.deepEqual(
          (
            await adminRow(
              'SELECT target_org_unit_paths FROM cc.jobs WHERE job_id=$1',
              [jobId],
            )
          ).target_org_unit_paths,
          ['/Schools/Smith'],
        );
      },
    );

    await check(
      'S2B1 finish refuses a NULL, negative, or above-failure skip count with 22023',
      async () => {
        for (const skipped of [null, -1, 2]) {
          const jobId = await makeJob({ paths: ['/Schools/Smith'] });
          const { executionId } = await createExecution(jobId, {
            steps: ['split'],
          });
          await startStep(executionId, 'split', [3]);
          await claimBatch(executionId, 'split', 0, 1);
          await rejectCode(
            finishBatchFull(
              executionId,
              'split',
              0,
              1,
              'failed',
              0,
              1,
              skipped,
              ['/Schools/Other'],
            ),
            '22023',
          );
          assert.deepEqual(
            await adminRow(
              'SELECT status,skipped_count FROM cc.job_execution_batches WHERE execution_id=$1 AND step_name=$2 AND batch=0',
              [executionId, 'split'],
            ),
            { status: 'running', skipped_count: 0 },
          );
          assert.deepEqual(
            (
              await adminRow(
                'SELECT target_org_unit_paths FROM cc.jobs WHERE job_id=$1',
                [jobId],
              )
            ).target_org_unit_paths,
            ['/Schools/Smith'],
          );
        }
      },
    );

    await check(
      'S2B1 a three-step execution stores the same skip once on the execution',
      async () => {
        const jobId = await makeJob({ paths: ['/Schools/Smith'] });
        const { executionId } = await createExecution(jobId, {
          steps: ['split', 'updateApiData', 'verifyApiData'],
        });
        for (const step of ['split', 'updateApiData', 'verifyApiData']) {
          await startStep(executionId, step, [3]);
          await claimBatch(executionId, step, 0, 1);
          const answer = await finishBatchFull(
            executionId,
            step,
            0,
            1,
            'succeeded',
            1,
            2,
            1,
            ['/Schools/Smith/Students'],
          );
          assert.equal(answer.outcome, 'succeeded');
          await finishStep(executionId, step, 'succeeded');
        }
        const answer = await finalizeExecutionFull(
          executionId,
          'completed-with-errors',
          3,
          6,
          null,
          1,
        );
        assert.equal(answer.outcome, 'done');
        assert.equal(answer.status, 'completed-with-errors');
        assert.deepEqual(
          await adminRow(
            'SELECT skipped_count,success_count,failure_count FROM cc.job_executions WHERE execution_id=$1',
            [executionId],
          ),
          { skipped_count: 1, success_count: 3, failure_count: 6 },
        );
        const batches = await admin(
          'SELECT skipped_count FROM cc.job_execution_batches WHERE execution_id=$1 ORDER BY step_name',
          [executionId],
        );
        assert.deepEqual(
          batches.map((row) => row.skipped_count),
          [1, 1, 1],
        );
      },
    );

    await check(
      'S2B1 finalize compares the skip count on a repeat and answers done only for an equal one',
      async () => {
        const jobId = await makeJob();
        const { executionId } = await createExecution(jobId, {
          steps: ['split'],
        });
        await startStep(executionId, 'split', [3]);
        await claimBatch(executionId, 'split', 0, 1);
        await finishBatchFull(
          executionId,
          'split',
          0,
          1,
          'succeeded',
          1,
          2,
          2,
          ['/Schools/Smith'],
        );
        await finishStep(executionId, 'split', 'succeeded');
        const first = await finalizeExecutionFull(
          executionId,
          'completed-with-errors',
          1,
          2,
          null,
          2,
        );
        assert.equal(first.outcome, 'done');
        assert.equal(
          (
            await adminRow(
              'SELECT skipped_count FROM cc.job_executions WHERE execution_id=$1',
              [executionId],
            )
          ).skipped_count,
          2,
        );
        const before = await stateOf(jobId);
        const rowBefore = await executionText(executionId);
        const equal = await finalizeExecutionFull(
          executionId,
          'completed-with-errors',
          1,
          2,
          null,
          2,
        );
        assert.deepEqual(equal, { outcome: 'done', publication: null });
        assert.deepEqual(await stateOf(jobId), before);
        assert.equal(await executionText(executionId), rowBefore);
        await rejectCode(
          finalizeExecutionFull(
            executionId,
            'completed-with-errors',
            1,
            2,
            null,
            1,
          ),
          '22023',
        );
        await rejectCode(
          finalizeExecutionFull(
            executionId,
            'completed-with-errors',
            1,
            2,
            null,
            0,
          ),
          '22023',
        );
        assert.deepEqual(await stateOf(jobId), before);
        assert.equal(await executionText(executionId), rowBefore);
      },
    );

    await check(
      'S2B1 finalize refuses a NULL, negative, or above-failure skip count with 22023',
      async () => {
        for (const skipped of [null, -1, 2]) {
          const jobId = await makeJob();
          const { executionId } = await createExecution(jobId, {
            steps: ['split'],
          });
          await startStep(executionId, 'split', [3]);
          await claimBatch(executionId, 'split', 0, 1);
          await finishBatchFull(
            executionId,
            'split',
            0,
            1,
            'succeeded',
            1,
            2,
            1,
            ['/Schools/Smith'],
          );
          await finishStep(executionId, 'split', 'succeeded');
          await rejectCode(
            finalizeExecutionFull(
              executionId,
              'completed-with-errors',
              1,
              1,
              null,
              skipped,
            ),
            '22023',
          );
          assert.deepEqual(
            await adminRow(
              'SELECT status,skipped_count FROM cc.job_executions WHERE execution_id=$1',
              [executionId],
            ),
            { status: 'running', skipped_count: 0 },
          );
        }
      },
    );

    await check(
      'S2B1 exactly one signature of each replaced function exists with the new argument list',
      async () => {
        for (const [name, oldArgs, newArgs] of [
          [
            'finish_job_execution_batch',
            'text,uuid,text,integer,integer,text,integer,integer,integer,text[]',
            'text,uuid,text,integer,integer,text,integer,integer,integer,text[],integer,integer,integer',
          ],
          [
            'finalize_job_execution',
            'text,uuid,text,integer,integer,text,integer',
            'text,uuid,text,integer,integer,text,integer,integer,integer,integer',
          ],
          [
            'record_job_execution_poll_round',
            'text,uuid,text,integer,integer,integer,integer',
            'text,uuid,text,integer,integer,integer,integer,integer,integer,integer,integer',
          ],
        ]) {
          assert.equal(
            (
              await adminRow('SELECT to_regprocedure($1) AS oid', [
                `cc.${name}(${oldArgs})`,
              ])
            ).oid,
            null,
            `the old ${name} signature is dropped`,
          );
          assert.notEqual(
            (
              await adminRow('SELECT to_regprocedure($1) AS oid', [
                `cc.${name}(${newArgs})`,
              ])
            ).oid,
            null,
            `the new ${name} signature exists`,
          );
          const rows = await admin(
            `SELECT oidvectortypes(p.proargtypes) AS args FROM pg_proc p
              JOIN pg_namespace n ON n.oid=p.pronamespace
              WHERE n.nspname='cc' AND p.proname=$1`,
            [name],
          );
          assert.equal(rows.length, 1, `one ${name} signature exists`);
          assert.equal(
            rows[0].args.replace(/\s+/g, ''),
            newArgs.replace(/\s+/g, ''),
          );
        }
      },
    );

    // -------------------------------------------------------------------------------------------
    // Migration 090: the cancelled, unknown, and expired counts beside the skipped count.
    // -------------------------------------------------------------------------------------------
    /** One running batch of 20 items in the step `split`, at attempt 1. */
    const runningBatch = async () => {
      const jobId = await makeJob();
      const { executionId } = await createExecution(jobId, {
        steps: ['split'],
      });
      await startStep(executionId, 'split', [20]);
      await claimBatch(executionId, 'split', 0, 1);
      return { jobId, executionId };
    };
    const storedCounts = (table, executionId) =>
      adminRow(
        `SELECT status,success_count,failure_count,skipped_count,cancelled_count,unknown_count,
          expired_count FROM cc.${table} WHERE execution_id=$1`,
        [executionId],
      );
    // Each count has its own value, so no count can stand in for another one.
    const fourCounts = { skipped: 1, cancelled: 2, unknown: 3, expired: 4 };
    const fourColumns = {
      skipped_count: 1,
      cancelled_count: 2,
      unknown_count: 3,
      expired_count: 4,
    };
    const noColumns = {
      skipped_count: 0,
      cancelled_count: 0,
      unknown_count: 0,
      expired_count: 0,
    };

    await check(
      '090 the three count columns hold their default and refuse a negative count, and the four counts stay at or below the failure count',
      async () => {
        const { executionId } = await runningBatch();
        for (const table of ['job_execution_batches', 'job_executions']) {
          for (const column of [
            'cancelled_count',
            'unknown_count',
            'expired_count',
          ]) {
            assert.deepEqual(
              await adminRow(
                `SELECT data_type,is_nullable,column_default FROM information_schema.columns
                  WHERE table_schema='cc' AND table_name=$1 AND column_name=$2`,
                [table, column],
              ),
              { data_type: 'integer', is_nullable: 'NO', column_default: '0' },
            );
            await rejectCode(
              admin(
                `UPDATE cc.${table} SET ${column}=-1 WHERE execution_id=$1`,
                [executionId],
              ),
              '23514',
            );
          }
          // The failure count is 0 here, so one item in any of the four counts breaks the check.
          for (const column of Object.keys(noColumns))
            await assert.rejects(
              admin(
                `UPDATE cc.${table} SET ${column}=1 WHERE execution_id=$1`,
                [executionId],
              ),
              (error) => {
                assert.equal(error.code, '23514');
                assert.equal(error.constraint, `${table}_result_counts`);
                return true;
              },
            );
        }
      },
    );

    await check(
      '090 finish stores each count of a batch and finalize stores each count of the run, and a call without them stores 0',
      async () => {
        for (const [counts, columns] of [
          [fourCounts, fourColumns],
          [null, noColumns],
        ]) {
          const { jobId, executionId } = await runningBatch();
          const finished = counts
            ? await finishCounted(
                executionId,
                'split',
                1,
                'succeeded',
                5,
                15,
                counts,
              )
            : await finishBatch(executionId, 'split', 0, 1, 'succeeded', 5, 15);
          assert.equal(finished.outcome, 'succeeded');
          assert.deepEqual(
            await storedCounts('job_execution_batches', executionId),
            {
              status: 'succeeded',
              success_count: 5,
              failure_count: 15,
              ...columns,
            },
          );
          // A replay of the finish answers done and keeps the stored counts.
          const batchBefore = await batchText(executionId, 'split', 0);
          const before = await stateOf(jobId);
          const replay = await finishCounted(
            executionId,
            'split',
            1,
            'succeeded',
            5,
            15,
            { cancelled: 9 },
          );
          assert.equal(replay.outcome, 'done');
          await assertNoWrite(
            jobId,
            () => batchText(executionId, 'split', 0),
            before,
            batchBefore,
          );
          await finishStep(executionId, 'split', 'succeeded');
          const final = counts
            ? await finalizeCounted(
                executionId,
                'completed-with-errors',
                5,
                15,
                null,
                counts,
              )
            : await finalizeExecution(
                executionId,
                'completed-with-errors',
                5,
                15,
              );
          assert.equal(final.outcome, 'done');
          assert.deepEqual(await storedCounts('job_executions', executionId), {
            status: 'completed-with-errors',
            success_count: 5,
            failure_count: 15,
            ...columns,
          });
        }
      },
    );

    await check(
      '090 finish, the poll round, and finalize refuse a NULL count, a negative count, and a sum above the failure count with 22023',
      async () => {
        const { jobId, executionId } = await runningBatch();
        const batchBefore = await batchText(executionId, 'split', 0);
        const executionBefore = await executionText(executionId);
        const before = await stateOf(jobId);
        for (const counts of [
          ...Object.keys(fourCounts).flatMap((name) =>
            [null, -1, 16].map((value) => ({ [name]: value })),
          ),
          { skipped: 4, cancelled: 4, unknown: 4, expired: 4 },
          // The sum of these two is above the integer range.
          { cancelled: 2147483647, expired: 2147483647 },
        ]) {
          await rejectCode(
            finishCounted(executionId, 'split', 1, 'failed', 5, 15, counts),
            '22023',
          );
          await rejectCode(
            recordCounted(executionId, 'split', 1, 5, 15, counts),
            '22023',
          );
          await rejectCode(
            finalizeCounted(
              executionId,
              'failed',
              5,
              15,
              'network-failure',
              counts,
            ),
            '22023',
          );
        }
        assert.equal(await batchText(executionId, 'split', 0), batchBefore);
        await assertNoWrite(
          jobId,
          () => executionText(executionId),
          before,
          executionBefore,
        );
      },
    );

    await check(
      '090 finalize answers done for an equal repeat and refuses a repeat with one other count as already final',
      async () => {
        const { jobId, executionId } = await runningBatch();
        await finishCounted(
          executionId,
          'split',
          1,
          'succeeded',
          5,
          15,
          fourCounts,
        );
        await finishStep(executionId, 'split', 'succeeded');
        const repeat = (counts) =>
          finalizeCounted(
            executionId,
            'completed-with-errors',
            5,
            15,
            null,
            counts,
          );
        assert.equal((await repeat(fourCounts)).outcome, 'done');
        const before = await stateOf(jobId);
        const executionBefore = await executionText(executionId);
        assert.deepEqual(await repeat(fourCounts), {
          outcome: 'done',
          publication: null,
        });
        for (const name of Object.keys(fourCounts))
          await assert.rejects(
            repeat({ ...fourCounts, [name]: fourCounts[name] + 1 }),
            (error) => {
              assert.equal(error.code, '22023');
              assert.match(error.message, /already final/);
              return true;
            },
          );
        await assertNoWrite(
          jobId,
          () => executionText(executionId),
          before,
          executionBefore,
        );
      },
    );

    await check(
      '090 a poll round stores the four counts, and a change of one of them alone writes and publishes',
      async () => {
        const { jobId, executionId } = await runningBatch();
        const counts = {};
        await recordCounted(executionId, 'split', 1, 2, 10, counts);
        for (const [name, value] of Object.entries(fourCounts)) {
          counts[name] = value;
          const before = await stateOf(jobId);
          const answer = await recordCounted(
            executionId,
            'split',
            1,
            2,
            10,
            counts,
          );
          assert.equal(answer.outcome, 'running', name);
          assert.notEqual(answer.publication, null, name);
          await assertChange(jobId, before, false);
        }
        assert.deepEqual(
          await storedCounts('job_execution_batches', executionId),
          {
            status: 'running',
            success_count: 2,
            failure_count: 10,
            ...fourColumns,
          },
        );
        // The same six counts again write nothing and publish nothing.
        const batchBefore = await batchText(executionId, 'split', 0);
        const before = await stateOf(jobId);
        const repeated = await recordCounted(
          executionId,
          'split',
          1,
          2,
          10,
          counts,
        );
        assert.equal(repeated.publication, null);
        await assertNoWrite(
          jobId,
          () => batchText(executionId, 'split', 0),
          before,
          batchBefore,
        );
      },
    );

    // -------------------------------------------------------------------------------------------
    // G13: the grants.
    // -------------------------------------------------------------------------------------------
    await check(
      'G13: the runtime role reads the three state tables, writes none, and PUBLIC holds none',
      async () => {
        // Slice 10a ruling 1: the runtime role reads the three state tables directly, and every
        // write stays a function call.
        const readable = [
          'job_executions',
          'job_execution_steps',
          'job_execution_batches',
          'job_schedules',
        ];
        for (const table of readable)
          await runtime.query(`SELECT count(*) FROM cc.${table}`);
        const tables = {
          job_executions: 'status',
          job_execution_steps: 'status',
          job_execution_batches: 'status',
          job_schedules: 'enabled',
        };
        for (const [table, column] of Object.entries(tables)) {
          for (const statement of [
            `UPDATE cc.${table} SET ${column}=${column}`,
            `DELETE FROM cc.${table}`,
          ])
            await rejectCode(runtime.query(statement), '42501');
          await rejectCode(
            runtime.query(
              `INSERT INTO cc.${table}(${column}) VALUES(${column === 'enabled' ? 'true' : "'queued'"})`,
            ),
            '42501',
          );
        }
        // Slice 11c1 ruling 1: the read path grants SELECT on cc.job_schedules and
        // cc.job_schedule_skips; the schedule tables still hold no write.
        // A table that the runtime role reads still grants nothing to PUBLIC.
        for (const table of [...readable, 'job_schedules']) {
          const row = await adminRow(
            `SELECT COALESCE(bool_or(a.grantee=0),false) AS public_grant
              FROM pg_class c LEFT JOIN aclexplode(c.relacl) a ON true
              WHERE c.oid=$1::regclass`,
            [`cc.${table}`],
          );
          assert.equal(
            row.public_grant,
            false,
            `PUBLIC holds a privilege on cc.${table}`,
          );
        }
        const granted = [
          'cc.create_job_execution(text,uuid,text,text,text[])',
          'cc.start_job_execution_step(text,uuid,text,integer[])',
          'cc.claim_job_execution_batch(text,uuid,text,integer,integer)',
          'cc.begin_job_execution_send(text,uuid,text,integer,integer)',
          'cc.finish_job_execution_batch(text,uuid,text,integer,integer,text,integer,integer,integer,text[],integer,integer,integer)',
          'cc.record_job_execution_poll_round(text,uuid,text,integer,integer,integer,integer,integer,integer,integer,integer)',
          'cc.finish_job_execution_step(text,uuid,text,text)',
          'cc.set_job_execution_awaiting(text,uuid,boolean)',
          'cc.finalize_job_execution(text,uuid,text,integer,integer,text,integer,integer,integer,integer)',
          'cc.enforce_job_schedule_update()',
        ];
        const privateFunctions = [
          'cc.enforce_job_model_update()',
          'cc.enforce_job_execution_update()',
          'cc.enforce_job_execution_step_update()',
          'cc.enforce_job_execution_batch_update()',
          'cc.job_weekdays_valid(smallint[])',
          'cc.job_timezone_valid(text)',
        ];
        for (const signature of granted)
          assert.equal(
            (
              await adminRow(
                'SELECT has_function_privilege($1,$2,$3) AS granted',
                ['cc-app', signature, 'EXECUTE'],
              )
            ).granted,
            true,
            `${signature} is executable by the runtime role`,
          );
        for (const signature of privateFunctions)
          assert.equal(
            (
              await adminRow(
                'SELECT has_function_privilege($1,$2,$3) AS granted',
                ['cc-app', signature, 'EXECUTE'],
              )
            ).granted,
            false,
            `${signature} stays private`,
          );
        for (const signature of [...granted, ...privateFunctions]) {
          const row = await adminRow(
            `SELECT COALESCE(bool_or(a.grantee=0),false) AS public_grant
              FROM pg_proc p LEFT JOIN aclexplode(p.proacl) a ON true
              WHERE p.oid=to_regprocedure($1)`,
            [signature],
          );
          assert.equal(row.public_grant, false, `${signature} grants PUBLIC`);
        }
      },
    );

    // -------------------------------------------------------------------------------------------
    // The execution read function of slice 4 (design 6.2 step 7): the states, the customer fence,
    // and the grants. G14 of the slice 4 card.
    // -------------------------------------------------------------------------------------------
    await check(
      'the execution read answers the design states, fences the customer, and grants one role',
      async () => {
        const readJob = await makeJob();
        const readExecution = await createExecution(readJob, {
          steps: ['updateApiData', 'updateEntityCache'],
        });
        await startStep(readExecution.executionId, 'updateApiData', [2, 1]);
        await claimBatch(readExecution.executionId, 'updateApiData', 0, 1);
        await finishBatch(
          readExecution.executionId,
          'updateApiData',
          0,
          1,
          'succeeded',
          2,
          0,
        );
        const answer = await call(
          'SELECT cc.read_job_execution($1,$2) AS result',
          [customerId, readExecution.executionId],
        );
        assert.deepEqual(
          Object.keys(answer).sort(),
          [
            'cancelRequested',
            'executionId',
            'jobId',
            'startedAt',
            'status',
            'steps',
          ],
          'the answer holds the design keys only',
        );
        assert.equal(answer.executionId, readExecution.executionId);
        assert.equal(answer.jobId, readJob);
        assert.equal(answer.status, 'running');
        assert.equal(answer.cancelRequested, false);
        assert.match(
          answer.startedAt,
          /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
          'the start time is an ISO 8601 UTC text',
        );
        assert.deepEqual(
          answer.steps.map((entry) => ({
            name: entry.name,
            position: entry.position,
            status: entry.status,
            batchCount: entry.batchCount,
            batchesDone: entry.batchesDone,
          })),
          [
            {
              name: 'updateApiData',
              position: 0,
              status: 'running',
              batchCount: 2,
              batchesDone: 1,
            },
            {
              name: 'updateEntityCache',
              position: 1,
              status: 'pending',
              batchCount: null,
              batchesDone: null,
            },
          ],
        );
        for (const entry of answer.steps)
          assert.deepEqual(Object.keys(entry).sort(), [
            'batchCount',
            'batchesDone',
            'name',
            'position',
            'status',
          ]);
        await rejectCode(
          call('SELECT cc.read_job_execution($1,$2) AS result', [
            otherCustomer,
            readExecution.executionId,
          ]),
          '22023',
        );
        await rejectCode(
          call('SELECT cc.read_job_execution($1,$2) AS result', [
            customerId,
            randomUUID(),
          ]),
          '22023',
        );
        assert.equal(
          (
            await adminRow(
              'SELECT has_function_privilege($1,$2,$3) AS granted',
              ['cc-app', 'cc.read_job_execution(text,uuid)', 'EXECUTE'],
            )
          ).granted,
          true,
          'the runtime role reads an execution',
        );
        const publicGrant = await adminRow(
          `SELECT COALESCE(bool_or(a.grantee=0),false) AS public_grant
            FROM pg_proc p LEFT JOIN aclexplode(p.proacl) a ON true
            WHERE p.oid=to_regprocedure($1)`,
          ['cc.read_job_execution(text,uuid)'],
        );
        assert.equal(publicGrant.public_grant, false, 'the read grants PUBLIC');
      },
    );

    // -------------------------------------------------------------------------------------------
    // G14: no entity column.
    // -------------------------------------------------------------------------------------------
    await check(
      'no table or new job column holds an entity ID, an entity value, JSON, or an array',
      async () => {
        const columns = await admin(
          `SELECT table_name,column_name,data_type FROM information_schema.columns
            WHERE table_schema='cc' AND (
              table_name IN ('job_executions','job_execution_steps','job_execution_batches',
                'job_schedules') OR
              (table_name='jobs' AND column_name IN ('type','workflow','config_path')))
            ORDER BY table_name,column_name`,
        );
        assert.ok(columns.length > 0, 'the tables hold columns');
        const arrays = columns.filter(({ data_type }) => data_type === 'ARRAY');
        assert.deepEqual(
          arrays.map(({ column_name }) => column_name),
          ['weekdays'],
        );
        assert.deepEqual(
          columns
            .filter(({ data_type }) => ['json', 'jsonb'].includes(data_type))
            .map(({ column_name }) => column_name),
          [],
        );
        const named = columns
          .filter(({ column_name }) =>
            /(device|user|org_unit|entity|target|item_id)/.test(column_name),
          )
          .map(({ table_name, column_name }) => `${table_name}.${column_name}`);
        assert.deepEqual(named, []);
        // The four tables and the three new job columns exist.
        assert.deepEqual(
          [...new Set(columns.map(({ table_name }) => table_name))].sort(),
          [
            'job_execution_batches',
            'job_execution_steps',
            'job_executions',
            'job_schedules',
            'jobs',
          ],
        );
        assert.deepEqual(
          columns
            .filter(({ table_name }) => table_name === 'jobs')
            .map(({ column_name }) => column_name)
            .sort(),
          ['config_path', 'type', 'workflow'],
        );
      },
    );

    // -------------------------------------------------------------------------------------------
    // The legal transitions of every table, through the functions.
    // -------------------------------------------------------------------------------------------
    await check(
      'each legal execution transition moves once through the functions',
      async () => {
        const jobId = await makeJob();
        const queued = await createExecution(jobId, { steps: ['split'] });
        assert.equal(
          (
            await adminRow(
              'SELECT status FROM cc.job_executions WHERE execution_id=$1',
              [queued.executionId],
            )
          ).status,
          'queued',
        );
        await startStep(queued.executionId, 'split');
        assert.equal(
          (
            await adminRow(
              'SELECT status FROM cc.job_executions WHERE execution_id=$1',
              [queued.executionId],
            )
          ).status,
          'running',
        );
        await finishStep(queued.executionId, 'split', 'succeeded');
        await finalizeExecution(queued.executionId, 'completed', 0, 0);
        const failedJob = await makeJob();
        const failed = await createExecution(failedJob, {
          kestra: `kestra-${randomUUID()}`,
        });
        await finalizeExecution(
          failed.executionId,
          'failed',
          0,
          1,
          'network-failure',
        );
        const cancelledJob = await makeJob();
        const cancelled = await createExecution(cancelledJob, {
          kestra: `kestra-${randomUUID()}`,
        });
        await admin(
          `UPDATE cc.job_executions SET cancel_requested_at=clock_timestamp(),
            cancel_requested_by=$2 WHERE execution_id=$1`,
          [cancelled.executionId, requester],
        );
        await finalizeExecution(cancelled.executionId, 'cancelled', 0, 0);
        // An awaiting-devices execution takes each terminal status through finalize. The two
        // success statuses need every step closed first; the others close their open children.
        const awaitingCompletedJob = await makeJob();
        const awaitingCompleted = await createExecution(awaitingCompletedJob, {
          kestra: `kestra-${randomUUID()}`,
        });
        await startStep(awaitingCompleted.executionId, 'split');
        await finishStep(awaitingCompleted.executionId, 'split', 'succeeded');
        await setAwaiting(awaitingCompleted.executionId, true);
        await finalizeExecution(
          awaitingCompleted.executionId,
          'completed',
          2,
          0,
        );
        const awaitingErrorsJob = await makeJob();
        const awaitingErrors = await createExecution(awaitingErrorsJob, {
          kestra: `kestra-${randomUUID()}`,
        });
        await startStep(awaitingErrors.executionId, 'split');
        await finishStep(awaitingErrors.executionId, 'split', 'succeeded');
        await setAwaiting(awaitingErrors.executionId, true);
        await finalizeExecution(
          awaitingErrors.executionId,
          'completed-with-errors',
          2,
          1,
        );
        const awaitingFailedJob = await makeJob();
        const awaitingFailed = await createExecution(awaitingFailedJob, {
          kestra: `kestra-${randomUUID()}`,
        });
        await startStep(awaitingFailed.executionId, 'split');
        await setAwaiting(awaitingFailed.executionId, true);
        await finalizeExecution(
          awaitingFailed.executionId,
          'failed',
          1,
          2,
          'network-failure',
        );
        const awaitingCancelledJob = await makeJob();
        const awaitingCancelled = await createExecution(awaitingCancelledJob, {
          kestra: `kestra-${randomUUID()}`,
        });
        await startStep(awaitingCancelled.executionId, 'split');
        await setAwaiting(awaitingCancelled.executionId, true);
        await admin(
          `UPDATE cc.job_executions SET cancel_requested_at=clock_timestamp(),
            cancel_requested_by=$2 WHERE execution_id=$1`,
          [awaitingCancelled.executionId, requester],
        );
        await finalizeExecution(
          awaitingCancelled.executionId,
          'cancelled',
          0,
          0,
        );
        const statuses = await admin(
          'SELECT job_id,status,finished_at FROM cc.job_executions WHERE job_id=ANY($1::uuid[]) ORDER BY job_id,number',
          [
            [
              jobId,
              failedJob,
              cancelledJob,
              awaitingCompletedJob,
              awaitingErrorsJob,
              awaitingFailedJob,
              awaitingCancelledJob,
            ],
          ],
        );
        const byJob = new Map(
          statuses.map(({ job_id, status, finished_at }) => [
            job_id,
            { status, finished_at },
          ]),
        );
        assert.equal(byJob.get(jobId).status, 'completed');
        assert.equal(byJob.get(failedJob).status, 'failed');
        assert.equal(byJob.get(cancelledJob).status, 'cancelled');
        assert.equal(byJob.get(awaitingCompletedJob).status, 'completed');
        assert.equal(
          byJob.get(awaitingErrorsJob).status,
          'completed-with-errors',
        );
        assert.equal(byJob.get(awaitingFailedJob).status, 'failed');
        assert.equal(byJob.get(awaitingCancelledJob).status, 'cancelled');
        assert.ok(
          [...byJob.values()].every(({ finished_at }) => finished_at !== null),
          'every finalized execution holds a finish time',
        );
      },
    );

    // -------------------------------------------------------------------------------------------
    // Slice 5: the start function (design 6.2 step 0) and the cancel function (design 6.5). Both
    // calls run as the runtime role, so the grants block of migrate() is proven here too.
    // -------------------------------------------------------------------------------------------
    const grant = (principalId, action) =>
      admin(
        'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3::jsonb) ON CONFLICT DO NOTHING',
        [principalId, action, JSON.stringify({ kind: 'platform' })],
      );
    const createJob = (over = {}) =>
      call(
        'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
        [
          over.actor ?? requester,
          over.version ?? 1,
          over.customer ?? customerId,
          over.job ?? randomUUID(),
          over.type ?? 'deviceUpdate',
          over.workflow ?? 'job_execution',
          over.count === undefined ? 1 : over.count,
          over.paths === undefined ? ['/Schools/A'] : over.paths,
          over.correlation ?? randomUUID(),
          over.installer === undefined ? null : over.installer,
          over.action === undefined ? null : over.action,
        ],
      );
    const cancelExecution = (over = {}) =>
      call('SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result', [
        over.actor ?? requester,
        over.version ?? 1,
        over.customer ?? customerId,
        over.display === undefined ? 'UPD-000' : over.display,
        over.correlation ?? randomUUID(),
      ]);
    const rejectDetail = (promise, detail) =>
      assert.rejects(promise, (error) => {
        assert.equal(
          error.detail,
          detail,
          `expected DETAIL ${detail}, got ${error.detail}: ${error.message}`,
        );
        return true;
      });
    const jobCount = async (customer = customerId) =>
      (
        await adminRow(
          'SELECT count(*)::int AS n FROM cc.jobs WHERE customer_id=$1',
          [customer],
        )
      ).n;
    const publications = async (jobId) =>
      (
        await adminRow(
          'SELECT count(*)::int AS n FROM cc.job_publications WHERE job_id=$1',
          [jobId],
        )
      ).n;
    const jobText = (id) =>
      adminRow(
        'SELECT to_jsonb(j)::text AS row FROM cc.jobs j WHERE j.job_id=$1',
        [id],
      ).then((row) => row?.row);

    await check(
      'cc.create_job writes one accepted new-model row from the settings and the type row',
      async () => {
        await grant(requester, 'devices:bulk-actions');
        await grant(requester, 'devices:write');
        // Slice 7a replaced the type admission with the asset coverage of the type's
        // `coverage_action`, so the write types need the device read coverage (migration 044).
        await grant(requester, 'devices:read');
        const settings = (
          await adminRow('SELECT cc.job_settings($1,$2) AS result', [
            customerId,
            6,
          ])
        ).result;
        const jobId = randomUUID();
        const answer = await createJob({
          job: jobId,
          count: 3,
          action: 'annotated-location',
          installer: 6,
        });
        jobs.push(jobId);
        const row = await adminRow('SELECT * FROM cc.jobs WHERE job_id=$1', [
          jobId,
        ]);
        assert.equal(row.status, 'accepted');
        assert.equal(row.type, 'deviceUpdate');
        assert.equal(row.workflow, 'job_execution');
        assert.equal(row.kind, 'device-update');
        assert.equal(row.entity_type, 'device');
        assert.equal(row.action, 'annotated-location');
        assert.equal(row.config_path, `${jobId}/jobConfig.json`);
        assert.equal(row.scope_kind, 'devices');
        assert.equal(row.target_count, 3);
        assert.deepEqual(row.target_org_unit_paths, ['/Schools/A']);
        assert.equal(row.batch_count, null);
        assert.match(row.display_id, /^UPD-\d{3,}$/);
        assert.equal(row.batch_size, settings.jobBatchSize);
        assert.equal(answer.jobId, jobId);
        assert.equal(answer.displayId, row.display_id);
        assert.equal(answer.batchSize, settings.jobBatchSize);
        assert.equal(answer.batchConcurrency, settings.batchConcurrency);
        assert.equal(answer.createdAt, row.created_at.toISOString());
        assert.equal(await publications(jobId), 1);
        // An empty target list means every entity, and the row names no count.
        const allJob = randomUUID();
        await createJob({ job: allJob, count: null, paths: null });
        jobs.push(allJob);
        const all = await adminRow('SELECT * FROM cc.jobs WHERE job_id=$1', [
          allJob,
        ]);
        assert.equal(all.scope_kind, 'all-devices');
        assert.equal(all.target_count, null);
        assert.equal(all.action, null);
        assert.equal(await publications(allJob), 1);
      },
    );

    await check(
      'G11: cc.create_job refuses a disabled principal, another version, and a missing start coverage',
      async () => {
        await grant(requester, 'devices:bulk-actions');
        await grant(requester, 'devices:write');
        await grant(requester, 'devices:read');
        const before = await jobCount();
        await admin(
          'UPDATE cc.application_principals SET enabled=false WHERE id=$1',
          [requester],
        );
        await rejectCode(createJob(), '22023');
        await admin(
          'UPDATE cc.application_principals SET enabled=true WHERE id=$1',
          [requester],
        );
        await rejectCode(createJob({ version: 2 }), '22023');
        await rejectCode(createJob({ version: 0 }), '22023');
        // The type admission reads the device read coverage, not the write grant pair. A principal
        // with write grants and no read coverage is refused.
        const half = await principal('half');
        await grant(half, 'devices:bulk-actions');
        await rejectCode(createJob({ actor: half }), '22023');
        const other = await principal('half-two');
        await grant(other, 'devices:write');
        await rejectCode(createJob({ actor: other }), '22023');
        // A person without a grant does not open this customer.
        const elsewhere = await principal('elsewhere');
        await rejectCode(createJob({ actor: elsewhere }), '22023');
        assert.equal(await jobCount(), before, 'a refusal writes no job row');
      },
    );

    await check(
      'G12: cc.create_job refuses a type that cc.job_type_kinds holds no row for',
      async () => {
        await grant(requester, 'devices:bulk-actions');
        await grant(requester, 'devices:write');
        await grant(requester, 'devices:read');
        const before = await jobCount();
        // Slices 6a and 6b register `deviceStatus` and `deviceCommand` in `cc.job_type_kinds`
        // (migrations 044 and 045), so the refusal list holds the types that no family owns yet.
        for (const type of ['device-export', 'DeviceUpdate', 'device-import']) {
          await rejectDetail(createJob({ type }), 'job-type-unavailable');
        }
        assert.equal(
          await jobCount(),
          before,
          'a refused type writes no job row',
        );
        const rows = await admin(
          `SELECT count(*)::int AS n FROM cc.jobs
            WHERE type IS NOT NULL AND type NOT IN ('deviceUpdate','deviceStatus','deviceCommand','deviceExport','deviceImportApply','userSchemaChange','userAttributeUpdate','deviceImportValidate','userSchemaSync','deviceChangeReport','userChangeReport','userAccountAction','userPasswordReset','userExport','userImportValidate','userImportApply')`,
        );
        assert.equal(rows[0].n, 0, 'no other type reaches a job row');
        // The rows are those that the API registers: the device write and command types of slice
        // 6, the sync types of slice 7a, the export type of slice 9a, the full sync types of
        // slice 7b, the import validation type of slice 9b, the import apply type of slice 9c,
        // and the user schema sync type of slice 7c2.
        const kinds = await admin(
          'SELECT type,kind,entity_type,display_prefix,start_permissions,cancel_permission,coverage_action FROM cc.job_type_kinds ORDER BY type',
        );
        assert.deepEqual(kinds, [
          {
            // Audit card 12 registers the device change report type (migration 075).
            type: 'deviceChangeReport',
            kind: 'change-report',
            entity_type: 'device',
            display_prefix: 'RPT',
            start_permissions: ['audit:read'],
            cancel_permission: 'jobs:manage',
            coverage_action: null,
          },
          {
            // Slice 6b registers the command type (migration 045).
            type: 'deviceCommand',
            kind: 'device-command',
            entity_type: 'device',
            display_prefix: 'CMD',
            start_permissions: ['devices:bulk-actions'],
            cancel_permission: 'jobs:manage',
            coverage_action: 'devices:read',
          },
          {
            // Slice 9a registers the export type (migration 046).
            type: 'deviceExport',
            kind: 'device-export',
            entity_type: 'device',
            display_prefix: 'EXP',
            start_permissions: ['devices:export'],
            cancel_permission: 'jobs:manage',
            coverage_action: 'devices:export',
          },
          {
            type: 'deviceFullSync',
            kind: 'inventory-refresh',
            entity_type: 'device',
            display_prefix: 'REF',
            start_permissions: ['devices:read'],
            cancel_permission: 'jobs:manage',
            coverage_action: 'devices:read',
          },
          {
            // Slice 9c registers the apply type (migration 058).
            type: 'deviceImportApply',
            kind: 'device-import-apply',
            entity_type: 'device',
            display_prefix: 'CHG',
            start_permissions: [
              'devices:read',
              'devices:write',
              'devices:bulk-actions',
            ],
            cancel_permission: 'jobs:manage',
            coverage_action: null,
          },
          {
            type: 'deviceImportValidate',
            kind: 'device-import',
            entity_type: 'device',
            display_prefix: 'IMP',
            start_permissions: [
              'devices:read',
              'devices:write',
              'devices:bulk-actions',
            ],
            cancel_permission: 'jobs:manage',
            coverage_action: null,
          },
          {
            type: 'deviceStatus',
            kind: 'device-status',
            entity_type: 'device',
            display_prefix: 'STS',
            // The action grant differs by action, so the begin and finish checks of the
            // confirmation hold it and the type row needs the bulk grant only (044).
            start_permissions: ['devices:bulk-actions'],
            cancel_permission: 'jobs:manage',
            // Slice 7a merged first, so this family sets the coverage action of its types (the
            // eng-lead ruling of 2026-12-12 14:50): the device read whose coverage admits a start.
            coverage_action: 'devices:read',
          },
          {
            type: 'deviceSync',
            kind: 'inventory-refresh',
            entity_type: 'device',
            display_prefix: 'REF',
            start_permissions: ['devices:read'],
            cancel_permission: 'jobs:manage',
            coverage_action: 'devices:read',
          },
          {
            type: 'deviceUpdate',
            kind: 'device-update',
            entity_type: 'device',
            display_prefix: 'UPD',
            start_permissions: ['devices:bulk-actions', 'devices:write'],
            cancel_permission: 'jobs:manage',
            coverage_action: 'devices:read',
          },
          {
            type: 'orgUnitSync',
            kind: 'inventory-refresh',
            entity_type: 'device',
            display_prefix: 'REF',
            start_permissions: [
              'platform-users:manage',
              'devices:read',
              'users:write',
            ],
            cancel_permission: 'jobs:manage',
            coverage_action: null,
          },
          {
            // S4-B2 registers the account action type (migration 088).
            type: 'userAccountAction',
            kind: 'user-account-action',
            entity_type: 'user',
            display_prefix: 'UAC',
            start_permissions: ['users:write'],
            cancel_permission: 'jobs:manage',
            coverage_action: null,
          },
          {
            // Slice 8b registers the value write type (migration 051).
            type: 'userAttributeUpdate',
            kind: 'user-attribute-update',
            entity_type: 'user',
            display_prefix: 'UAT',
            start_permissions: ['users:write'],
            cancel_permission: 'jobs:manage',
            coverage_action: null,
          },
          {
            // Audit card 12 registers the user change report type (migration 075).
            type: 'userChangeReport',
            kind: 'change-report',
            entity_type: 'user',
            display_prefix: 'RPT',
            start_permissions: ['audit:read'],
            cancel_permission: 'jobs:manage',
            coverage_action: null,
          },
          {
            // S5-B2 registers the user export type (migration 091).
            type: 'userExport',
            kind: 'user-export',
            entity_type: 'user',
            display_prefix: 'EXP',
            start_permissions: ['users:export'],
            cancel_permission: 'jobs:manage',
            coverage_action: 'users:export',
          },
          {
            type: 'userFullSync',
            kind: 'inventory-refresh',
            entity_type: 'user',
            display_prefix: 'REF',
            start_permissions: ['users:read'],
            cancel_permission: 'jobs:manage',
            coverage_action: 'users:read',
          },
          {
            // S5-B2 registers the user import apply type (migration 091).
            type: 'userImportApply',
            kind: 'user-import-apply',
            entity_type: 'user',
            display_prefix: 'CHG',
            start_permissions: [
              'users:read',
              'users:write',
              'users:bulk-actions',
            ],
            cancel_permission: 'jobs:manage',
            coverage_action: null,
          },
          {
            // S5-B2 registers the user import validation type (migration 091).
            type: 'userImportValidate',
            kind: 'user-import',
            entity_type: 'user',
            display_prefix: 'IMP',
            start_permissions: [
              'users:read',
              'users:write',
              'users:bulk-actions',
            ],
            cancel_permission: 'jobs:manage',
            coverage_action: null,
          },
          {
            // S4-R1 registers the password reset type (migration 089).
            type: 'userPasswordReset',
            kind: 'user-password-reset',
            entity_type: 'user',
            display_prefix: 'UAC',
            start_permissions: ['users:reset-password'],
            cancel_permission: 'jobs:manage',
            coverage_action: null,
          },
          {
            type: 'userSchemaChange',
            kind: 'user-schema-change',
            entity_type: 'user',
            display_prefix: 'CAT',
            start_permissions: ['users:schema-manage'],
            cancel_permission: 'jobs:manage',
            coverage_action: null,
          },
          {
            // Slice 7c2 registers the user schema sync type (migration 055).
            type: 'userSchemaSync',
            kind: 'inventory-refresh',
            entity_type: 'user',
            display_prefix: 'REF',
            start_permissions: ['users:read'],
            cancel_permission: 'jobs:manage',
            coverage_action: 'users:read',
          },
          {
            type: 'userSync',
            kind: 'inventory-refresh',
            entity_type: 'user',
            display_prefix: 'REF',
            start_permissions: ['users:read'],
            cancel_permission: 'jobs:manage',
            coverage_action: 'users:read',
          },
        ]);
      },
    );

    await check(
      'the action of a new-model job never changes after the insert, also for the table owner',
      async () => {
        await grant(requester, 'devices:bulk-actions');
        await grant(requester, 'devices:write');
        const jobId = randomUUID();
        await createJob({ job: jobId, action: 'reboot' });
        jobs.push(jobId);
        await rejectCode(
          admin('UPDATE cc.jobs SET action=$2 WHERE job_id=$1', [
            jobId,
            'wipe-users',
          ]),
          '22023',
        );
        await rejectCode(
          admin('UPDATE cc.jobs SET action=NULL WHERE job_id=$1', [jobId]),
          '22023',
        );
        // The action is written once, by the start call. No later writer fills it in.
        const nullAction = randomUUID();
        await createJob({ job: nullAction });
        jobs.push(nullAction);
        await rejectCode(
          admin('UPDATE cc.jobs SET action=$2 WHERE job_id=$1', [
            nullAction,
            'reboot',
          ]),
          '22023',
        );
        // The three model columns of 040 stay write-once beside the new one.
        await rejectCode(
          admin('UPDATE cc.jobs SET type=$2 WHERE job_id=$1', [
            nullAction,
            'deviceStatus',
          ]),
          '22023',
        );
      },
    );

    await check(
      'G13: cancel authority reads visibility, then the requester, then jobs:manage',
      async () => {
        const jobId = await makeJob();
        const execution = await createExecution(jobId);
        const display = (
          await adminRow('SELECT display_id FROM cc.jobs WHERE job_id=$1', [
            jobId,
          ])
        ).display_id;
        const other = await principal('other');
        // A person who sees nothing learns nothing.
        await rejectDetail(
          cancelExecution({ actor: other, display }),
          'job-not-found',
        );
        // A reader who is not the requester needs the type cancel grant.
        await grant(other, 'jobs:read');
        await rejectDetail(
          cancelExecution({ actor: other, display }),
          'cancel-not-permitted',
        );
        // The manager cancels another person's job.
        const manager = await principal('manager');
        await grant(manager, 'jobs:read');
        await grant(manager, 'jobs:manage');
        const answer = await cancelExecution({ actor: manager, display });
        assert.equal(answer.outcome, 'requested');
        assert.equal(answer.executionId, execution.executionId);
        // A disabled requester is invisible, so the refusal is the missing job.
        await admin(
          'UPDATE cc.application_principals SET enabled=false WHERE id=$1',
          [requester],
        );
        const second = await makeJob();
        const secondDisplay = (
          await adminRow('SELECT display_id FROM cc.jobs WHERE job_id=$1', [
            second,
          ])
        ).display_id;
        await rejectDetail(
          cancelExecution({ display: secondDisplay }),
          'job-not-found',
        );
        await admin(
          'UPDATE cc.application_principals SET enabled=true WHERE id=$1',
          [requester],
        );
        // A header without a type keeps its own rule: this function never sees it.
        const oldJob = await makeJob({ typed: false });
        const oldDisplay = (
          await adminRow('SELECT display_id FROM cc.jobs WHERE job_id=$1', [
            oldJob,
          ])
        ).display_id;
        await rejectDetail(
          cancelExecution({ display: oldDisplay }),
          'job-not-found',
        );
        await rejectDetail(
          cancelExecution({ display: 'UPD-999999' }),
          'job-not-found',
        );
        await rejectCode(cancelExecution({ display: null }), '22023');
      },
    );

    await check(
      'G14: cancel states answer nothing-to-stop, job-finished, and a repeated request',
      async () => {
        // A job without an execution holds nothing to stop.
        const empty = await makeJob();
        const emptyDisplay = (
          await adminRow('SELECT display_id FROM cc.jobs WHERE job_id=$1', [
            empty,
          ])
        ).display_id;
        await rejectDetail(
          cancelExecution({ display: emptyDisplay }),
          'nothing-to-stop',
        );
        // A terminal execution has finished.
        const done = await makeJob();
        const doneExecution = await createExecution(done);
        await startStep(doneExecution.executionId, 'split');
        await finishStep(doneExecution.executionId, 'split', 'succeeded');
        await finalizeExecution(doneExecution.executionId, 'completed', 1, 0);
        const doneDisplay = (
          await adminRow('SELECT display_id FROM cc.jobs WHERE job_id=$1', [
            done,
          ])
        ).display_id;
        await rejectDetail(
          cancelExecution({ display: doneDisplay }),
          'job-finished',
        );
        // A live execution takes the request once, and a repeat writes nothing.
        const live = await makeJob();
        const liveExecution = await createExecution(live);
        const liveDisplay = (
          await adminRow('SELECT display_id FROM cc.jobs WHERE job_id=$1', [
            live,
          ])
        ).display_id;
        const before = await publications(live);
        const first = await cancelExecution({ display: liveDisplay });
        assert.deepEqual(first, {
          outcome: 'requested',
          executionId: liveExecution.executionId,
        });
        const afterFirst = await publications(live);
        assert.equal(afterFirst, before + 1, 'a request adds one publication');
        const stored = await adminRow(
          'SELECT cancel_requested_at,cancel_requested_by FROM cc.job_executions WHERE execution_id=$1',
          [liveExecution.executionId],
        );
        assert.ok(stored.cancel_requested_at, 'the request names a time');
        assert.equal(stored.cancel_requested_by, requester);
        const repeat = await cancelExecution({
          actor: requester,
          display: liveDisplay,
        });
        assert.deepEqual(repeat, {
          outcome: 'repeated',
          executionId: liveExecution.executionId,
        });
        assert.equal(
          await publications(live),
          afterFirst,
          'a repeated request adds no publication',
        );
        const kept = await adminRow(
          'SELECT cancel_requested_at,cancel_requested_by FROM cc.job_executions WHERE execution_id=$1',
          [liveExecution.executionId],
        );
        assert.equal(
          kept.cancel_requested_at.toISOString(),
          stored.cancel_requested_at.toISOString(),
          'a repeated request keeps the first time',
        );
      },
    );

    await check(
      'R1: a failed attempt releases the batch and only that attempt recovers it',
      async () => {
        const jobId = await makeJob();
        const execution = await createExecution(jobId, {
          steps: ['updateApiData'],
        });
        await startStep(execution.executionId, 'updateApiData', [2]);
        const release = (executionId, attempt) =>
          call(
            'SELECT cc.release_job_execution_batch($1,$2,$3,$4,$5) AS result',
            [customerId, executionId, 'updateApiData', 0, attempt],
          );
        const recover = (executionId, attempt) =>
          call(
            'SELECT cc.recover_job_execution_batch($1,$2,$3,$4,$5) AS result',
            [customerId, executionId, 'updateApiData', 0, attempt],
          );
        const batchRow = (executionId) =>
          adminRow(
            `SELECT status,attempt,released_attempt FROM cc.job_execution_batches
              WHERE execution_id=$1 AND step_name='updateApiData' AND batch=0`,
            [executionId],
          );
        // A claim of the attempt holds the batch; no marker exists while the owner runs.
        assert.equal(
          (await claimBatch(execution.executionId, 'updateApiData', 0, 0))
            .outcome,
          'running',
        );
        assert.deepEqual(await batchRow(execution.executionId), {
          status: 'running',
          attempt: 0,
          released_attempt: null,
        });
        // A duplicate of the live attempt stays busy, and a release of another attempt writes nothing.
        assert.equal(
          (await claimBatch(execution.executionId, 'updateApiData', 0, 0))
            .outcome,
          'running',
        );
        assert.deepEqual(await release(execution.executionId, 1), {
          outcome: 'stale',
        });
        assert.equal(
          (await batchRow(execution.executionId)).released_attempt,
          null,
        );
        // The owner that failed after the claim marks its attempt; status and attempt stay.
        assert.deepEqual(await release(execution.executionId, 0), {
          outcome: 'released',
        });
        assert.deepEqual(await batchRow(execution.executionId), {
          status: 'running',
          attempt: 0,
          released_attempt: 0,
        });
        // The same attempt clears the marker; another attempt writes nothing.
        assert.deepEqual(await recover(execution.executionId, 1), {
          outcome: 'stale',
        });
        assert.deepEqual(await recover(execution.executionId, 0), {
          outcome: 'recovered',
        });
        assert.equal(
          (await batchRow(execution.executionId)).released_attempt,
          null,
        );
        assert.equal(
          (
            await finishBatch(
              execution.executionId,
              'updateApiData',
              0,
              0,
              'succeeded',
              2,
              0,
            )
          ).outcome,
          'succeeded',
        );
        // A marker of an older attempt never releases a live newer attempt.
        const takeoverJob = await makeJob();
        const takeover = await createExecution(takeoverJob, {
          steps: ['updateApiData'],
        });
        await startStep(takeover.executionId, 'updateApiData', [1]);
        await claimBatch(takeover.executionId, 'updateApiData', 0, 0);
        assert.deepEqual(await release(takeover.executionId, 0), {
          outcome: 'released',
        });
        // The 040 claim lets a higher attempt take the running batch over. The old marker stays,
        // and it releases nothing of the new owner.
        assert.equal(
          (await claimBatch(takeover.executionId, 'updateApiData', 0, 2))
            .outcome,
          'running',
        );
        assert.equal(
          (await batchRow(takeover.executionId)).released_attempt,
          0,
        );
        assert.deepEqual(await recover(takeover.executionId, 2), {
          outcome: 'busy',
        });
        assert.deepEqual(await recover(takeover.executionId, 0), {
          outcome: 'stale',
        });
        assert.equal(
          (await batchRow(takeover.executionId)).released_attempt,
          0,
        );
        // An ended execution answers ended and writes nothing.
        await finishStep(execution.executionId, 'updateApiData', 'succeeded');
        await finalizeExecution(execution.executionId, 'completed', 2, 0);
        assert.deepEqual(await release(execution.executionId, 0), {
          outcome: 'ended',
        });
        assert.deepEqual(await recover(execution.executionId, 0), {
          outcome: 'ended',
        });
        // Invalid input raises 22023, as every new function does.
        await rejectCode(
          call(
            'SELECT cc.release_job_execution_batch($1,$2,$3,$4,$5) AS result',
            [customerId, null, 'updateApiData', 0, 0],
          ),
          '22023',
        );
        await rejectCode(recover(takeover.executionId, -1), '22023');
      },
    );

    await check(
      'R2: the slice 5 functions grant the runtime role only, and PUBLIC none',
      async () => {
        const entries = [
          [
            'cc.create_job(uuid,integer,text,uuid,text,text,integer,text[],uuid,integer,text)',
            true,
          ],
          [
            'cc.request_job_execution_cancel(uuid,integer,text,text,uuid)',
            true,
          ],
          [
            'cc.release_job_execution_batch(text,uuid,text,integer,integer)',
            true,
          ],
          [
            'cc.recover_job_execution_batch(text,uuid,text,integer,integer)',
            true,
          ],
          [
            'cc.record_job_execution_poll_round(text,uuid,text,integer,integer,integer,integer,integer,integer,integer,integer)',
            true,
          ],
          ['cc.enforce_job_action_update()', false],
        ];
        const outsider = await adminRow(
          "SELECT to_regrole('cc-kestra') IS NOT NULL AS present",
        );
        for (const [signature, granted] of entries) {
          assert.equal(
            (
              await adminRow(
                'SELECT has_function_privilege($1,$2,$3) AS granted',
                ['cc-app', signature, 'EXECUTE'],
              )
            ).granted,
            granted,
            `${signature} runtime grant`,
          );
          const acl = await adminRow(
            `SELECT bool_and(p.proacl IS NOT NULL) AS materialized,
              COALESCE(bool_or(a.grantee=0),false) AS public_grant,
              count(*) FILTER (WHERE a.privilege_type='EXECUTE' AND a.grantee<>p.proowner
                AND a.grantee<>to_regrole('cc-app'))::int AS other_grantees
              FROM pg_proc p LEFT JOIN aclexplode(p.proacl) a ON true
              WHERE p.oid=to_regprocedure($1)`,
            [signature],
          );
          assert.equal(
            acl.materialized,
            true,
            `${signature} keeps the default ACL`,
          );
          assert.equal(acl.public_grant, false, `${signature} grants PUBLIC`);
          assert.equal(
            acl.other_grantees,
            0,
            `${signature} grants EXECUTE to a role that must not hold it`,
          );
          if (outsider.present)
            assert.equal(
              (
                await adminRow(
                  'SELECT has_function_privilege($1,$2,$3) AS granted',
                  ['cc-kestra', signature, 'EXECUTE'],
                )
              ).granted,
              false,
              `${signature} stays closed to an unrelated role`,
            );
        }
        // The runtime reads no row of the type table. The batch table is readable since slice 10a
        // (ruling 1) and still refuses every write.
        for (const [table, column] of [['job_type_kinds', 'type']]) {
          await rejectCode(
            runtime.query(`SELECT count(*) FROM cc.${table}`),
            '42501',
          );
          await rejectCode(
            runtime.query(
              `UPDATE cc.${table} SET ${column}=${column} WHERE false`,
            ),
            '42501',
          );
        }
        await runtime.query('SELECT count(*) FROM cc.job_execution_batches');
        await rejectCode(
          runtime.query(
            'UPDATE cc.job_execution_batches SET released_attempt=released_attempt WHERE false',
          ),
          '42501',
        );
      },
    );

    await check(
      'G16: the expiry pass leaves a new-model job, its execution, and its publications unchanged',
      async () => {
        const jobId = await makeJob();
        const execution = await createExecution(jobId);
        await startStep(execution.executionId, 'split');
        const before = {
          job: await jobText(jobId),
          execution: await executionText(execution.executionId),
          publications: await publications(jobId),
          total: await jobCount(),
        };
        const display = (
          await adminRow('SELECT display_id FROM cc.jobs WHERE job_id=$1', [
            jobId,
          ])
        ).display_id;
        await call('SELECT cc.expire_job_details() AS result');
        assert.equal(
          await jobText(jobId),
          before.job,
          'the expiry pass changed the job row',
        );
        assert.equal(
          await executionText(execution.executionId),
          before.execution,
          'the expiry pass changed the execution row',
        );
        assert.equal(
          await jobCount(),
          before.total,
          'a tick step writes no job row',
        );
        // The row still names the same display ID and a live status: nothing admitted or re-planned.
        assert.equal(
          (
            await adminRow(
              'SELECT display_id,status FROM cc.jobs WHERE job_id=$1',
              [jobId],
            )
          ).display_id,
          display,
        );
      },
    );

    // -------------------------------------------------------------------------------------------
    // Slice 10a: the job reads (design sections 4.3, 5.6, 5.7, 9, 10, and 14 slice 10a). Every
    // read runs as the runtime role through the production Jobs and JobDetailReads. Guards G1 to
    // G8, G12, and G14. Check G13 above holds the grant of Ruling 1.
    // -------------------------------------------------------------------------------------------
    const [{ Jobs, jobSummary }, { JobDetailReads }] = await Promise.all([
      load('api/src/app/jobs/jobs.ts'),
      load('api/src/app/jobs/job-detail-reads.ts'),
    ]);
    const database = {
      connection: { query: (text, values) => runtime.query(text, values) },
    };
    // The Deprovision detail reads its reason from jobConfig alone (review E1), and a typed CAT
    // detail reads its category block from jobConfig. The root is a fresh private folder.
    artifactsRoot = await mkdtemp(join(tmpdir(), 'cc-10a-reads-'));
    await chmod(artifactsRoot, 0o700);
    const jobStore = (location) => createJobFileStore({ location });
    const reads = new Jobs(database, {
      location: artifactsRoot,
      store: jobStore,
    });
    const panel = new JobDetailReads({
      database,
      loader: { load: async () => undefined },
    });
    const reader = (id, grants = []) => ({
      identity: {
        id,
        displayName: 'Jobs execution reader',
        permissions: ['identity:read'],
        permissionVersion: 1,
        grants,
        preferences: { theme: 'system', navigationCollapsed: false },
      },
      expiresAt: '2026-12-12T13:00:00.000Z',
      csrfToken: 'a'.repeat(64),
    });
    const grantAt = (principalId, action, scope) =>
      admin(
        'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3::jsonb)',
        [principalId, action, JSON.stringify(scope)],
      );
    const platformScope = { kind: 'platform' };
    const readerOf = (id, grants = []) => reader(id, grants);
    const rejection = (promise, status, reason) =>
      assert.rejects(promise, (error) => {
        assert.equal(error.getStatus?.(), status);
        assert.deepEqual(error.getResponse?.(), { reason });
        return true;
      });
    /** One new-model job row, written as migration 042 writes it. */
    const newJob = async ({
      requestedBy = requester,
      created = null,
      displayId = null,
      targets = 3,
    } = {}) => {
      const jobId = randomUUID();
      display += 1;
      const display_id = displayId ?? `UPD-${display}`;
      await admin(
        `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,requested_by,
          generation,correlation_id,target_count,type,workflow,config_path,created_at)
         VALUES($1,$2,$3,'device-update','devices','accepted',$4,1,$5,$8,'deviceUpdate',
           'device_update',$6,COALESCE($7::timestamptz,clock_timestamp()))`,
        [
          jobId,
          display_id,
          customerId,
          requestedBy,
          randomUUID(),
          `${jobId}/jobConfig.json`,
          created,
          targets,
        ],
      );
      jobs.push(jobId);
      return { jobId, displayId: display_id };
    };
    /** One old pipeline job row, with the counters of the base commit. */
    const pipelineJob = async ({
      status = 'completed',
      created = null,
      started = null,
      finished = null,
      batch = 1,
      requestedBy = requester,
    } = {}) => {
      const jobId = randomUUID();
      display += 1;
      const displayId = `REF-${display}`;
      await admin(
        `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,
          requested_by,generation,correlation_id,target_count,succeeded,failed,unknown,
          batch_count,started_at,finished_at,created_at)
         VALUES($1,$2,$3,'inventory-refresh','devices','device',$4,$5,1,$6,3,2,1,0,$7,$8,$9,
           COALESCE($10::timestamptz,clock_timestamp()))`,
        [
          jobId,
          displayId,
          customerId,
          status,
          requestedBy,
          randomUUID(),
          batch,
          started,
          finished,
          created,
        ],
      );
      jobs.push(jobId);
      return { jobId, displayId };
    };
    /** One running execution of a job. */
    const startRunningJob = async (job) => {
      const execution = await createExecution(job.jobId);
      await startStep(execution.executionId, 'split');
      return execution;
    };
    /** One finished execution of a job: the status, its two counts, and the step result. */
    const finishJob = async (job, status, success = 1, failure = 0) => {
      const execution = await createExecution(job.jobId);
      await startStep(execution.executionId, 'split');
      await finishStep(execution.executionId, 'split', 'succeeded');
      await finalizeExecution(
        execution.executionId,
        status,
        success,
        failure,
        status === 'failed' ? 'network-failure' : null,
      );
      return execution;
    };
    /**
     * One typed job row, written as `cc.create_job` writes it: a stored `cc.jobs.action` and no old
     * detail row. Review R1 needs the action source of a typed row alone. A typed CAT job also gets
     * the valid `jobConfig.json` that its start writes, because its detail reads the category block
     * from that file.
     */
    const typedJob = async ({
      kind,
      type,
      action,
      prefix,
      entityType = 'device',
      requestedBy = requester,
      created = null,
    }) => {
      const jobId = randomUUID();
      display += 1;
      const displayId = `${prefix}-${display}`;
      await admin(
        `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,
          requested_by,generation,correlation_id,target_count,type,workflow,config_path,action,
          created_at)
         VALUES($1,$2,$3,$4,'devices',$5,'accepted',$6,1,$7,3,$8,'job_execution',$9,$10,
           COALESCE($11::timestamptz,clock_timestamp()))`,
        [
          jobId,
          displayId,
          customerId,
          kind,
          entityType,
          requestedBy,
          randomUUID(),
          type,
          `${jobId}/jobConfig.json`,
          action,
          created,
        ],
      );
      jobs.push(jobId);
      if (type === 'userSchemaChange') {
        const scopeName = `${action} scope`;
        await (
          await jobStore(artifactsRoot)
        ).writeJson(
          jobConfigPath(jobId),
          {
            type,
            createdBy: requestedBy,
            createdOn: new Date().toISOString(),
            options: {
              action,
              schemaName: 'StudentInfo',
              displayName: scopeName,
              body: {
                schemaName: 'StudentInfo',
                displayName: scopeName,
                fields: [],
              },
              changes: [],
              fieldTypes: {},
              previousName: null,
              scopeName,
            },
            data: { categories: [] },
            jobId,
            customerId,
            batchSize: 1,
            correlationId: randomUUID(),
          },
          64 * 1024 * 1024,
        );
      }
      return { jobId, displayId };
    };

    await check(
      'G1: a person without job grants sees own new-model jobs in the list, the detail, and the panel',
      async () => {
        const owner = await principal('reads-owner');
        const other = await principal('reads-other');
        const own = await newJob({ requestedBy: owner });
        const foreign = await newJob({ requestedBy: other });
        await startRunningJob(own);
        await startRunningJob(foreign);
        const page = await reads.list(
          readerOf(owner),
          customerId,
          {},
          undefined,
          50,
        );
        const listed = page.jobs.map((job) => job.displayId);
        assert.ok(listed.includes(own.displayId), 'own job in the list');
        assert.ok(
          !listed.includes(foreign.displayId),
          'the job of another person is absent from the list',
        );
        assert.equal(
          (await reads.detail(readerOf(owner), customerId, own.displayId))
            .displayId,
          own.displayId,
        );
        await rejection(
          reads.detail(readerOf(owner), customerId, foreign.displayId),
          404,
          'job-not-found',
        );
        const activity = await panel.activity(readerOf(owner), customerId);
        const shown = activity.running.jobs.map((job) => job.displayId);
        assert.deepEqual(shown, [own.displayId]);
        assert.equal(activity.running.count, 1);
        assert.deepEqual(
          activity.waiting.jobs.map((job) => job.displayId),
          [],
        );
        assert.deepEqual(
          activity.recent.jobs.map((job) => job.displayId),
          [],
        );
      },
    );

    await check(
      'G2: a full holder sees every job, a person without a grant sees own jobs, and a disabled person sees none',
      async () => {
        const owner = await principal('reads-g2-owner');
        const author = await principal('reads-g2-author');
        const own = await newJob({ requestedBy: owner });
        const foreign = await newJob({ requestedBy: author });
        await startRunningJob(own);
        await startRunningJob(foreign);
        for (const [label, action, scope] of [
          ['platform jobs:read', 'jobs:read', platformScope],
          ['platform jobs:manage', 'jobs:manage', platformScope],
        ]) {
          const holder = await principal(`reads-g2-${action}-${label.length}`);
          await grantAt(holder, action, scope);
          const page = await reads.list(
            readerOf(holder, [{ action, scope }]),
            customerId,
            {},
            undefined,
            50,
          );
          const listed = page.jobs.map((job) => job.displayId);
          // The lane holds jobs of earlier suites, so this check names its own two rows.
          assert.ok(
            listed.includes(own.displayId) &&
              listed.includes(foreign.displayId),
            `${label} sees every job`,
          );
          assert.equal(
            (
              await reads.detail(
                readerOf(holder, [{ action, scope }]),
                customerId,
                foreign.displayId,
              )
            ).displayId,
            foreign.displayId,
            `${label} reads every detail`,
          );
        }
        // A person without a grant sees own jobs only.
        const elsewhere = await principal('reads-g2-elsewhere');
        const alone = await newJob({ requestedBy: elsewhere });
        const scoped = await reads.list(
          readerOf(elsewhere),
          customerId,
          {},
          undefined,
          50,
        );
        assert.deepEqual(
          scoped.jobs.map((job) => job.displayId),
          [alone.displayId],
        );
        // A disabled person sees none of the jobs, own job included.
        const disabled = await principal('reads-g2-disabled');
        await grantAt(disabled, 'jobs:read', platformScope);
        const hidden = await newJob({ requestedBy: disabled });
        await admin(
          'UPDATE cc.application_principals SET enabled=false WHERE id=$1',
          [disabled],
        );
        const none = await reads.list(
          readerOf(disabled, [{ action: 'jobs:read', scope: platformScope }]),
          customerId,
          {},
          undefined,
          50,
        );
        assert.ok(
          !none.jobs.some((job) => job.displayId === hidden.displayId),
          'a disabled person sees no job',
        );
      },
    );

    await check(
      'G3: each execution status shows its contract status, and no execution shows accepted',
      async () => {
        const created = await newJob();
        const queued = await newJob();
        await createExecution(queued.jobId);
        const runningJob = await newJob();
        await startRunningJob(runningJob);
        const awaiting = await newJob();
        const awaitingExecution = await createExecution(awaiting.jobId);
        await startStep(awaitingExecution.executionId, 'split');
        await finishStep(awaitingExecution.executionId, 'split', 'succeeded');
        await setAwaiting(awaitingExecution.executionId, true);
        const cancelled = await newJob();
        const cancelledExecution = await createExecution(cancelled.jobId);
        await startStep(cancelledExecution.executionId, 'split', [1]);
        await claimBatch(cancelledExecution.executionId, 'split', 0, 0);
        await call(
          'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
          [requester, 1, customerId, cancelled.displayId, randomUUID()],
        );
        await finalizeExecution(
          cancelledExecution.executionId,
          'cancelled',
          0,
          0,
        );
        const completed = await newJob();
        await finishJob(completed, 'completed', 1, 0);
        const errors = await newJob();
        await finishJob(errors, 'completed-with-errors', 1, 1);
        const failed = await newJob();
        await finishJob(failed, 'failed', 0, 1);
        const review = await newJob();
        await finishJob(review, 'needs-review', 1, 0);
        const expected = [
          [created, 'accepted'],
          [queued, 'queued'],
          [runningJob, 'running'],
          [awaiting, 'awaiting-devices'],
          [completed, 'completed'],
          [errors, 'completed-with-errors'],
          [failed, 'failed'],
          [review, 'needs-review'],
          [cancelled, 'cancelled'],
        ];
        const page = await reads.list(
          readerOf(requester),
          customerId,
          {},
          undefined,
          50,
        );
        const byId = new Map(
          page.jobs.map((job) => [job.displayId, job.status]),
        );
        for (const [job, status] of expected) {
          assert.equal(
            byId.get(job.displayId),
            status,
            `${job.displayId} shows ${status}`,
          );
          // The stored `accepted` column of the job row never shows while an execution exists.
          if (job !== created)
            assert.notEqual(
              (
                await adminRow('SELECT status FROM cc.jobs WHERE job_id=$1', [
                  job.jobId,
                ])
              ).status,
              status,
            );
        }
        assert.equal(byId.get(created.displayId), 'accepted');
      },
    );

    await check(
      'G4: a job with two executions shows the state of the higher number',
      async () => {
        const job = await newJob();
        await scheduleInsert(job.jobId);
        const first = await createExecution(job.jobId, {
          trigger: 'schedule',
          steps: ['split'],
        });
        await startStep(first.executionId, 'split');
        await finishStep(first.executionId, 'split', 'succeeded');
        await finalizeExecution(first.executionId, 'completed', 1, 0);
        const second = await createExecution(job.jobId, {
          trigger: 'schedule',
          steps: ['split'],
        });
        await startStep(second.executionId, 'split');
        const startedAt = (
          await adminRow(
            'SELECT started_at FROM cc.job_executions WHERE execution_id=$1',
            [second.executionId],
          )
        ).started_at;
        const detail = await reads.detail(
          readerOf(requester),
          customerId,
          job.displayId,
        );
        assert.equal(detail.status, 'running');
        assert.equal(detail.startedAt, startedAt.toISOString());
        assert.equal(detail.finishedAt, null);
      },
    );

    await check(
      'G5: the status filter reads the stored status of a typeless row and the latest execution of a typed row',
      async () => {
        const notStarted = await pipelineJob({
          status: 'running',
          batch: 2,
          started: null,
        });
        const queued = await newJob();
        await createExecution(queued.jobId);
        const runningJob = await newJob();
        await startRunningJob(runningJob);
        const queuedPage = await reads.list(
          readerOf(requester),
          customerId,
          { status: ['queued'] },
          undefined,
          50,
        );
        assert.deepEqual(
          queuedPage.jobs.map((job) => job.displayId).sort(),
          [queued.displayId].sort(),
          'a typeless row with an old batch count keeps its stored status',
        );
        assert.equal(queuedPage.matching, 1);
        const runningPage = await reads.list(
          readerOf(requester),
          customerId,
          { status: ['running'] },
          undefined,
          50,
        );
        assert.deepEqual(
          runningPage.jobs.map((job) => job.displayId).sort(),
          [notStarted.displayId, runningJob.displayId].sort(),
          'the typeless row and the running execution share the running filter',
        );
        assert.equal(runningPage.matching, 2);
      },
    );

    await check(
      'G6: the finished filters compare the shown end time of both models',
      async () => {
        const oldFinished = await pipelineJob({
          status: 'completed',
          started: '2020-01-01T00:00:00Z',
          finished: '2020-01-01T00:05:00Z',
        });
        const newFinished = await newJob();
        await finishJob(newFinished, 'completed', 1, 0);
        const finishedAt = (
          await adminRow(
            'SELECT finished_at FROM cc.job_executions WHERE job_id=$1',
            [newFinished.jobId],
          )
        ).finished_at;
        assert.ok(
          finishedAt instanceof Date,
          'the execution holds an end time',
        );
        const from = new Date(finishedAt.getTime() - 60_000).toISOString();
        const onlyNew = await reads.list(
          readerOf(requester),
          customerId,
          { finishedFrom: from },
          undefined,
          50,
        );
        assert.deepEqual(
          onlyNew.jobs.map((job) => job.displayId),
          [newFinished.displayId],
          'the finished filter reads the execution end time',
        );
        assert.equal(onlyNew.matching, 1);
        const onlyOld = await reads.list(
          readerOf(requester),
          customerId,
          { finishedTo: from },
          undefined,
          50,
        );
        assert.deepEqual(
          onlyOld.jobs.map((job) => job.displayId),
          [oldFinished.displayId],
        );
        assert.equal(onlyOld.matching, 1);
      },
    );

    await check(
      'G7: mixed pages concatenate to the full order, and a base-commit cursor decodes',
      async () => {
        const first = await pipelineJob({ created: '2026-12-12T10:00:00Z' });
        const second = await newJob({ created: '2026-12-12T10:01:00Z' });
        const third = await pipelineJob({ created: '2026-12-12T10:02:00Z' });
        const fourth = await newJob({ created: '2026-12-12T10:03:00Z' });
        const fifth = await pipelineJob({ created: '2026-12-12T10:04:00Z' });
        // A new-model row created first whose execution starts last. The page sorts by the row
        // creation, so this row sits at the end; a sort by the execution start would move it first.
        const lateStart = await newJob({ created: '2026-12-12T09:58:00Z' });
        await startRunningJob(lateStart);
        const expected = [fifth, fourth, third, second, first, lateStart].map(
          (job) => job.displayId,
        );
        const seen = [];
        let cursor;
        for (let page = 0; page < 6; page += 1) {
          const answer = await reads.list(
            readerOf(requester),
            customerId,
            {},
            cursor,
            2,
          );
          seen.push(...answer.jobs.map((job) => job.displayId));
          cursor = answer.nextCursor ?? undefined;
          if (cursor === undefined) break;
        }
        assert.deepEqual(seen, expected, 'no duplicate and no gap');
        // A cursor of the base commit `f936204adaaa82b4708e963b8f83ef5d9b596d62` still decodes:
        // one base64url JSON pair of the creation time and the display ID.
        const createdAt = (
          await adminRow(
            `SELECT to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
              AS created_at FROM cc.jobs WHERE job_id=$1`,
            [third.jobId],
          )
        ).created_at;
        const baseCursor = Buffer.from(
          JSON.stringify([createdAt, third.displayId]),
        ).toString('base64url');
        const after = await reads.list(
          readerOf(requester),
          customerId,
          {},
          baseCursor,
          50,
        );
        assert.deepEqual(
          after.jobs.map((job) => job.displayId),
          [second.displayId, first.displayId, lateStart.displayId],
        );
      },
    );

    await check(
      'G8: a row without a type answers the summary, the detail, and the panel of the base commit',
      async () => {
        const finishedAt = new Date(Date.now() - 3_600_000).toISOString();
        const startedAt = new Date(Date.now() - 4_200_000).toISOString();
        const createdAt = new Date(Date.now() - 7_200_000).toISOString();
        const job = await pipelineJob({
          status: 'completed',
          created: createdAt,
          started: startedAt,
          finished: finishedAt,
        });
        const revision = (
          await adminRow('SELECT revision FROM cc.jobs WHERE job_id=$1', [
            job.jobId,
          ])
        ).revision;
        const page = await reads.list(
          readerOf(requester),
          customerId,
          {},
          undefined,
          50,
        );
        const summary = page.jobs.find(
          (entry) => entry.displayId === job.displayId,
        );
        assert.deepEqual(summary, {
          jobId: job.jobId,
          displayId: job.displayId,
          revision: Number(revision),
          action: 'refresh-inventory',
          status: 'completed',
          entityType: 'device',
          scope: { kind: 'devices', deviceCount: 3 },
          requestedBy: {
            id: requester,
            displayName: 'Jobs execution requester',
          },
          createdAt,
          startedAt,
          finishedAt,
          progress: {
            total: 3,
            succeeded: 2,
            failed: 1,
            unknown: 0,
            skipped: 0,
            expired: 0,
            cancelled: 0,
            pending: 0,
          },
          phase: null,
          exportSummary: null,
          importSummary: null,
          failure: null,
          cancelRequest: null,
        });
        const detail = await reads.detail(
          readerOf(requester),
          customerId,
          job.displayId,
        );
        assert.equal(detail.status, 'completed');
        assert.equal(detail.startedAt, startedAt);
        assert.equal(detail.finishedAt, finishedAt);
        assert.equal(detail.progress.succeeded, 2);
        assert.equal(detail.progress.failed, 1);
        assert.equal(detail.exportFile, null);
        assert.equal(detail.cancelRequest, null);
        const activity = await panel.activity(readerOf(requester), customerId);
        assert.deepEqual(
          activity.recent.jobs.map((entry) => entry.displayId),
          [job.displayId],
          'an old finished job keeps its place in Recent',
        );
      },
    );

    await check(
      'G12: a running job sits in Running, a queued or unstarted one in Waiting, and a finished one in Recent',
      async () => {
        const owner = await principal('reads-g12-owner');
        const runningJob = await newJob({ requestedBy: owner });
        await startRunningJob(runningJob);
        const queued = await newJob({ requestedBy: owner });
        await createExecution(queued.jobId);
        const unstarted = await newJob({ requestedBy: owner });
        const finished = await newJob({ requestedBy: owner });
        await finishJob(finished, 'completed-with-errors', 1, 1);
        const activity = await panel.activity(readerOf(owner), customerId);
        assert.deepEqual(
          activity.running.jobs.map((job) => job.displayId),
          [runningJob.displayId],
          'a running execution sits in Running',
        );
        assert.equal(activity.running.count, 1);
        assert.deepEqual(
          activity.waiting.jobs.map((job) => job.displayId).sort(),
          [queued.displayId, unstarted.displayId].sort(),
          'a queued execution and a job without an execution sit in Waiting',
        );
        assert.equal(activity.waiting.count, 2);
        assert.deepEqual(
          activity.recent.jobs.map((job) => job.displayId),
          [finished.displayId],
        );
        assert.equal(activity.attention, true);
      },
    );

    const requestCancel = async (principalId, displayId) => {
      const answer = await call(
        'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
        [principalId, 1, customerId, displayId, randomUUID()],
      );
      assert.equal(answer.outcome, 'requested');
    };

    await check(
      '090 the attention dot marks a failed, unknown, or expired item, and a skipped or cancelled item raises none',
      async () => {
        for (const [label, status, success, failure, counts, attention] of [
          ['only cancelled', 'cancelled', 0, 3, { cancelled: 3 }, false],
          ['succeeded, cancelled', 'cancelled', 2, 1, { cancelled: 1 }, false],
          ['only skipped', 'failed', 0, 3, { skipped: 3 }, false],
          [
            'only skipped and cancelled',
            'completed-with-errors',
            0,
            3,
            { skipped: 2, cancelled: 1 },
            false,
          ],
          ['one failed', 'cancelled', 0, 3, { cancelled: 2 }, true],
          [
            'one unknown',
            'cancelled',
            0,
            3,
            { cancelled: 2, unknown: 1 },
            true,
          ],
          [
            'one expired',
            'cancelled',
            0,
            3,
            { cancelled: 2, expired: 1 },
            true,
          ],
          ['a failed job without a count', 'failed', 0, 0, {}, true],
          [
            'a job with errors that succeeded in part',
            'completed-with-errors',
            2,
            1,
            { skipped: 1 },
            true,
          ],
        ]) {
          // Each case has its own person, so each panel holds one job.
          const owner = await principal(label);
          const job = await newJob({ requestedBy: owner });
          const { executionId } = await createExecution(job.jobId);
          await startStep(executionId, 'split');
          if (status === 'cancelled') await requestCancel(owner, job.displayId);
          await finishStep(executionId, 'split', 'succeeded');
          await finalizeCounted(
            executionId,
            status,
            success,
            failure,
            status === 'failed' ? 'network-failure' : null,
            counts,
          );
          const activity = await panel.activity(readerOf(owner), customerId);
          assert.equal(activity.recent.jobs[0].displayId, job.displayId, label);
          assert.equal(activity.attention, attention, label);
        }
      },
    );

    await check(
      '090 one job shows the same six counts in the list, the panel, the detail, and the executions page, open and ended',
      async () => {
        const owner = await principal('one job');
        const job = await newJob({ requestedBy: owner, targets: 48 });
        const { executionId } = await createExecution(job.jobId, {
          steps: ['verifyApiData'],
        });
        await startStep(executionId, 'verifyApiData', [48]);
        await claimBatch(executionId, 'verifyApiData', 0, 1);
        const assertShown = async (expected) => {
          const page = await reads.list(
            readerOf(owner),
            customerId,
            {},
            undefined,
            50,
          );
          assert.deepEqual(page.jobs[0].progress, expected, 'the list');
          const activity = await panel.activity(readerOf(owner), customerId);
          const shown = [...activity.running.jobs, ...activity.recent.jobs];
          assert.equal(shown.length, 1);
          assert.deepEqual(shown[0].progress, expected, 'the panel');
          const detail = await reads.detail(
            readerOf(owner),
            customerId,
            job.displayId,
          );
          assert.deepEqual(detail.progress, expected, 'the detail');
          const runs = await reads.executions(
            readerOf(owner),
            customerId,
            job.displayId,
            undefined,
            50,
          );
          assert.deepEqual(runs.executions[0].progress, expected, 'the runs');
        };
        // An open poll round with one failed, one skipped, and one expired command.
        await recordCounted(executionId, 'verifyApiData', 1, 30, 3, {
          skipped: 1,
          expired: 1,
        });
        await assertShown({
          total: 48,
          succeeded: 30,
          failed: 1,
          unknown: 0,
          skipped: 1,
          expired: 1,
          cancelled: 0,
          pending: 15,
        });
        await requestCancel(owner, job.displayId);
        const counts = { cancelled: 8, unknown: 1 };
        await finishCounted(
          executionId,
          'verifyApiData',
          1,
          'cancelled',
          38,
          10,
          counts,
        );
        await finishStep(executionId, 'verifyApiData', 'cancelled');
        await finalizeCounted(executionId, 'cancelled', 38, 10, null, counts);
        await assertShown({
          total: 48,
          succeeded: 38,
          failed: 1,
          unknown: 1,
          skipped: 0,
          expired: 0,
          cancelled: 8,
          pending: 0,
        });
      },
    );

    await check(
      'G14: the summary and the detail show the cancel request of the latest execution',
      async () => {
        const job = await newJob();
        const execution = await createExecution(job.jobId);
        await startStep(execution.executionId, 'split', [1]);
        await claimBatch(execution.executionId, 'split', 0, 0);
        const answer = await call(
          'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
          [requester, 1, customerId, job.displayId, randomUUID()],
        );
        assert.equal(answer.outcome, 'requested');
        const requestedAt = (
          await adminRow(
            'SELECT cancel_requested_at FROM cc.job_executions WHERE execution_id=$1',
            [execution.executionId],
          )
        ).cancel_requested_at;
        const request = {
          at: requestedAt.toISOString(),
          by: {
            id: requester,
            displayName: 'Jobs execution requester',
          },
        };
        const detail = await reads.detail(
          readerOf(requester),
          customerId,
          job.displayId,
        );
        assert.deepEqual(detail.cancelRequest, request);
        const page = await reads.list(
          readerOf(requester),
          customerId,
          {},
          undefined,
          50,
        );
        assert.deepEqual(page.jobs[0].cancelRequest, request);
        // The stored old columns hold no request, so a read of them answers null.
        const stored = await adminRow(
          'SELECT cancel_requested_at FROM cc.jobs WHERE job_id=$1',
          [job.jobId],
        );
        assert.equal(stored.cancel_requested_at, null);
      },
    );

    await check(
      'R1: a typed job answers its stored action in the list, the detail, the panel, the filters, and the cancel answer',
      async () => {
        const cases = [
          {
            kind: 'device-command',
            type: 'deviceCommand',
            action: 'reboot',
            prefix: 'CMD',
            label: 'reboot-devices',
            commandType: 'REBOOT',
          },
          {
            kind: 'device-command',
            type: 'deviceCommand',
            action: 'wipe-users',
            prefix: 'CMD',
            label: 'wipe-user-data',
            commandType: 'WIPE_USERS',
          },
          {
            kind: 'device-command',
            type: 'deviceCommand',
            action: 'powerwash',
            prefix: 'CMD',
            label: 'powerwash-devices',
            commandType: 'REMOTE_POWERWASH',
          },
          {
            kind: 'device-status',
            type: 'deviceStatus',
            action: 'disable',
            prefix: 'STS',
            label: 'disable-devices',
            statusAction: 'disable',
          },
          {
            kind: 'device-status',
            type: 'deviceStatus',
            action: 'reenable',
            prefix: 'STS',
            label: 'reenable-devices',
            statusAction: 'reenable',
          },
          {
            kind: 'device-status',
            type: 'deviceStatus',
            action: 'deprovision',
            prefix: 'STS',
            label: 'deprovision-devices',
            statusAction: 'deprovision',
          },
          {
            kind: 'user-schema-change',
            type: 'userSchemaChange',
            action: 'create-category',
            prefix: 'CAT',
            entityType: 'user',
            label: 'create-category',
          },
          {
            kind: 'user-schema-change',
            type: 'userSchemaChange',
            action: 'edit-category',
            prefix: 'CAT',
            entityType: 'user',
            label: 'edit-category',
          },
          {
            kind: 'user-schema-change',
            type: 'userSchemaChange',
            action: 'delete-category',
            prefix: 'CAT',
            entityType: 'user',
            label: 'delete-category',
          },
        ];
        const rows = [];
        for (const entry of cases)
          rows.push({ entry, job: await typedJob(entry) });
        const rowOf = (action) =>
          rows.find(({ entry }) => entry.action === action);
        // Every typed job names its action from `cc.jobs.action`.
        // One row of each panel list carries a stored action: Running, Waiting, and Recent.
        await startRunningJob(rowOf('reboot').job);
        await finishJob(rowOf('create-category').job, 'completed', 3, 0);
        const page = await reads.list(
          readerOf(requester),
          customerId,
          {},
          undefined,
          100,
        );
        const labels = new Map(
          page.jobs.map((job) => [job.displayId, job.action]),
        );
        for (const { entry, job } of rows)
          assert.equal(
            labels.get(job.displayId),
            entry.label,
            `${entry.action} in the list`,
          );
        // The header and the detail answer the stored action, and the command and status fields
        // that the action covers read it too. A Deprovision detail reads its reason from the
        // `options` block of its jobConfig (eng-lead ruling E1). The old reason column stays null,
        // so a read of the old source cannot answer the contract.
        const deprovision = rowOf('deprovision');
        const deprovisionReason = 'DEPROVISION_REASON_RETIRING_DEVICE';
        await (
          await jobStore(artifactsRoot)
        ).writeJson(
          jobConfigPath(deprovision.job.jobId),
          {
            type: 'deviceStatus',
            createdBy: requester,
            createdOn: new Date().toISOString(),
            options: {
              action: 'deprovision',
              deprovisionReason,
              roundSize: 250,
            },
            data: { devices: [] },
            jobId: deprovision.job.jobId,
            customerId,
            batchSize: 1,
            correlationId: randomUUID(),
          },
          64 * 1024 * 1024,
        );
        for (const { entry, job } of rows) {
          const header = await reads.header(
            readerOf(requester),
            customerId,
            job.displayId,
          );
          assert.equal(
            jobSummary(header).action,
            entry.label,
            `${entry.action} in the header`,
          );
          const detail = await reads.detail(
            readerOf(requester),
            customerId,
            job.displayId,
          );
          assert.equal(
            detail.action,
            entry.label,
            `${entry.action} in the detail`,
          );
          assert.equal(
            detail.commandType,
            entry.commandType ?? null,
            `${entry.action} command type`,
          );
          assert.equal(
            detail.statusAction,
            entry.statusAction ?? null,
            `${entry.action} status action`,
          );
          assert.equal(
            detail.deprovisionReason,
            entry.action === 'deprovision' ? deprovisionReason : null,
            `${entry.action} deprovision reason`,
          );
        }
        // The production controller answers the Deprovision detail, so the response is the HTTP
        // 200 path that review E1 found refused with 400.
        const { JobsController } = await load(
          'api/src/app/jobs/jobs.controller.ts',
        );
        const { JobsService } = await load('api/src/app/jobs/jobs.service.ts');
        const { JobRouteSwitch } = await load(
          'api/src/app/jobs/job-route-switch.ts',
        );
        const service = new JobsService(database, {
          location: artifactsRoot,
          store: jobStore,
        });
        // `cc.job_reader` requires a jobs or devices grant, so the controller read uses a platform
        // reader. The job was requested by `requester`, and a platform reader sees it.
        const controllerReader = await principal('reads-controller');
        await grantAt(controllerReader, 'jobs:read', platformScope);
        const routeSwitch = new JobRouteSwitch({
          jobs: service,
          reads: panel,
        });
        const controller = new JobsController(
          service,
          { authorize: async () => undefined },
          routeSwitch,
        );
        const controllerAnswer = await controller.detail(
          { session: readerOf(controllerReader) },
          deprovision.job.displayId,
          {},
        );
        jobDetailSchema.parse(controllerAnswer);
        assert.equal(
          controllerAnswer.deprovisionReason,
          deprovisionReason,
          'the controller answers the Deprovision reason',
        );
        assert.equal(controllerAnswer.action, 'deprovision-devices');
        // Each action filter compares the stored action of a typed row, and its count matches its
        // page. The old predicate read `u.action` and dropped every typed job.
        for (const { entry, job } of rows) {
          const filtered = await reads.list(
            readerOf(requester),
            customerId,
            { action: [entry.label] },
            undefined,
            100,
          );
          assert.ok(
            filtered.jobs.some((answer) => answer.displayId === job.displayId),
            `${entry.label} filter includes its typed job`,
          );
          assert.ok(
            filtered.jobs.every((answer) => answer.action === entry.label),
            `${entry.label} filter answers that action alone`,
          );
          assert.equal(
            filtered.matching,
            filtered.jobs.length,
            `${entry.label} count matches its page`,
          );
        }
        // The three panel queries read the stored action of their rows.
        const activity = await panel.activity(readerOf(requester), customerId);
        assert.equal(
          activity.running.jobs.find(
            (job) => job.displayId === rowOf('reboot').job.displayId,
          )?.action,
          'reboot-devices',
          'Running reads the stored action',
        );
        assert.equal(
          activity.waiting.jobs.find(
            (job) => job.displayId === rowOf('powerwash').job.displayId,
          )?.action,
          'powerwash-devices',
          'Waiting reads the stored action',
        );
        assert.equal(
          activity.recent.jobs.find(
            (job) => job.displayId === rowOf('create-category').job.displayId,
          )?.action,
          'create-category',
          'Recent reads the stored action',
        );
        // The cancel answer derives its summary from the header, so it reads the stored action too.
        const { JobExecutionCancel } = await load(
          'api/src/app/jobs/job-execution-cancel.ts',
        );
        const cancel = new JobExecutionCancel({ database, jobs: reads });
        const answer = await cancel.cancel(
          readerOf(requester),
          customerId,
          rowOf('reboot').job.displayId,
          randomUUID(),
        );
        assert.equal(answer.action, 'reboot-devices', 'the cancel answer');
        assert.notEqual(answer.cancelRequest, null);
      },
    );

    await check(
      'R2: a running detail reads the mapped result-step failure count in Latest activity',
      async () => {
        const job = await typedJob({
          kind: 'device-update',
          type: 'deviceUpdate',
          action: 'annotated-location',
          prefix: 'UPD',
        });
        const execution = await createExecution(job.jobId, {
          steps: ['verifyApiData'],
        });
        await startStep(execution.executionId, 'verifyApiData', [3]);
        await claimBatch(execution.executionId, 'verifyApiData', 0, 0);
        await finishBatch(
          execution.executionId,
          'verifyApiData',
          0,
          0,
          'failed',
          2,
          1,
        );
        // The execution header counters stay 0 until finalization, so the summary and Latest
        // activity must read the batch sums of the result step.
        const headerCounts = await adminRow(
          'SELECT success_count,failure_count FROM cc.job_executions WHERE execution_id=$1',
          [execution.executionId],
        );
        assert.equal(headerCounts.success_count, 0);
        assert.equal(headerCounts.failure_count, 0);
        const detail = await reads.detail(
          readerOf(requester),
          customerId,
          job.displayId,
        );
        assert.equal(detail.status, 'running');
        assert.equal(detail.progress.succeeded, 2);
        assert.equal(detail.progress.failed, 1);
        assert.equal(
          detail.latestActivity.failed.count,
          1,
          'Latest activity reads the result step while the execution runs',
        );
        assert.equal(detail.latestActivity.unknown.count, 0);
        assert.deepEqual(detail.latestActivity.failed.operations, []);
        // Terminal control: the execution's own counts decide after finalization.
        await finishStep(execution.executionId, 'verifyApiData', 'succeeded');
        await finalizeExecution(
          execution.executionId,
          'completed-with-errors',
          2,
          1,
        );
        const done = await reads.detail(
          readerOf(requester),
          customerId,
          job.displayId,
        );
        assert.equal(done.status, 'completed-with-errors');
        assert.equal(done.progress.failed, 1);
        assert.equal(done.latestActivity.failed.count, 1);
        // No-execution control: a typed job before its first execution counts nothing.
        const created = await typedJob({
          kind: 'device-update',
          type: 'deviceUpdate',
          action: 'annotated-location',
          prefix: 'UPD',
        });
        const empty = await reads.detail(
          readerOf(requester),
          customerId,
          created.displayId,
        );
        assert.equal(empty.status, 'accepted');
        assert.equal(empty.progress.succeeded, 0);
        assert.equal(empty.progress.failed, 0);
        assert.equal(empty.latestActivity.failed.count, 0);
      },
    );

    await check(
      '11c1 G9: the runtime list links schedules, hides scheduled jobs without executions, and activity skips them',
      async () => {
        const hidden = await newJob();
        await scheduleInsert(hidden.jobId, { created_by: requester });
        const plain = await newJob();
        const pipeline = await pipelineJob({
          status: 'running',
          started: new Date().toISOString(),
        });
        await scheduleInsert(pipeline.jobId, { created_by: requester });
        const displayId = (
          await adminRow(
            `SELECT cc.job_display_id('SCH',display_number) AS display_id
             FROM cc.job_schedules WHERE job_id=$1`,
            [hidden.jobId],
          )
        ).display_id;
        const before = await reads.list(
          readerOf(requester),
          customerId,
          {},
          undefined,
          50,
        );
        const beforeIds = before.jobs.map((job) => job.displayId);
        assert.ok(
          beforeIds.includes(plain.displayId),
          'an unscheduled job shows',
        );
        assert.ok(
          !beforeIds.includes(hidden.displayId),
          'a scheduled job without an execution stays out',
        );
        assert.equal(
          before.matching,
          beforeIds.length,
          'the matching count hides the scheduled job without an execution',
        );
        const activity = await panel.activity(readerOf(requester), customerId);
        assert.ok(
          !activity.running.jobs.some(
            (job) => job.displayId === pipeline.displayId,
          ),
          'activity hides a scheduled job without an execution',
        );
        assert.ok(
          !activity.waiting.jobs.some(
            (job) => job.displayId === pipeline.displayId,
          ),
        );
        assert.ok(
          !activity.recent.jobs.some(
            (job) => job.displayId === pipeline.displayId,
          ),
        );
        const execution = await createExecution(hidden.jobId, {
          trigger: 'schedule',
        });
        assert.ok(execution.executionId);
        const after = await reads.list(
          readerOf(requester),
          customerId,
          {},
          undefined,
          50,
        );
        const shown = after.jobs.find(
          (job) => job.displayId === hidden.displayId,
        );
        assert.ok(shown, 'the job shows after its first execution');
        assert.deepEqual(shown.schedule, { displayId });
        assert.equal(
          'schedule' in
            after.jobs.find((job) => job.displayId === plain.displayId),
          false,
        );
      },
    );

    await check(
      'a job whose only schedule is deleted leaves the panel and its count, and a job that waits for its start stays',
      async () => {
        const manager = await principal('deleted-schedule-manager');
        await grantAt(manager, 'jobs:manage', platformScope);
        const readers = {
          requester: readerOf(requester),
          manager: readerOf(manager, [
            { action: 'jobs:manage', scope: platformScope },
          ]),
        };
        const waitingCount = async (session) =>
          (await panel.activity(session, customerId)).waiting.count;
        // Another suite can leave a waiting job, so the manager count is a difference.
        const before = await waitingCount(readers.manager);
        assert.equal(await waitingCount(readers.requester), 0);

        // The rehearsal case: the schedule is deleted before its first run.
        const unstarted = await newJob();
        // The two neighbors: a second schedule starts one job, and the other ran already.
        const rescheduled = await newJob();
        const ran = await newJob();
        for (const job of [unstarted, rescheduled, ran])
          await scheduleInsert(job.jobId);
        const run = await createExecution(ran.jobId, { trigger: 'schedule' });
        await startStep(run.executionId, 'split');
        for (const job of [unstarted, rescheduled, ran]) {
          const removed = await call(
            'SELECT cc.delete_job_schedule($1,$2,$3,$4,$5) AS result',
            [requester, 1, customerId, job.displayId, randomUUID()],
          );
          assert.equal(removed.schedule, null);
        }
        await scheduleInsert(rescheduled.jobId);
        // This job holds no schedule. Its start is on the way.
        const waits = await newJob();

        const shown = (section) => section.jobs.map((job) => job.displayId);
        const own = await panel.activity(readers.requester, customerId);
        assert.deepEqual(shown(own.waiting), [waits.displayId]);
        assert.equal(own.waiting.count, 1);
        assert.deepEqual(shown(own.running), [ran.displayId]);
        assert.equal(own.running.count, 1);
        const managed = await panel.activity(readers.manager, customerId);
        assert.equal(managed.waiting.count, before + 1);
        assert.ok(!shown(managed.waiting).includes(unstarted.displayId));
        assert.ok(shown(managed.running).includes(ran.displayId));

        // The Jobs list keeps the job (audit design, card 7).
        for (const session of Object.values(readers)) {
          const page = await reads.list(session, customerId, {}, undefined, 50);
          const listed = shown(page);
          assert.ok(listed.includes(unstarted.displayId), 'the list keeps it');
          assert.ok(listed.includes(waits.displayId));
          assert.ok(!listed.includes(rescheduled.displayId));
        }
      },
    );

    await check(
      '11c1 G10: the runtime executions page is newest first, keyset paged, and job-scoped',
      async () => {
        const a = await typedJob({
          kind: 'device-update',
          type: 'deviceUpdate',
          action: 'annotated-location',
          prefix: 'UPD',
        });
        await scheduleInsert(a.jobId, { created_by: requester });
        const job = a;
        const first = await createExecution(job.jobId, {
          trigger: 'schedule',
          steps: ['split'],
        });
        await startStep(first.executionId, 'split');
        await finishStep(first.executionId, 'split', 'succeeded');
        await finalizeExecution(first.executionId, 'completed', 3, 0);
        const second = await createExecution(job.jobId, {
          trigger: 'schedule',
          steps: ['split'],
        });
        const pageOne = await reads.executions(
          readerOf(requester),
          customerId,
          job.displayId,
          undefined,
          1,
        );
        assert.equal(pageOne.matching, 2);
        assert.equal(pageOne.executions.length, 1);
        assert.equal(pageOne.executions[0].number, 2);
        assert.equal(pageOne.executions[0].trigger, 'schedule');
        assert.equal(pageOne.executions[0].status, 'queued');
        assert.equal(pageOne.executions[0].finishedAt, null);
        assert.equal(pageOne.executions[0].progress.total, 3);
        assert.equal(pageOne.executions[0].progress.pending, 3);
        assert.equal(pageOne.nextCursor, '2');
        const pageTwo = await reads.executions(
          readerOf(requester),
          customerId,
          job.displayId,
          pageOne.nextCursor,
          1,
        );
        assert.equal(pageTwo.executions.length, 1);
        assert.equal(pageTwo.executions[0].number, 1);
        assert.equal(pageTwo.executions[0].status, 'completed');
        assert.equal(pageTwo.executions[0].progress.succeeded, 3);
        assert.equal(pageTwo.executions[0].progress.pending, 0);
        assert.ok(pageTwo.executions[0].finishedAt);
        assert.equal(pageTwo.nextCursor, null);
        const outsider = await principal('11c1-executions-outsider');
        await rejection(
          reads.executions(
            readerOf(outsider),
            customerId,
            job.displayId,
            undefined,
            50,
          ),
          404,
          'job-not-found',
        );
        await startStep(second.executionId, 'split');
        await finishStep(second.executionId, 'split', 'succeeded');
        await finalizeExecution(second.executionId, 'completed', 3, 0);
      },
    );

    await check(
      '11c1 G11: the runtime targets page keeps jobConfig order, reads the recorded values, and refuses full sync',
      async () => {
        const job = await typedJob({
          kind: 'device-update',
          type: 'deviceUpdate',
          action: 'annotated-location',
          prefix: 'UPD',
        });
        const store = await jobStore(artifactsRoot);
        await store.writeJson(
          jobConfigPath(job.jobId),
          {
            type: 'deviceStatus',
            createdBy: requester,
            createdOn: new Date().toISOString(),
            options: { action: 'annotated-location' },
            data: {
              devices: [
                { 'dev-11c1-a': {} },
                { 'dev-11c1-b': {} },
                { 'dev-11c1-c': {} },
              ],
              recorded: {
                'dev-11c1-a': {
                  serialNumber: 'SN-REC-A',
                  orgUnitPath: '/Schools/A',
                },
                'dev-11c1-b': {
                  serialNumber: 'SN-REC-B',
                  orgUnitPath: '/Schools/Old',
                },
              },
            },
            jobId: job.jobId,
            customerId,
            batchSize: 1,
            correlationId: randomUUID(),
          },
          64 * 1024 * 1024,
        );
        for (const id of ['dev-11c1-a', 'dev-11c1-b', 'dev-11c1-c'])
          devices.push(id);
        await admin(
          `INSERT INTO cc.devices(customer_id,device_id,serial_number,org_unit_path,last_entity_sync)
           VALUES($1,'dev-11c1-b','SN-CURRENT-B','/Schools/Current',clock_timestamp())`,
          [customerId],
        );
        const one = await reads.targets(
          readerOf(requester),
          customerId,
          job.displayId,
          undefined,
          2,
        );
        assert.equal(one.matching, 3);
        assert.equal(one.nextCursor, '2');
        assert.deepEqual(one.targets, [
          {
            deviceId: 'dev-11c1-a',
            serialNumber: 'SN-REC-A',
            orgUnitPath: '/Schools/A',
          },
          {
            deviceId: 'dev-11c1-b',
            serialNumber: 'SN-REC-B',
            orgUnitPath: '/Schools/Old',
          },
        ]);
        const two = await reads.targets(
          readerOf(requester),
          customerId,
          job.displayId,
          one.nextCursor,
          2,
        );
        assert.deepEqual(two.targets, [
          { deviceId: 'dev-11c1-c', serialNumber: null, orgUnitPath: null },
        ]);
        assert.equal(two.nextCursor, null);
        const fullSync = await typedJob({
          kind: 'inventory-refresh',
          type: 'deviceFullSync',
          action: null,
          prefix: 'REF',
        });
        await rejection(
          reads.targets(
            readerOf(requester),
            customerId,
            fullSync.displayId,
            undefined,
            50,
          ),
          409,
          'job-targets-unavailable',
        );
      },
    );

    await check(
      '11c1 G1 to G3 and G8: the runtime schedule list scopes visibility, includes system schedules, and answers runs',
      async () => {
        const { JobScheduleReads } = await load(
          'api/src/app/jobs/job-schedule-reads.ts',
        );
        const at = new Date('2026-11-18T12:00:00.000Z');
        const scheduleReads = new JobScheduleReads(database, () => at);
        const outsider = await principal('11c1-schedules-outsider');
        const active = await typedJob({
          kind: 'device-update',
          type: 'deviceUpdate',
          action: 'annotated-location',
          prefix: 'UPD',
        });
        const own = await newJob({ requestedBy: outsider });
        const paused = await typedJob({
          kind: 'device-update',
          type: 'deviceUpdate',
          action: 'annotated-location',
          prefix: 'UPD',
        });
        const ended = await typedJob({
          kind: 'device-update',
          type: 'deviceUpdate',
          action: 'annotated-location',
          prefix: 'UPD',
        });
        await scheduleInsert(active.jobId, {
          created_by: requester,
          run_time: '09:00',
          timezone: 'America/New_York',
          start_date: '2026-11-01',
        });
        await scheduleInsert(own.jobId, {
          created_by: outsider,
          run_time: '09:00',
          timezone: 'America/New_York',
          start_date: '2026-11-01',
        });
        await scheduleInsert(paused.jobId, {
          created_by: requester,
          run_time: '10:00',
          timezone: 'America/New_York',
          start_date: '2026-11-01',
        });
        await scheduleInsert(ended.jobId, {
          created_by: requester,
          run_time: '09:00',
          timezone: 'America/New_York',
          start_date: '2020-01-01',
          end_date: '2020-01-02',
        });
        const pausedAnswer = await call(
          'SELECT cc.set_job_schedule_enabled($1,$2,$3,$4,$5,$6) AS result',
          [requester, 1, customerId, paused.displayId, false, randomUUID()],
        );
        assert.equal(pausedAnswer.schedule.enabled, false);
        const pausedRow = await adminRow(
          `SELECT s.paused_by, s.paused_at FROM cc.job_schedules s
           JOIN cc.jobs j ON j.job_id=s.job_id WHERE j.display_id=$1`,
          [paused.displayId],
        );
        assert.equal(pausedRow.paused_by, requester);
        assert.ok(pausedRow.paused_at instanceof Date);
        const fullHolder = await principal('11c1-schedules-full');
        await grantAt(fullHolder, 'jobs:read', platformScope);
        const fullSession = readerOf(fullHolder, [
          { action: 'jobs:read', scope: platformScope },
        ]);
        const seededAnswer = await call(
          'SELECT cc.ensure_system_schedules(NULL) AS result',
        );
        for (const entry of seededAnswer.created) jobs.push(entry.jobId);
        const systemIds = (
          await admin(
            `SELECT cc.job_display_id('SCH',s.display_number) AS display_id
             FROM cc.job_schedules s WHERE s.system ORDER BY s.display_number`,
          )
        ).map((row) => row.display_id);
        assert.ok(systemIds.length >= 1, 'the seed wrote system schedules');
        const full = await scheduleReads.list(fullSession, customerId, {});
        const fullIds = full.schedules.map((entry) => entry.displayId);
        const ownId = full.schedules.find(
          (entry) => entry.job.displayId === own.displayId,
        )?.displayId;
        assert.ok(ownId, "a full holder sees another person's schedule");
        for (const id of systemIds)
          assert.ok(
            fullIds.includes(id),
            'a full holder sees system schedules',
          );
        const outsiderPage = await scheduleReads.list(
          readerOf(outsider),
          customerId,
          {},
        );
        assert.deepEqual(
          outsiderPage.schedules.map((entry) => entry.job.displayId),
          [own.displayId],
          'a person without job grants sees own schedules only',
        );
        const requesterPage = await scheduleReads.list(
          readerOf(requester),
          customerId,
          {},
        );
        assert.ok(
          !requesterPage.schedules.some(
            (entry) => entry.job.displayId === own.displayId,
          ),
        );
        const mine = new Map(
          requesterPage.schedules
            .filter((entry) =>
              [active.displayId, paused.displayId, ended.displayId].includes(
                entry.job.displayId,
              ),
            )
            .map((entry) => [entry.job.displayId, entry]),
        );
        assert.equal(mine.get(active.displayId).status, 'active');
        assert.equal(
          mine.get(active.displayId).nextRunAt,
          '2026-11-18T14:00:00.000Z',
        );
        assert.match(mine.get(active.displayId).displayId, /^SCH-\d{3,}$/);
        assert.equal(mine.get(active.displayId).lastRun, null);
        assert.equal(
          mine.get(active.displayId).job.displayId,
          active.displayId,
        );
        assert.equal(
          mine.get(active.displayId).job.action,
          'update-device-annotations',
        );
        assert.equal(mine.get(paused.displayId).status, 'paused');
        assert.equal(mine.get(paused.displayId).nextRunAt, null);
        assert.equal(mine.get(paused.displayId).pausedBy.id, requester);
        assert.ok(mine.get(paused.displayId).pausedAt);
        assert.equal(mine.get(ended.displayId).status, 'ended');
        assert.equal(mine.get(ended.displayId).nextRunAt, null);
        const pausedOnly = await scheduleReads.list(fullSession, customerId, {
          status: ['paused'],
        });
        assert.ok(
          pausedOnly.schedules.every((entry) => entry.status === 'paused'),
        );
        assert.ok(
          pausedOnly.schedules.some(
            (entry) => entry.job.displayId === paused.displayId,
          ),
        );
        assert.ok(
          !pausedOnly.schedules.some(
            (entry) => entry.job.displayId === active.displayId,
          ),
        );
        const firstPage = await scheduleReads.list(fullSession, customerId, {
          limit: 2,
        });
        assert.equal(firstPage.schedules.length, 2);
        assert.ok(firstPage.nextCursor);
        const secondPage = await scheduleReads.list(fullSession, customerId, {
          limit: 2,
          cursor: firstPage.nextCursor,
        });
        assert.equal(secondPage.matching, firstPage.matching);
        assert.ok(secondPage.schedules.length > 0);
      },
    );

    await check(
      '076 R1: a committed cancel request stops the send admission and writes no start record',
      async () => {
        const jobId = await makeJob();
        const execution = await createExecution(jobId, {
          steps: ['updateApiData'],
        });
        const executionId = execution.executionId;
        await startStep(executionId, 'updateApiData', [2]);
        const displayId = (
          await adminRow('SELECT display_id FROM cc.jobs WHERE job_id=$1', [
            jobId,
          ])
        ).display_id;
        const version = (
          await adminRow(
            'SELECT permission_version FROM cc.application_principals WHERE id=$1',
            [requester],
          )
        ).permission_version;
        const cancelled = await call(
          'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
          [requester, version, customerId, displayId, randomUUID()],
        );
        assert.equal(cancelled.outcome, 'requested');
        const claimed = await claimBatch(executionId, 'updateApiData', 0, 0);
        assert.equal(claimed.outcome, 'running');
        assert.equal(claimed.cancelRequested, true);
        const refused = await call(
          'SELECT cc.begin_job_execution_send($1,$2,$3,$4,$5) AS result',
          [customerId, executionId, 'updateApiData', 0, 0],
        );
        assert.deepEqual(refused, {
          outcome: 'cancelled',
          cancelRequested: true,
        });
        const repeated = await call(
          'SELECT cc.begin_job_execution_send($1,$2,$3,$4,$5) AS result',
          [customerId, executionId, 'updateApiData', 0, 0],
        );
        assert.deepEqual(repeated, {
          outcome: 'cancelled',
          cancelRequested: true,
        });
        const row = await adminRow(
          `SELECT send_count, send_started_at FROM cc.job_execution_batches
           WHERE execution_id=$1 AND step_name=$2 AND batch=$3`,
          [executionId, 'updateApiData', 0],
        );
        assert.equal(row.send_count, 0);
        assert.equal(row.send_started_at, null);
        const otherRole = await adminRow(
          `SELECT has_function_privilege('cc-kestra',$1,'EXECUTE') AS granted`,
          ['cc.begin_job_execution_send(text,uuid,text,integer,integer)'],
        );
        assert.equal(
          otherRole.granted,
          false,
          'another role is refused the send admission',
        );
      },
    );

    await check(
      '076 R1: a send admission records one operation start for each admitted send',
      async () => {
        const jobId = await makeJob();
        const execution = await createExecution(jobId, {
          steps: ['updateApiData'],
        });
        const executionId = execution.executionId;
        await startStep(executionId, 'updateApiData', [2]);
        const claimed = await claimBatch(executionId, 'updateApiData', 0, 0);
        assert.equal(claimed.outcome, 'running');
        const first = await call(
          'SELECT cc.begin_job_execution_send($1,$2,$3,$4,$5) AS result',
          [customerId, executionId, 'updateApiData', 0, 0],
        );
        assert.deepEqual(first, {
          outcome: 'started',
          cancelRequested: false,
          sendCount: 1,
        });
        const second = await call(
          'SELECT cc.begin_job_execution_send($1,$2,$3,$4,$5) AS result',
          [customerId, executionId, 'updateApiData', 0, 0],
        );
        assert.deepEqual(second, {
          outcome: 'started',
          cancelRequested: false,
          sendCount: 2,
        });
        const started = await adminRow(
          `SELECT send_count, send_started_at FROM cc.job_execution_batches
           WHERE execution_id=$1 AND step_name=$2 AND batch=$3`,
          [executionId, 'updateApiData', 0],
        );
        assert.equal(started.send_count, 2);
        assert.ok(started.send_started_at);
        const displayId = (
          await adminRow('SELECT display_id FROM cc.jobs WHERE job_id=$1', [
            jobId,
          ])
        ).display_id;
        const version = (
          await adminRow(
            'SELECT permission_version FROM cc.application_principals WHERE id=$1',
            [requester],
          )
        ).permission_version;
        const cancelled = await call(
          'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
          [requester, version, customerId, displayId, randomUUID()],
        );
        assert.equal(cancelled.outcome, 'requested');
        const refused = await call(
          'SELECT cc.begin_job_execution_send($1,$2,$3,$4,$5) AS result',
          [customerId, executionId, 'updateApiData', 0, 0],
        );
        assert.deepEqual(refused, {
          outcome: 'cancelled',
          cancelRequested: true,
        });
        const after = await adminRow(
          `SELECT send_count, send_started_at FROM cc.job_execution_batches
           WHERE execution_id=$1 AND step_name=$2 AND batch=$3`,
          [executionId, 'updateApiData', 0],
        );
        assert.equal(after.send_count, 2);
        assert.equal(
          after.send_started_at.getTime(),
          started.send_started_at.getTime(),
        );
      },
    );

    await check(
      '076 R1: a cancel request during journal preparation waits on the send transaction lock',
      async () => {
        const jobId = await makeJob();
        const execution = await createExecution(jobId, {
          steps: ['updateApiData'],
        });
        const executionId = execution.executionId;
        await startStep(executionId, 'updateApiData', [2]);
        const displayId = (
          await adminRow('SELECT display_id FROM cc.jobs WHERE job_id=$1', [
            jobId,
          ])
        ).display_id;
        const version = (
          await adminRow(
            'SELECT permission_version FROM cc.application_principals WHERE id=$1',
            [requester],
          )
        ).permission_version;
        let holder = null;
        let canceller = null;
        let pending = null;
        let committed = false;
        const closeClient = async (client) => {
          if (!client) return;
          await client.query('ROLLBACK').catch(() => undefined);
          if (close) await close(client).catch(() => undefined);
          else await client.end().catch(() => undefined);
        };
        try {
          holder = await connect('cc-app', 'cc-app');
          canceller = await connect('cc-app', 'cc-app');
          // Read both process IDs before either transaction waits (postgres suite probe rule).
          const holderPid = Number(
            (await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid,
          );
          const cancelPid = Number(
            (await canceller.query('SELECT pg_backend_pid() AS pid')).rows[0]
              .pid,
          );
          await holder.query('BEGIN');
          const claim = await holder
            .query(
              'SELECT cc.claim_job_execution_batch($1,$2,$3,$4,$5) AS result',
              [customerId, executionId, 'updateApiData', 0, 0],
            )
            .then((answer) => answer.rows[0].result);
          assert.equal(claim.outcome, 'running');
          const events = ['claim'];
          // The worker awaits its journal preparation here while the claim transaction and its
          // row locks stay open. The cancel request arrives during that await.
          pending = canceller.query(
            'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
            [requester, version, customerId, displayId, randomUUID()],
          );
          let blocked = false;
          for (let round = 0; round < 200; round += 1) {
            const held = (
              await adminRow(
                'SELECT pg_blocking_pids($1::int) && $2::int[] AS held',
                [cancelPid, [holderPid]],
              )
            ).held;
            if (held === true) {
              blocked = true;
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          assert.equal(
            blocked,
            true,
            'the cancel request waited on the send transaction lock',
          );
          events.push('cancel-waited');
          // The send admission runs in the same transaction, after preparation and before
          // dispatch. The waiting cancel request has not recorded its cancel.
          const admission = await holder
            .query(
              'SELECT cc.begin_job_execution_send($1,$2,$3,$4,$5) AS result',
              [customerId, executionId, 'updateApiData', 0, 0],
            )
            .then((answer) => answer.rows[0].result);
          assert.deepEqual(admission, {
            outcome: 'started',
            cancelRequested: false,
            sendCount: 1,
          });
          events.push('admitted');
          await holder.query('COMMIT');
          committed = true;
          events.push('commit');
          const cancelled = await pending;
          pending = null;
          events.push('cancel-committed');
          assert.equal(cancelled.rows[0].result.outcome, 'requested');
          assert.deepEqual(events, [
            'claim',
            'cancel-waited',
            'admitted',
            'commit',
            'cancel-committed',
          ]);
          const row = await adminRow(
            `SELECT b.send_count, b.send_started_at, e.cancel_requested_at
             FROM cc.job_execution_batches b
             JOIN cc.job_executions e ON e.execution_id=b.execution_id
             WHERE b.execution_id=$1 AND b.step_name=$2 AND b.batch=$3`,
            [executionId, 'updateApiData', 0],
          );
          assert.equal(row.send_count, 1);
          assert.ok(row.send_started_at);
          assert.ok(row.cancel_requested_at);
          assert.ok(
            row.send_started_at.getTime() <= row.cancel_requested_at.getTime(),
          );
          // The admitted operation keeps its start record; a later send refuses.
          const refused = await call(
            'SELECT cc.begin_job_execution_send($1,$2,$3,$4,$5) AS result',
            [customerId, executionId, 'updateApiData', 0, 0],
          );
          assert.deepEqual(refused, {
            outcome: 'cancelled',
            cancelRequested: true,
          });
          const after = await adminRow(
            `SELECT send_count FROM cc.job_execution_batches
             WHERE execution_id=$1 AND step_name=$2 AND batch=$3`,
            [executionId, 'updateApiData', 0],
          );
          assert.equal(after.send_count, 1);
        } finally {
          // Release the holder lock before awaiting a cancel request that waits on it.
          if (holder && !committed)
            await holder.query('ROLLBACK').catch(() => undefined);
          if (pending) await pending.catch(() => undefined);
          await closeClient(holder);
          await closeClient(canceller);
        }
      },
    );

    if (failures.length > 0) {
      process.stderr.write(
        `job executions: ${failures.length} failing checks: ${failures.join(', ')}\n`,
      );
      // The registered lane collects results and prints them; it does not inspect them. A failing
      // check must fail this suite after cleanup, or the lane reports success over a red check.
      throw new Error(
        `job executions: ${failures.length} failing checks: ${failures.join(', ')}`,
      );
    }
    return results;
  } finally {
    await clean();
    if (artifactsRoot)
      await rm(artifactsRoot, { recursive: true, force: true }).catch(
        () => undefined,
      );
    if (seeded.connection) {
      await admin('DELETE FROM cc.google_connection WHERE customer_id=$1', [
        connection,
      ]).catch(() => undefined);
      await admin('DELETE FROM cc.google_credentials WHERE id=$1', [
        seeded.credential,
      ]).catch(() => undefined);
    } else if (connectionState?.active !== true) {
      await admin(
        'UPDATE cc.google_connection SET active=false WHERE singleton',
      ).catch(() => undefined);
    }
    for (const id of principals.splice(0).reverse()) {
      await admin('DELETE FROM cc.application_grants WHERE principal_id=$1', [
        id,
      ]).catch(() => undefined);
      // Audit card 3: security events stay, and so do the principals they name (eng-lead ruling
      // P4).
      await admin(
        `DELETE FROM cc.application_principals p
          WHERE p.id=$1 AND NOT EXISTS (
            SELECT 1 FROM cc.security_events e
              WHERE e.actor_id=p.id OR e.target_id=p.id)`,
        [id],
      ).catch(() => undefined);
    }
    if (failures.length > 0)
      process.stderr.write(
        `job executions: ${failures.length} failing checks\n`,
      );
  }
}
