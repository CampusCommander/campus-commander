import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// The dispatcher checks of card B4: the reservation record of addendum section 4.2, the recovery
// rows of section 4.3, the closing write checks of section 6.5, and the function grants of the
// application role. Every check reports its own name, like the other integration files.
export async function qualifyJobBatchDispatch({
  runtime,
  migrator,
  connect,
  password,
}) {
  const [connection] = (
    await migrator.query(
      'SELECT customer_id,generation,active FROM cc.google_connection',
    )
  ).rows;
  const customer = connection.customer_id;
  const generation = connection.generation;
  const wasActive = connection.active;
  if (wasActive !== true)
    await migrator.query('UPDATE cc.google_connection SET active=true');
  const results = [];
  const failures = [];
  const jobs = [];
  const previews = [];
  const artifacts = [];
  const principals = [];
  const admin = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows);
  const adminRow = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows[0]);
  const result = (text, values = []) =>
    runtime.query(text, values).then((answer) => answer.rows[0].result);
  const check = async (name, body) => {
    const jobMark = jobs.length;
    const previewMark = previews.length;
    const artifactMark = artifacts.length;
    const principalMark = principals.length;
    try {
      await body();
      results.push(`${name}: pass`);
    } catch (error) {
      failures.push(name);
      results.push(`${name}: FAIL ${error.message}`);
    }
    for (const jobId of jobs.splice(jobMark))
      await migrator
        .query('DELETE FROM cc.jobs WHERE job_id=$1', [jobId])
        .catch(() => undefined);
    for (const previewId of previews.splice(previewMark))
      await migrator
        .query('DELETE FROM cc.device_update_previews WHERE preview_id=$1', [
          previewId,
        ])
        .catch(() => undefined);
    for (const id of principals.splice(principalMark)) {
      await migrator
        .query('DELETE FROM cc.application_grants WHERE principal_id=$1', [id])
        .catch(() => undefined);
      await migrator
        .query('DELETE FROM cc.application_principals WHERE id=$1', [id])
        .catch(() => undefined);
    }
    for (const id of artifacts.splice(artifactMark))
      await migrator
        .query('DELETE FROM cc.artifacts WHERE id=$1', [id])
        .catch(() => undefined);
    process.stderr.write(`check ${results.at(-1)}\n`);
  };
  /** One staged file. The schema accepts a staging row without a digest or a size. */
  const makeArtifact = async () => {
    const id = `batch-dispatch-${randomUUID()}`;
    await admin(
      `INSERT INTO cc.artifacts(id,backend,locator,schema_version,attempt_id)
        VALUES($1,'s3',gen_random_uuid()::text,1,$2)`,
      [id, randomUUID()],
    );
    artifacts.push(id);
    return id;
  };
  const makePrincipal = async () => {
    const id = randomUUID();
    await admin(
      `INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled)
        VALUES($1,'job-batch-dispatch',$2,$2,true)`,
      [id, `${randomUUID()}@example.org`],
    );
    principals.push(id);
    return id;
  };
  const prefix = {
    'inventory-refresh': ['REF', 'cc.job_number_ref'],
    'device-update': ['UPD', 'cc.job_number_upd'],
  };
  /**
   * A pipeline job with its pending batches. Tests insert pipeline jobs directly. A device write
   * job also gets the frozen preview and detail row that the old recovery reads.
   */
  const makeJob = async ({
    kind = 'inventory-refresh',
    status = 'running',
    batches = 2,
    itemCount = 4,
    cancel = false,
    failure = null,
    pipeline = true,
    targetCount,
  } = {}) => {
    const jobId = randomUUID();
    const [label, sequence] = prefix[kind];
    const total = targetCount ?? batches * itemCount;
    await admin(
      `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,requested_by,
        generation,target_count,correlation_id,batch_size,batch_count,failure,
        cancel_requested_at,cancel_requested_by)
      VALUES($1,cc.job_display_id($2,nextval($3)),$4,$5,'devices',$6,$7,$8,$9,$10,$11,$12,$13,
        CASE WHEN $14 THEN clock_timestamp() ELSE NULL END,
        CASE WHEN $14 THEN $7::uuid ELSE NULL END)`,
      [
        jobId,
        label,
        sequence,
        customer,
        kind,
        status,
        actor,
        generation,
        total,
        randomUUID(),
        itemCount,
        pipeline ? batches : null,
        failure,
        cancel,
      ],
    );
    if (kind === 'device-update' && batches > 0) {
      const previewId = randomUUID();
      await admin(
        `INSERT INTO cc.device_update_previews(preview_id,display_id,customer_id,created_by,
          permission_version,generation,action,action_version,selected,eligible,unchanged,excluded,
          manifest_digest,expires_at)
        VALUES($1,cc.job_display_id('PV',nextval('cc.preview_number_pv')),$2,$3,1,$4,
          'annotated-location',1,0,0,0,0,'manifest-digest',clock_timestamp()+interval '1 hour')`,
        [previewId, customer, actor, generation],
      );
      previews.push(previewId);
      await admin(
        `INSERT INTO cc.device_update_jobs(job_id,preview_id,action,confirmed_by,
          confirmer_permission_version,delegated_subject,batch_size,batch_count)
        VALUES($1,$2,'annotated-location',$3,1,'admin@example.org',$4,$5)`,
        [jobId, previewId, actor, itemCount, batches],
      );
    }
    for (let index = 0; index < batches; index += 1) {
      const input = await makeArtifact();
      await admin(
        `INSERT INTO cc.job_batches(job_id,batch,first_item,item_count,input_artifact_id,status)
          VALUES($1,$2,$3,$4,$5,'pending')`,
        [jobId, index, index * itemCount + 1, itemCount, input],
      );
    }
    jobs.push(jobId);
    return jobId;
  };
  const batchRow = (jobId, batch) =>
    adminRow('SELECT * FROM cc.job_batches WHERE job_id=$1 AND batch=$2', [
      jobId,
      batch,
    ]);
  const jobRow = (jobId) =>
    adminRow(
      `SELECT status,finished_at,started_at,succeeded,failed,unknown,skipped,cancelled,expired,failure
        FROM cc.jobs WHERE job_id=$1`,
      [jobId],
    );
  const batchSnapshot = (jobId, batch) =>
    adminRow(
      'SELECT to_jsonb(b) AS row FROM cc.job_batches b WHERE b.job_id=$1 AND b.batch=$2',
      [jobId, batch],
    ).then((row) => row.row);
  const jobSnapshot = (jobId) =>
    adminRow('SELECT to_jsonb(j) AS row FROM cc.jobs j WHERE j.job_id=$1', [
      jobId,
    ]).then((row) => row.row);
  const auditRows = async (jobId, role) =>
    (
      await adminRow(
        'SELECT count(*)::integer AS n FROM cc.job_audit_files WHERE job_id=$1 AND role=$2',
        [jobId, role],
      )
    ).n;
  const reserve = (concurrency = 4) =>
    result('SELECT cc.reserve_job_batches($1,$2) AS result', [
      customer,
      concurrency,
    ]);
  const recover = () =>
    result('SELECT cc.recover_job_batches($1) AS result', [customer]);
  const startRecord = (
    jobId,
    batch,
    attempt,
    execution = `execution-${randomUUID()}`,
  ) =>
    result('SELECT cc.record_job_batch_start($1,$2,$3,$4,$5) AS result', [
      customer,
      jobId,
      batch,
      attempt,
      execution,
    ]);
  const claim = (jobId, batch, attempt) =>
    result('SELECT cc.claim_job_batch($1,$2,$3,$4,$5) AS result', [
      customer,
      jobId,
      batch,
      attempt,
      `claim-execution-${randomUUID()}`,
    ]);
  const closeBatch = (
    jobId,
    batch,
    version,
    artifactId,
    counts,
    nextPollAt = null,
  ) =>
    result(
      `SELECT cc.close_job_batch($1,$2,$3,$4,$5,$6,$7::timestamptz) AS result`,
      [
        customer,
        jobId,
        batch,
        version,
        artifactId,
        JSON.stringify(counts),
        nextPollAt,
      ],
    );
  const counts = (overrides = {}) => ({
    succeeded: 0,
    failed: 0,
    unknown: 0,
    skipped: 0,
    cancelled: 0,
    expired: 0,
    issued: 0,
    ...overrides,
  });
  const expireStart = (jobId, batch) =>
    admin(
      `UPDATE cc.job_batches SET start_deadline_at=clock_timestamp()-interval '1 second'
        WHERE job_id=$1 AND batch=$2`,
      [jobId, batch],
    );
  const expireLease = (jobId, batch, seconds = 31) =>
    admin(
      `UPDATE cc.job_batches SET lease_expires_at=clock_timestamp()-($3||' seconds')::interval
        WHERE job_id=$1 AND batch=$2`,
      [jobId, batch, String(seconds)],
    );
  const actor = await makePrincipal();
  try {
    await check(
      'one pass reserves the free slots across the running jobs and records each start',
      async () => {
        const first = await makeJob({ batches: 3, itemCount: 2 });
        const second = await makeJob({ batches: 3, itemCount: 2 });
        const reserved = await reserve(4);
        assert.equal(reserved.length, 4);
        assert.equal(
          reserved.filter((one) => one.jobId === first).length,
          2,
          'The first job takes two slots.',
        );
        assert.equal(
          reserved.filter((one) => one.jobId === second).length,
          2,
          'The second job takes two slots.',
        );
        // A new job rotates first, because it holds no active batch (section 4.2 step 2).
        assert.deepEqual(
          reserved.map((one) => (one.jobId === first ? 'first' : 'second')),
          ['first', 'second', 'first', 'second'],
        );
        const now = await adminRow(
          'SELECT clock_timestamp()::text AS now, (SELECT b.start_deadline_at FROM cc.job_batches b WHERE b.job_id=$1 AND b.batch=0)::text AS deadline',
          [first],
        );
        assert.equal(
          reserved.every((one) => one.attemptCount === 1),
          true,
        );
        const deadline = await adminRow(
          `SELECT b.start_deadline_at > clock_timestamp()+interval '119 seconds' AND
            b.start_deadline_at <= clock_timestamp()+interval '121 seconds' AS ok
            FROM cc.job_batches b WHERE b.job_id=$1 AND b.batch=$2`,
          [first, reserved[0].batch],
        );
        assert.equal(
          deadline.ok,
          true,
          `The deadline is 120 seconds ahead: ${now.deadline}`,
        );
        for (const [index, one] of reserved.entries())
          assert.equal(
            await startRecord(
              one.jobId,
              one.batch,
              one.attemptId,
              `execution-${index}`,
            ),
            true,
          );
        for (const one of reserved) {
          const row = await batchRow(one.jobId, one.batch);
          assert.equal(row.status, 'starting');
          assert.match(row.execution_id, /^execution-[0-9]+$/);
        }
        // A late record of a replaced attempt changes nothing and answers false.
        const [one] = reserved;
        const before = await batchRow(one.jobId, one.batch);
        assert.equal(
          await startRecord(
            one.jobId,
            one.batch,
            randomUUID(),
            'late-execution',
          ),
          false,
        );
        const after = await batchRow(one.jobId, one.batch);
        assert.equal(after.execution_id, before.execution_id);
        assert.equal(
          after.changed_at.toISOString(),
          before.changed_at.toISOString(),
        );
      },
    );

    await check(
      'the start deadline returns a batch to pending and ends it after three attempts',
      async () => {
        const jobId = await makeJob({ batches: 1, itemCount: 4 });
        const [first] = await reserve(1);
        assert.equal(await startRecord(jobId, 0, first.attemptId), true);
        await expireStart(jobId, 0);
        assert.deepEqual(await recover(), []);
        let row = await batchRow(jobId, 0);
        assert.equal(row.status, 'pending');
        assert.equal(row.attempt_id, null);
        assert.equal(row.execution_id, null);
        assert.equal(row.start_deadline_at, null);
        assert.equal(row.lease_expires_at, null);
        assert.equal(row.attempt_count, 1, 'The attempt count stays.');
        assert.equal(row.result_version, 0);
        // Attempt 2.
        const [second] = await reserve(1);
        assert.notEqual(second.attemptId, first.attemptId);
        assert.equal(second.attemptCount, 2);
        await startRecord(jobId, 0, second.attemptId);
        await expireStart(jobId, 0);
        await recover();
        assert.equal((await batchRow(jobId, 0)).status, 'pending');
        // Attempt 3 ends the batch.
        const [third] = await reserve(1);
        assert.equal(third.attemptCount, 3);
        await startRecord(jobId, 0, third.attemptId);
        await expireStart(jobId, 0);
        assert.deepEqual(await recover(), []);
        row = await batchRow(jobId, 0);
        assert.equal(row.status, 'skipped');
        assert.equal(row.close_reason, 'orchestration-unavailable');
        assert.equal(row.skipped, 4);
        assert.equal(row.attempt_id, null);
        assert.equal(row.settled_at === null, false);
        const job = await jobRow(jobId);
        assert.equal(job.status, 'failed');
        assert.equal(job.skipped, 4);
        assert.equal(job.finished_at === null, false);
        // The fan-in recorded the status change.
        const published = await adminRow(
          'SELECT count(*)::integer AS n FROM cc.job_publications WHERE job_id=$1 AND status_changed',
          [jobId],
        );
        assert.ok(published.n >= 1);
        // A late claim of the ended attempt answers superseded.
        assert.equal(
          (await claim(jobId, 0, third.attemptId)).outcome,
          'superseded',
        );
      },
    );

    await check(
      'a lease inside the grace changes nothing, and a lost lease returns to pending',
      async () => {
        const jobId = await makeJob({ batches: 1, itemCount: 4 });
        const [reserved] = await reserve(1);
        const claimed = await claim(jobId, 0, reserved.attemptId);
        assert.equal(claimed.outcome, 'claimed');
        await expireLease(jobId, 0, 10);
        const inside = await batchSnapshot(jobId, 0);
        assert.deepEqual(await recover(), []);
        assert.deepEqual(
          await batchSnapshot(jobId, 0),
          inside,
          'A lease younger than 30 seconds changes nothing.',
        );
        await expireLease(jobId, 0, 31);
        assert.deepEqual(await recover(), []);
        const row = await batchRow(jobId, 0);
        assert.equal(row.status, 'pending');
        assert.equal(row.attempt_id, null);
        assert.equal(row.execution_id, null);
        assert.equal(row.lease_expires_at, null);
        assert.equal(row.attempt_count, 1);
        assert.equal(
          (await claim(jobId, 0, reserved.attemptId)).outcome,
          'superseded',
          'The old attempt is fenced.',
        );
      },
    );

    await check(
      'a returned batch keeps its result version and counters',
      async () => {
        const jobId = await makeJob({ batches: 1, itemCount: 4 });
        const [reserved] = await reserve(1);
        await claim(jobId, 0, reserved.attemptId);
        const versionArtifact = await makeArtifact();
        await admin(
          `UPDATE cc.job_batches SET result_artifact_id=$2,result_version=2,succeeded=3,
            skipped=1,lease_expires_at=clock_timestamp()-interval '31 seconds'
            WHERE job_id=$1 AND batch=0`,
          [jobId, versionArtifact],
        );
        assert.deepEqual(await recover(), []);
        const row = await batchRow(jobId, 0);
        assert.equal(row.status, 'pending');
        assert.equal(row.result_version, 2);
        assert.equal(row.result_artifact_id, versionArtifact);
        assert.equal(row.succeeded, 3);
        assert.equal(row.skipped, 1);
      },
    );

    await check(
      'a lost lease at three attempts ends the batch skipped with interrupted',
      async () => {
        const jobId = await makeJob({ batches: 1, itemCount: 4 });
        const [reserved] = await reserve(1);
        await claim(jobId, 0, reserved.attemptId);
        await admin(
          `UPDATE cc.job_batches SET attempt_count=3,
            lease_expires_at=clock_timestamp()-interval '31 seconds'
            WHERE job_id=$1 AND batch=0`,
          [jobId],
        );
        assert.deepEqual(await recover(), []);
        const row = await batchRow(jobId, 0);
        assert.equal(row.status, 'skipped');
        assert.equal(row.close_reason, 'interrupted');
        assert.equal(row.skipped, 4);
        assert.equal(row.attempt_id, null);
        const job = await jobRow(jobId);
        assert.equal(job.status, 'failed');
        assert.equal(job.finished_at === null, false);
      },
    );

    await check(
      'a cancel request ends a starting batch as cancelled',
      async () => {
        const jobId = await makeJob({ batches: 1, itemCount: 4, cancel: true });
        const [reserved] = await reserve(1);
        assert.equal(reserved, undefined, 'A cancelled job is never reserved.');
        await admin(
          `UPDATE cc.job_batches SET status='starting',attempt_id=$2,attempt_count=1,
            start_deadline_at=clock_timestamp()-interval '1 second'
            WHERE job_id=$1 AND batch=0`,
          [jobId, randomUUID()],
        );
        assert.deepEqual(await recover(), []);
        const row = await batchRow(jobId, 0);
        assert.equal(row.status, 'cancelled');
        assert.equal(row.close_reason, 'cancelled');
        assert.equal(row.cancelled, 4);
        assert.equal(row.attempt_id, null);
        const job = await jobRow(jobId);
        assert.equal(job.status, 'cancelled');
      },
    );

    await check(
      'a stop ends a starting batch as skipped with the job failure',
      async () => {
        const jobId = await makeJob({
          batches: 1,
          itemCount: 4,
          failure: 'permission-changed',
        });
        await admin(
          `UPDATE cc.job_batches SET status='starting',attempt_id=$2,attempt_count=1,
            start_deadline_at=clock_timestamp()-interval '1 second'
            WHERE job_id=$1 AND batch=0`,
          [jobId, randomUUID()],
        );
        assert.deepEqual(await recover(), []);
        const row = await batchRow(jobId, 0);
        assert.equal(row.status, 'skipped');
        assert.equal(row.close_reason, 'permission-changed');
        assert.equal(row.skipped, 4);
        const job = await jobRow(jobId);
        assert.equal(job.status, 'failed');
        assert.equal(job.failure, 'permission-changed');
      },
    );

    await check(
      'a versioned batch that ends gets a closing write mark and the list carries it',
      async () => {
        const jobId = await makeJob({ batches: 1, itemCount: 4 });
        const [reserved] = await reserve(1);
        await claim(jobId, 0, reserved.attemptId);
        const versionArtifact = await makeArtifact();
        await admin(
          `UPDATE cc.job_batches SET result_artifact_id=$2,result_version=1,attempt_count=3,
            lease_expires_at=clock_timestamp()-interval '31 seconds'
            WHERE job_id=$1 AND batch=0`,
          [jobId, versionArtifact],
        );
        const closing = await recover();
        const row = await batchRow(jobId, 0);
        assert.equal(
          row.status,
          'running',
          'The closing write ends the batch.',
        );
        assert.equal(row.close_reason, 'interrupted');
        assert.equal(row.attempt_id, null);
        assert.equal(row.lease_expires_at, null);
        assert.equal(row.result_version, 1);
        assert.equal(row.result_artifact_id, versionArtifact);
        assert.equal(closing.length, 1);
        assert.deepEqual(closing[0], {
          customerId: customer,
          jobId,
          displayId: closing[0].displayId,
          kind: 'inventory-refresh',
          batch: 0,
          itemCount: 4,
          closeReason: 'interrupted',
          inputArtifactId: reserved.inputArtifactId,
          resultArtifactId: versionArtifact,
          resultVersion: 1,
        });
        assert.equal((await jobRow(jobId)).status, 'running');
      },
    );

    await check(
      'a running batch with a cancel request ends cancelled without a version',
      async () => {
        const jobId = await makeJob({ batches: 1, itemCount: 4 });
        const [reserved] = await reserve(1);
        assert.equal(
          (await claim(jobId, 0, reserved.attemptId)).outcome,
          'claimed',
        );
        await admin(
          `UPDATE cc.jobs SET cancel_requested_at=clock_timestamp(),
            cancel_requested_by=$2 WHERE job_id=$1`,
          [jobId, actor],
        );
        await expireLease(jobId, 0, 31);
        assert.deepEqual(await recover(), [], 'The batch holds no version.');
        const row = await batchRow(jobId, 0);
        assert.equal(row.status, 'cancelled');
        assert.equal(row.close_reason, 'cancelled');
        assert.equal(row.cancelled, 4);
        assert.equal(row.skipped, 0);
        assert.equal(row.succeeded, 0);
        assert.equal(row.attempt_id, null);
        assert.equal(row.execution_id, null);
        assert.equal(row.lease_expires_at, null);
        assert.equal(row.start_deadline_at, null);
        assert.equal(row.settled_at === null, false);
        assert.equal(row.result_version, 0);
        const job = await jobRow(jobId);
        assert.equal(job.status, 'cancelled');
        assert.equal(
          job.cancelled,
          4,
          'The fan-in refreshed the job counters.',
        );
        assert.equal(job.finished_at === null, false);
        assert.equal(
          (await claim(jobId, 0, reserved.attemptId)).outcome,
          'superseded',
          'The cleared attempt is fenced.',
        );
      },
    );

    await check(
      'a running batch with a stop ends skipped with the stop reason',
      async () => {
        const jobId = await makeJob({ batches: 1, itemCount: 4 });
        const [reserved] = await reserve(1);
        assert.equal(
          (await claim(jobId, 0, reserved.attemptId)).outcome,
          'claimed',
        );
        await admin(
          "UPDATE cc.jobs SET failure='permission-changed' WHERE job_id=$1",
          [jobId],
        );
        await expireLease(jobId, 0, 31);
        assert.deepEqual(await recover(), [], 'The batch holds no version.');
        const row = await batchRow(jobId, 0);
        assert.equal(row.status, 'skipped');
        assert.equal(row.close_reason, 'permission-changed');
        assert.equal(row.skipped, 4);
        assert.equal(row.cancelled, 0);
        assert.equal(row.attempt_id, null);
        assert.equal(row.execution_id, null);
        assert.equal(row.lease_expires_at, null);
        assert.equal(row.start_deadline_at, null);
        assert.equal(row.settled_at === null, false);
        assert.equal(row.result_version, 0);
        const job = await jobRow(jobId);
        assert.equal(job.status, 'failed');
        assert.equal(job.failure, 'permission-changed');
        assert.equal(job.skipped, 4, 'The fan-in refreshed the job counters.');
        assert.equal(job.finished_at === null, false);
        assert.equal(
          (await claim(jobId, 0, reserved.attemptId)).outcome,
          'superseded',
          'The cleared attempt is fenced.',
        );
      },
    );

    await check(
      'a versioned starting batch at the attempt limit gets an interrupted closing mark',
      async () => {
        const jobId = await makeJob({ batches: 1, itemCount: 4 });
        const [reserved] = await reserve(1);
        assert.equal(await startRecord(jobId, 0, reserved.attemptId), true);
        const versionArtifact = await makeArtifact();
        await admin(
          `UPDATE cc.job_batches SET result_artifact_id=$2,result_version=1,attempt_count=3,
            succeeded=3,skipped=1,start_deadline_at=clock_timestamp()-interval '1 second'
            WHERE job_id=$1 AND batch=0`,
          [jobId, versionArtifact],
        );
        const closing = await recover();
        const row = await batchRow(jobId, 0);
        assert.equal(
          row.status,
          'starting',
          'The closing write ends the batch.',
        );
        assert.equal(row.close_reason, 'interrupted');
        assert.equal(row.attempt_id, null);
        assert.equal(row.execution_id, null);
        assert.equal(row.start_deadline_at, null);
        assert.equal(row.lease_expires_at, null);
        assert.equal(row.settled_at, null);
        assert.equal(row.result_version, 1, 'The mark keeps the version.');
        assert.equal(row.result_artifact_id, versionArtifact);
        assert.equal(row.succeeded, 3, 'The mark keeps the counters.');
        assert.equal(row.skipped, 1);
        assert.equal(closing.length, 1);
        assert.equal(closing[0].jobId, jobId);
        assert.equal(closing[0].batch, 0);
        assert.equal(closing[0].closeReason, 'interrupted');
        assert.equal(closing[0].resultVersion, 1);
        assert.equal(closing[0].resultArtifactId, versionArtifact);
        assert.equal(closing[0].inputArtifactId, reserved.inputArtifactId);
        const job = await jobRow(jobId);
        assert.equal(job.status, 'running', 'The open batch keeps the job.');
        assert.equal(
          job.succeeded,
          3,
          'The fan-in refreshed the job counters.',
        );
        assert.equal(job.skipped, 1);
        assert.equal(
          (await claim(jobId, 0, reserved.attemptId)).outcome,
          'superseded',
          'The cleared attempt is fenced.',
        );
      },
    );

    await check(
      'the closing write settles a batch and waits for its issued commands',
      async () => {
        const jobId = await makeJob({ batches: 1, itemCount: 4 });
        const versionArtifact = await makeArtifact();
        await admin(
          `UPDATE cc.job_batches SET status='running',attempt_id=$2,attempt_count=2,
            result_artifact_id=$3,result_version=1,close_reason='interrupted'
            WHERE job_id=$1 AND batch=0`,
          [jobId, randomUUID(), versionArtifact],
        );
        const auditBefore = await auditRows(jobId, 'batch-result');
        const finalArtifact = await makeArtifact();
        const nextPollAt = await adminRow(
          "SELECT (clock_timestamp()+interval '15 seconds')::text AS at",
        );
        const answer = await closeBatch(
          jobId,
          0,
          2,
          finalArtifact,
          counts({ skipped: 2, issued: 2 }),
          nextPollAt.at,
        );
        assert.equal(answer.outcome, 'closed');
        assert.equal(answer.batchStatus, 'awaiting-devices');
        const row = await batchRow(jobId, 0);
        assert.equal(row.status, 'awaiting-devices');
        assert.equal(row.result_version, 2);
        assert.equal(row.result_artifact_id, finalArtifact);
        assert.equal(row.issued, 2);
        assert.equal(row.skipped, 2);
        assert.equal(row.attempt_id, null);
        assert.equal(row.settled_at, null);
        assert.equal(row.next_poll_at === null, false);
        assert.equal(await auditRows(jobId, 'batch-result'), auditBefore + 1);
        const job = await jobRow(jobId);
        assert.equal(job.status, 'awaiting-devices');
        assert.equal(job.finished_at, null);
        assert.equal(job.skipped, 2);
        // The batch no longer holds the closing write, so a second close is superseded.
        assert.equal(
          (
            await closeBatch(
              jobId,
              0,
              3,
              finalArtifact,
              counts({ skipped: 2, issued: 2 }),
              nextPollAt.at,
            )
          ).reason,
          'superseded',
        );
        // A settled batch leaves no poll schedule and derives the job status.
        await admin(
          `UPDATE cc.job_batches SET status='running',close_reason='interrupted' WHERE
            job_id=$1 AND batch=0`,
          [jobId],
        );
        const settledArtifact = await makeArtifact();
        const settled = await closeBatch(
          jobId,
          0,
          3,
          settledArtifact,
          counts({ skipped: 4 }),
        );
        assert.equal(settled.outcome, 'closed');
        assert.equal(settled.batchStatus, 'settled');
        const settledRow = await batchRow(jobId, 0);
        assert.equal(settledRow.status, 'settled');
        assert.equal(settledRow.settled_at === null, false);
        assert.equal(settledRow.next_poll_at, null);
        const settledJob = await jobRow(jobId);
        assert.equal(settledJob.status, 'failed');
        assert.equal(settledJob.finished_at === null, false);
      },
    );

    await check('a refused close changes nothing', async () => {
      const jobId = await makeJob({ batches: 1, itemCount: 4 });
      const versionArtifact = await makeArtifact();
      await admin(
        `UPDATE cc.job_batches SET status='running',attempt_id=$2,attempt_count=1,
            lease_expires_at=clock_timestamp()+interval '60 seconds',
            result_artifact_id=$3,result_version=1,close_reason='interrupted'
            WHERE job_id=$1 AND batch=0`,
        [jobId, randomUUID(), versionArtifact],
      );
      const auditBefore = await auditRows(jobId, 'batch-result');
      const batchBefore = await batchSnapshot(jobId, 0);
      const jobBefore = await jobSnapshot(jobId);
      const nextPollAt = await adminRow(
        "SELECT (clock_timestamp()+interval '15 seconds')::text AS at",
      );
      const attempts = [];
      const leaseAnswer = await closeBatch(
        jobId,
        0,
        2,
        versionArtifact,
        counts({ skipped: 2, issued: 2 }),
        nextPollAt.at,
      );
      assert.equal(leaseAnswer.outcome, 'rejected', 'lease-active');
      assert.equal(leaseAnswer.reason, 'lease-active');
      assert.deepEqual(
        await batchSnapshot(jobId, 0),
        batchBefore,
        'lease-active',
      );
      assert.deepEqual(await jobSnapshot(jobId), jobBefore, 'lease-active');
      assert.equal(
        await auditRows(jobId, 'batch-result'),
        auditBefore,
        'lease-active',
      );
      await admin(
        'UPDATE cc.job_batches SET lease_expires_at=NULL WHERE job_id=$1 AND batch=0',
        [jobId],
      );
      const cleanBatch = await batchSnapshot(jobId, 0);
      const cleanJob = await jobSnapshot(jobId);
      attempts.push(
        [
          'version-conflict',
          () =>
            closeBatch(
              jobId,
              0,
              9,
              versionArtifact,
              counts({ skipped: 2, issued: 2 }),
              nextPollAt.at,
            ),
        ],
        [
          'counts-incomplete',
          () =>
            closeBatch(
              jobId,
              0,
              2,
              versionArtifact,
              counts({ skipped: 1, issued: 2 }),
              nextPollAt.at,
            ),
        ],
      );
      for (const [reason, call] of attempts) {
        const answer = await call();
        assert.equal(answer.outcome, 'rejected', reason);
        assert.equal(answer.reason, reason);
        assert.deepEqual(await batchSnapshot(jobId, 0), cleanBatch, reason);
        assert.deepEqual(await jobSnapshot(jobId), cleanJob, reason);
        assert.equal(
          await auditRows(jobId, 'batch-result'),
          auditBefore,
          reason,
        );
      }
      // A batch without a close reason refuses the write too.
      await admin(
        'UPDATE cc.job_batches SET close_reason=NULL WHERE job_id=$1 AND batch=0',
        [jobId],
      );
      const noReasonBatch = await batchSnapshot(jobId, 0);
      const noReason = await closeBatch(
        jobId,
        0,
        2,
        versionArtifact,
        counts({ skipped: 2, issued: 2 }),
        nextPollAt.at,
      );
      assert.equal(noReason.outcome, 'rejected');
      assert.equal(noReason.reason, 'close-reason-missing');
      assert.deepEqual(await batchSnapshot(jobId, 0), noReasonBatch);
      // Restore the marked row so the cleanup holds a valid open batch.
      await admin(
        "UPDATE cc.job_batches SET close_reason='interrupted' WHERE job_id=$1 AND batch=0",
        [jobId],
      );
      assert.notDeepEqual(batchBefore, cleanBatch);
      assert.deepEqual(jobBefore, cleanJob);
    });

    await check(
      'the closing write list holds the claim marks and skips waiting batches',
      async () => {
        const jobId = await makeJob({ batches: 3, itemCount: 4 });
        const versionArtifact = await makeArtifact();
        // A pending mark like the claim leaves.
        await admin(
          `UPDATE cc.job_batches SET status='pending',result_artifact_id=$2,result_version=1,
            close_reason='cancelled' WHERE job_id=$1 AND batch=0`,
          [jobId, versionArtifact],
        );
        // A pending batch without a claim mark stays out.
        // A waiting batch stays out, even with a close reason.
        await admin(
          `UPDATE cc.job_batches SET status='awaiting-devices',result_artifact_id=$2,
            result_version=1,close_reason='interrupted' WHERE job_id=$1 AND batch=1`,
          [jobId, versionArtifact],
        );
        const closing = await recover();
        assert.equal(closing.length, 1);
        assert.equal(closing[0].batch, 0);
        assert.equal(closing[0].closeReason, 'cancelled');
        assert.equal(closing[0].resultVersion, 1);
        assert.equal(closing[0].resultArtifactId, versionArtifact);
        assert.equal(closing[0].itemCount, 4);
        assert.equal(typeof closing[0].inputArtifactId, 'string');
      },
    );

    await check(
      'a job without a batch count takes no reservation and no recovery change',
      async () => {
        const jobId = await makeJob({
          batches: 0,
          itemCount: 4,
          pipeline: false,
          targetCount: 4,
        });
        const input = await makeArtifact();
        await admin(
          `INSERT INTO cc.job_batches(job_id,batch,first_item,item_count,input_artifact_id,status,
            attempt_id,attempt_count,start_deadline_at)
            VALUES($1,0,1,4,$2,'starting',$3,1,clock_timestamp()-interval '1 second')`,
          [jobId, input, randomUUID()],
        );
        const before = await batchSnapshot(jobId, 0);
        assert.deepEqual(await reserve(4), []);
        assert.deepEqual(await recover(), []);
        assert.deepEqual(await batchSnapshot(jobId, 0), before);
      },
    );

    await check(
      'the old recovery and the old poll start leave a planned job unchanged',
      async () => {
        const jobId = await makeJob({
          kind: 'device-update',
          batches: 2,
          itemCount: 4,
        });
        const jobBefore = await jobSnapshot(jobId);
        const detailBefore = await adminRow(
          'SELECT to_jsonb(u) AS row FROM cc.device_update_jobs u WHERE u.job_id=$1',
          [jobId],
        );
        const batchBefore = await batchSnapshot(jobId, 0);
        await result('SELECT cc.recover_device_update_jobs($1) AS result', [
          customer,
        ]);
        await result('SELECT cc.due_device_command_polls($1) AS result', [
          customer,
        ]);
        assert.deepEqual(await jobSnapshot(jobId), jobBefore);
        assert.deepEqual(
          await adminRow(
            'SELECT to_jsonb(u) AS row FROM cc.device_update_jobs u WHERE u.job_id=$1',
            [jobId],
          ),
          detailBefore,
        );
        assert.deepEqual(await batchSnapshot(jobId, 0), batchBefore);
      },
    );

    await check(
      'the application role executes the new functions and another role is refused',
      async () => {
        assert.equal(typeof (await recover()), 'object');
        assert.equal(Array.isArray(await reserve(1)), true);
        const name = `cc-dispatch-${randomUUID().slice(0, 8)}`;
        const adminSession = await connect('postgres', 'cc-app');
        let outsider;
        try {
          await adminSession.query(
            `CREATE ROLE "${name}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`,
          );
          await adminSession.query(
            `GRANT CONNECT ON DATABASE "cc-app" TO "${name}"`,
          );
          await adminSession.query(`GRANT USAGE ON SCHEMA cc TO "${name}"`);
          outsider = await connect(name, 'cc-app');
          const denied = (promise) =>
            assert.rejects(promise, (error) => error.code === '42501');
          await denied(
            outsider.query('SELECT cc.recover_job_batches($1)', [customer]),
          );
          await denied(
            outsider.query('SELECT cc.record_job_batch_start($1,$2,$3,$4,$5)', [
              customer,
              randomUUID(),
              0,
              randomUUID(),
              'execution-probe',
            ]),
          );
          await denied(
            outsider.query('SELECT cc.close_job_batch($1,$2,$3,$4,$5,$6,$7)', [
              customer,
              randomUUID(),
              0,
              1,
              'artifact-probe',
              {},
              null,
            ]),
          );
        } finally {
          await outsider?.end().catch(() => undefined);
          await adminSession
            .query(`DROP ROLE IF EXISTS "${name}"`)
            .catch(() => undefined);
          await adminSession.end().catch(() => undefined);
        }
      },
    );
  } finally {
    for (const jobId of jobs)
      await migrator
        .query('DELETE FROM cc.jobs WHERE job_id=$1', [jobId])
        .catch(() => undefined);
    for (const previewId of previews)
      await migrator
        .query('DELETE FROM cc.device_update_previews WHERE preview_id=$1', [
          previewId,
        ])
        .catch(() => undefined);
    for (const id of principals) {
      await migrator
        .query('DELETE FROM cc.application_grants WHERE principal_id=$1', [id])
        .catch(() => undefined);
      await migrator
        .query('DELETE FROM cc.application_principals WHERE id=$1', [id])
        .catch(() => undefined);
    }
    for (const id of artifacts)
      await migrator
        .query('DELETE FROM cc.artifacts WHERE id=$1', [id])
        .catch(() => undefined);
    await migrator.query('UPDATE cc.google_connection SET active=$1', [
      wasActive,
    ]);
  }
  if (failures.length > 0)
    throw new Error(
      `Job batch dispatch checks failed: ${failures.join(' | ')}`,
    );
  return results;
}
