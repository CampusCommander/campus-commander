import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// The batch cancel transaction and the reconcile functions of card B6b: addendum section 11 and
// section 10.4. Every check reports its own name, like the other integration files. The checks
// insert pipeline jobs directly, as the acceptance criteria of the card allow.
export async function qualifyJobBatchCancelReconcile({
  runtime,
  migrator,
  connect,
  close,
  password,
}) {
  const connection = (
    await migrator.query('SELECT * FROM cc.google_connection')
  ).rows[0];
  const customer = connection.customer_id;
  const generation = connection.generation;
  const wasActive = connection.active;
  if (wasActive !== true)
    await migrator.query('UPDATE cc.google_connection SET active=true');
  // A preceding suite can leave the active credential in the key-unavailable state, with a null
  // envelope. The reconcile read answers the envelope of a live credential, so this suite lends
  // the active row the envelope of its customer's oldest usable credential and restores the null
  // at the end.
  let lentEnvelope = false;
  let credential = (
    await migrator.query(
      'SELECT envelope,delegated_subject FROM cc.google_credentials WHERE id=$1',
      [connection.credential_id],
    )
  ).rows[0];
  if (credential?.envelope == null) {
    const donor = (
      await migrator.query(
        `SELECT envelope FROM cc.google_credentials WHERE customer_id=$1 AND envelope IS NOT NULL
          ORDER BY generation LIMIT 1`,
        [customer],
      )
    ).rows[0];
    assert.ok(
      donor,
      'The shared fixture holds one usable credential envelope.',
    );
    await migrator.query(
      'UPDATE cc.google_credentials SET envelope=$2 WHERE id=$1',
      [connection.credential_id, donor.envelope],
    );
    credential = {
      envelope: donor.envelope,
      delegated_subject: credential?.delegated_subject ?? null,
    };
    lentEnvelope = true;
  }
  const results = [];
  const failures = [];
  const jobs = [];
  const artifacts = [];
  const principals = [];
  const devices = [];
  const admin = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows);
  const adminRow = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows[0]);
  const result = (text, values = []) =>
    runtime.query(text, values).then((answer) => answer.rows[0].result);
  const callOn = (client, text, values = []) =>
    client.query(text, values).then((answer) => answer.rows[0].result);
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const backendPid = async (client) =>
    (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  /** Wait until a session of another connection blocks on a row or advisory lock. */
  const waitBlocked = async (pid, rounds = 250) => {
    for (let round = 0; round < rounds; round += 1) {
      const state = await adminRow(
        'SELECT cardinality(pg_blocking_pids($1))>0 AS blocked',
        [pid],
      );
      if (state?.blocked === true) return true;
      await sleep(20);
    }
    return false;
  };
  const check = async (name, body) => {
    const jobMark = jobs.length;
    const artifactMark = artifacts.length;
    const principalMark = principals.length;
    const deviceMark = devices.length;
    try {
      await body();
      results.push(`${name}: pass`);
    } catch (error) {
      failures.push(name);
      results.push(`${name}: FAIL ${error.message}`);
    }
    // The overlay rows reference the job, so they leave first. Each check removes the rows it
    // added, so its jobs never hold jobs_one_running for the next check.
    const removedDevices = devices.splice(deviceMark);
    for (const deviceId of removedDevices)
      await migrator
        .query(
          'DELETE FROM cc.device_write_overlays WHERE customer_id=$1 AND device_id=$2',
          [customer, deviceId],
        )
        .catch(() => undefined);
    for (const jobId of jobs.splice(jobMark))
      await migrator
        .query('DELETE FROM cc.jobs WHERE job_id=$1', [jobId])
        .catch(() => undefined);
    for (const id of principals.splice(principalMark)) {
      // The audit rows reference the principal, and the access-change rows keep no cascade.
      await migrator
        .query(
          'DELETE FROM cc.security_events WHERE actor_id=$1 OR target_id=$1',
          [id],
        )
        .catch(() => undefined);
      await migrator
        .query(
          'DELETE FROM cc.application_access_changes WHERE actor_id=$1 OR principal_id=$1',
          [id],
        )
        .catch(() => undefined);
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
    for (const deviceId of removedDevices)
      await migrator
        .query('DELETE FROM cc.devices WHERE customer_id=$1 AND device_id=$2', [
          customer,
          deviceId,
        ])
        .catch(() => undefined);
    process.stderr.write(`check ${results.at(-1)}\n`);
  };
  /** One staged file. The schema accepts a staging row without a digest or a size. */
  const makeArtifact = async () => {
    const id = `b6b-artifact-${randomUUID()}`;
    await admin(
      `INSERT INTO cc.artifacts(id,backend,locator,schema_version,attempt_id)
        VALUES($1,'s3',gen_random_uuid()::text,1,$2)`,
      [id, randomUUID()],
    );
    artifacts.push(id);
    return id;
  };
  /** One device with its current values and their stamps. The stamp comes from the test clock. */
  const makeDevice = async (
    id,
    {
      annotatedLocation = 'B6B location',
      assetTag = 'B6B asset',
      annotatedUser = 'b6b@example.org',
      notes = 'B6B notes',
      orgUnitPath = '/B6B School',
      status = 'ACTIVE',
      stamp = null,
      presenceSeconds = null,
      removed = false,
      removedSeconds = null,
    } = {},
  ) => {
    const observed = stamp ?? (await testTime(-3600));
    const presence =
      presenceSeconds === null ? null : await testTime(presenceSeconds);
    const removedAt =
      removed && removedSeconds !== null
        ? await testTime(removedSeconds)
        : removed
          ? await testTime(0)
          : null;
    await admin(
      `INSERT INTO cc.devices(customer_id,device_id,serial_number,model,asset_tag,org_unit_path,
        annotated_location,annotated_user,notes,status,last_entity_sync,removed_at,
        annotated_location_observed_at,asset_tag_observed_at,annotated_user_observed_at,
        notes_observed_at,org_unit_path_observed_at,status_observed_at)
      VALUES($1,$2,$3,'B6B model',$4,$5,$6,$7,$8,$9,COALESCE($11::timestamptz,clock_timestamp()),
        $12::timestamptz,$10::timestamptz,$10::timestamptz,
        $10::timestamptz,$10::timestamptz,$10::timestamptz,$10::timestamptz)`,
      [
        customer,
        id,
        `SN-${id}`,
        assetTag,
        orgUnitPath,
        annotatedLocation,
        annotatedUser,
        notes,
        status,
        observed,
        presence,
        removedAt,
      ],
    );
    devices.push(id);
    return id;
  };
  /** One test-clock time, relative to the clock that the later SQL calls compare as text. */
  const testTime = async (seconds) =>
    (
      await adminRow(
        `SELECT (clock_timestamp()+($1||' seconds')::interval)::text AS at`,
        [String(seconds)],
      )
    ).at;
  const prefix = {
    'inventory-refresh': ['REF', 'cc.job_number_ref'],
    'device-update': ['UPD', 'cc.job_number_upd'],
    'device-command': ['CMD', 'cc.job_number_cmd'],
    'device-status': ['STS', 'cc.job_number_sts'],
    'device-import-apply': ['CHG', 'cc.job_number_chg'],
  };
  /** One principal with its grants. The district scope names the fixture customer. */
  const makePrincipal = async ({ grants = [], enabled = true } = {}) => {
    const id = randomUUID();
    await admin(
      `INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled)
        VALUES($1,'job-batch-cancel',$2,$2,$3)`,
      [id, `${randomUUID()}@example.org`, enabled],
    );
    principals.push(id);
    for (const [action, scope] of grants)
      await admin(
        'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
        [id, action, JSON.stringify(scope)],
      );
    const row = await adminRow(
      'SELECT permission_version FROM cc.application_principals WHERE id=$1',
      [id],
    );
    return { id, version: row.permission_version };
  };
  const district = (action) => [
    action,
    { kind: 'district', customerId: customer },
  ];
  /** A full platform administrator, the actor of the production access change. */
  const makeAdministrator = async () => {
    const actions = (
      await admin('SELECT action FROM cc.application_actions ORDER BY action')
    ).map((row) => row.action);
    return makePrincipal({
      grants: actions.map((action) => [action, { kind: 'platform' }]),
    });
  };
  /**
   * A pipeline job with its batches. A versioned job holds result version 1 with a
   * `batch-result` audit row, as a first publish leaves it.
   */
  const makeJob = async ({
    kind = 'device-update',
    status = 'running',
    batches = 2,
    itemCount = 4,
    targetCount,
    finished = false,
    failure = null,
    cancel = false,
    requestedBy = null,
    batchStatus = 'pending',
    versioned = false,
  } = {}) => {
    const jobId = randomUUID();
    const [label, sequence] = prefix[kind];
    const total = targetCount ?? batches * itemCount;
    const requester =
      requestedBy ??
      (await makePrincipal({ grants: [district('jobs:read')] })).id;
    const displayId = (
      await adminRow('SELECT cc.job_display_id($1,nextval($2)) AS id', [
        label,
        sequence,
      ])
    ).id;
    await admin(
      `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,requested_by,
        generation,target_count,correlation_id,batch_size,batch_count,failure,
        cancel_requested_at,cancel_requested_by,finished_at)
      VALUES($1,$2,$3,$4,'devices',$5,$6,$7,$8,$9,$10,$11,$12,
        CASE WHEN $13 THEN clock_timestamp() ELSE NULL END,
        CASE WHEN $13 THEN $6::uuid ELSE NULL END,
        CASE WHEN $14 THEN clock_timestamp() ELSE NULL END)`,
      [
        jobId,
        displayId,
        customer,
        kind,
        status,
        requester,
        generation,
        total,
        randomUUID(),
        itemCount,
        batches,
        failure,
        cancel,
        finished,
      ],
    );
    for (let index = 0; index < batches; index += 1) {
      const input = await makeArtifact();
      const version = versioned ? 1 : 0;
      const output = versioned ? await makeArtifact() : null;
      await admin(
        `INSERT INTO cc.job_batches(job_id,batch,first_item,item_count,input_artifact_id,status,
          result_artifact_id,result_version)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          jobId,
          index,
          index * itemCount + 1,
          itemCount,
          input,
          batchStatus,
          output,
          version,
        ],
      );
      if (versioned)
        await admin(
          `INSERT INTO cc.job_audit_files(job_id,role,batch,result_version,artifact_id)
            VALUES($1,'batch-result',$2,1,$3)`,
          [jobId, index, output],
        );
    }
    jobs.push(jobId);
    return { jobId, displayId };
  };
  const cancelSql =
    'SELECT cc.request_job_batch_cancel($1,$2,$3,$4,$5) AS result';
  const cancelValues = (actor, version, displayId) => [
    actor,
    version,
    customer,
    displayId,
    randomUUID(),
  ];
  const cancel = async (actor, version, displayId) =>
    result(cancelSql, cancelValues(actor, version, displayId));
  const cancelOn = (client, actor, version, displayId) =>
    callOn(client, cancelSql, cancelValues(actor, version, displayId));
  const claimSql = 'SELECT cc.claim_job_batch($1,$2,$3,$4,$5) AS result';
  const claim = (jobId, batch, attempt) =>
    result(claimSql, [
      customer,
      jobId,
      batch,
      attempt,
      `claim-execution-${randomUUID()}`,
    ]);
  const reserveSql = 'SELECT cc.reserve_job_batches($1,$2) AS result';
  const concurrency = async () =>
    Number(
      (
        await adminRow(
          "SELECT cc.job_settings($1,2)->>'batchConcurrency' AS n",
          [customer],
        )
      ).n,
    );
  const reserve = async () =>
    result(reserveSql, [customer, await concurrency()]);
  const auditCount = async (jobId, role) =>
    (
      await adminRow(
        'SELECT count(*)::integer AS n FROM cc.job_audit_files WHERE job_id=$1 AND role=$2',
        [jobId, role],
      )
    ).n;
  const cancelEvents = async (displayId) =>
    (
      await adminRow(
        "SELECT count(*)::integer AS n FROM cc.security_events WHERE event='job-cancel-requested' AND detail=$1",
        [displayId],
      )
    ).n;
  const batchRow = (jobId, batch) =>
    adminRow('SELECT * FROM cc.job_batches WHERE job_id=$1 AND batch=$2', [
      jobId,
      batch,
    ]);
  const jobRow = (jobId) =>
    adminRow('SELECT * FROM cc.jobs WHERE job_id=$1', [jobId]);
  const batchSnapshot = (jobId, batch) =>
    adminRow(
      'SELECT to_jsonb(b) AS row FROM cc.job_batches b WHERE b.job_id=$1 AND b.batch=$2',
      [jobId, batch],
    ).then((row) => row.row);
  const jobSnapshot = (jobId) =>
    adminRow('SELECT to_jsonb(j) AS row FROM cc.jobs j WHERE j.job_id=$1', [
      jobId,
    ]).then((row) => row.row);
  const deviceRow = (deviceId) =>
    adminRow('SELECT * FROM cc.devices WHERE customer_id=$1 AND device_id=$2', [
      customer,
      deviceId,
    ]);
  const overlayCount = async (deviceId = null) =>
    (
      await adminRow(
        deviceId === null
          ? 'SELECT count(*)::integer AS n FROM cc.device_write_overlays WHERE customer_id=$1'
          : 'SELECT count(*)::integer AS n FROM cc.device_write_overlays WHERE customer_id=$1 AND device_id=$2',
        deviceId === null ? [customer] : [customer, deviceId],
      )
    ).n;
  const publicationCount = async (jobId) =>
    (
      await adminRow(
        'SELECT count(*)::integer AS n FROM cc.job_publications WHERE job_id=$1',
        [jobId],
      )
    ).n;
  const artifactRow = (id) =>
    adminRow('SELECT id,retention_until FROM cc.artifacts WHERE id=$1', [id]);
  const claimVerificationSql =
    'SELECT cc.claim_job_batch_verification($1,$2,$3,$4,$5) AS result';
  const claimVerification = (jobId, batch, version, attempt) =>
    result(claimVerificationSql, [customer, jobId, batch, version, attempt]);
  const readVerificationSql =
    'SELECT cc.read_job_batch_verification($1,$2,$3,$4) AS result';
  const readVerification = (jobId, batch, attempt) =>
    result(readVerificationSql, [customer, jobId, batch, attempt]);
  const renewVerificationSql =
    'SELECT cc.renew_job_batch_verification($1,$2,$3,$4) AS result';
  const renewVerification = (jobId, batch, attempt) =>
    result(renewVerificationSql, [customer, jobId, batch, attempt]);
  const publishReconcileSql =
    'SELECT cc.publish_job_batch_reconcile($1,$2,$3,$4,$5,$6,$7,$8) AS result';
  const publishValues = (
    jobId,
    batch,
    attempt,
    version,
    artifactId,
    counts,
    entities,
  ) => [
    customer,
    jobId,
    batch,
    attempt,
    version,
    artifactId,
    JSON.stringify(counts),
    JSON.stringify(entities),
  ];
  const publishReconcile = (
    jobId,
    batch,
    attempt,
    version,
    artifactId,
    counts,
    entities,
  ) =>
    result(
      publishReconcileSql,
      publishValues(
        jobId,
        batch,
        attempt,
        version,
        artifactId,
        counts,
        entities,
      ),
    );
  const publishOn = (client, ...args) =>
    callOn(client, publishReconcileSql, publishValues(...args));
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
  /** A settled batch of four items with a live verify lease of the given attempt. */
  const makeSettledBatch = async ({
    kind = 'device-update',
    itemCount = 4,
    leaseSeconds = 120,
    attempt = randomUUID(),
    status = 'running',
  } = {}) => {
    const job = await makeJob({
      kind,
      status,
      batches: 1,
      itemCount,
      versioned: true,
      batchStatus: 'settled',
    });
    await admin(
      `UPDATE cc.job_batches SET verify_attempt=$3,
        verify_lease_expires_at=clock_timestamp()+($4||' seconds')::interval
        WHERE job_id=$1 AND batch=$2`,
      [job.jobId, 0, attempt, String(leaseSeconds)],
    );
    return { ...job, itemCount, attempt };
  };

  try {
    await check(
      'every pending batch ends cancelled in the cancel transaction',
      async () => {
        const actor = await makePrincipal({ grants: [district('jobs:read')] });
        const job = await makeJob({
          requestedBy: actor.id,
          batches: 2,
          itemCount: 4,
        });
        const answer = await cancel(actor.id, actor.version, job.displayId);
        assert.deepEqual(answer, { outcome: 'requested' });
        const header = await jobRow(job.jobId);
        assert.equal(header.status, 'cancelled');
        assert.notEqual(header.finished_at, null);
        assert.equal(header.cancelled, 8);
        assert.equal(header.cancel_requested_by, actor.id);
        assert.notEqual(header.cancel_requested_at, null);
        for (const batch of [0, 1]) {
          const row = await batchRow(job.jobId, batch);
          assert.equal(
            row.status,
            'cancelled',
            `batch ${batch} ends cancelled`,
          );
          assert.equal(row.cancelled, 4, `batch ${batch} counts its items`);
          assert.equal(row.skipped, 0);
          assert.equal(row.close_reason, 'cancelled');
          assert.equal(row.attempt_id, null);
          assert.equal(row.execution_id, null);
          assert.equal(row.lease_expires_at, null);
          assert.equal(row.start_deadline_at, null);
          assert.notEqual(row.settled_at, null);
        }
        assert.equal(await cancelEvents(job.displayId), 1);
      },
    );

    await check(
      'a cancel request ends the one import job by the batch rules',
      async () => {
        // The import job cancels through the batch machinery, so the device write kinds refuse the
        // header cancel (IMP-2 addendum section 8).
        const actor = await makePrincipal({ grants: [district('jobs:read')] });
        const job = await makeJob({
          kind: 'device-import-apply',
          requestedBy: actor.id,
          batches: 2,
          itemCount: 4,
        });
        assert.deepEqual(await cancel(actor.id, actor.version, job.displayId), {
          outcome: 'requested',
        });
        const header = await jobRow(job.jobId);
        assert.equal(header.status, 'cancelled');
        assert.equal(header.cancelled, 8);
        for (const batch of [0, 1]) {
          const row = await batchRow(job.jobId, batch);
          assert.equal(row.status, 'cancelled');
          assert.equal(row.close_reason, 'cancelled');
        }
      },
    );

    await check(
      'a starting batch without a version ends cancelled and its old attempt answers superseded',
      async () => {
        const actor = await makePrincipal({ grants: [district('jobs:read')] });
        const job = await makeJob({
          requestedBy: actor.id,
          batches: 1,
          itemCount: 3,
        });
        const reserved = await reserve();
        const entry = reserved.find((batch) => batch.jobId === job.jobId);
        assert.ok(entry, 'The reservation takes the pending batch.');
        assert.equal((await batchRow(job.jobId, 0)).status, 'starting');
        const answer = await cancel(actor.id, actor.version, job.displayId);
        assert.equal(answer.outcome, 'requested');
        const row = await batchRow(job.jobId, 0);
        assert.equal(row.status, 'cancelled');
        assert.equal(row.cancelled, 3);
        assert.equal(row.attempt_id, null);
        // A later claim of the cleared attempt sends nothing.
        const claimed = await claim(job.jobId, 0, entry.attemptId);
        assert.equal(claimed.outcome, 'superseded');
      },
    );

    await check(
      'a versioned pending batch keeps its status and its close reason, and the closing write ends it',
      async () => {
        const actor = await makePrincipal({ grants: [district('jobs:read')] });
        const job = await makeJob({
          requestedBy: actor.id,
          batches: 1,
          itemCount: 4,
          versioned: true,
          batchStatus: 'pending',
        });
        const answer = await cancel(actor.id, actor.version, job.displayId);
        assert.equal(answer.outcome, 'requested');
        const row = await batchRow(job.jobId, 0);
        assert.equal(row.status, 'pending', 'The batch keeps its status.');
        assert.equal(row.close_reason, 'cancelled');
        assert.equal(row.result_version, 1);
        assert.equal(row.attempt_id, null);
        // The B4 recovery lists the batch for the closing write.
        const closing = await result(
          'SELECT cc.recover_job_batches($1) AS result',
          [customer],
        );
        const listed = closing.find((batch) => batch.jobId === job.jobId);
        assert.ok(listed, 'The recovery lists the marked batch.');
        assert.equal(listed.closeReason, 'cancelled');
        assert.equal(listed.resultVersion, 1);
        // The closing write publishes its final version with the unsent items cancelled.
        const final = await makeArtifact();
        const closed = await result(
          'SELECT cc.close_job_batch($1,$2,$3,$4,$5,$6,$7::timestamptz) AS result',
          [
            customer,
            job.jobId,
            0,
            2,
            final,
            JSON.stringify(counts({ cancelled: 4 })),
            null,
          ],
        );
        assert.equal(closed.outcome, 'closed');
        const settled = await batchRow(job.jobId, 0);
        assert.equal(settled.status, 'settled');
        assert.equal(settled.cancelled, 4);
        assert.equal(settled.close_reason, 'cancelled');
        assert.equal((await jobRow(job.jobId)).status, 'cancelled');
        assert.equal(await auditCount(job.jobId, 'batch-result'), 2);
      },
    );

    await check(
      'a running batch and an awaiting-devices batch keep their rows, and the renewal reads the request',
      async () => {
        const actor = await makePrincipal({ grants: [district('jobs:read')] });
        const job = await makeJob({
          kind: 'inventory-refresh',
          requestedBy: actor.id,
          batches: 2,
          itemCount: 3,
        });
        const reserved = await reserve();
        const entry = reserved.find((batch) => batch.jobId === job.jobId);
        assert.ok(entry);
        const claimed = await claim(job.jobId, 0, entry.attemptId);
        assert.equal(claimed.outcome, 'claimed');
        // The second batch waits for its command polls.
        await admin(
          `UPDATE cc.job_batches SET status='awaiting-devices',
            next_poll_at=clock_timestamp()+interval '30 seconds',poll_attempt=$3,
            poll_lease_expires_at=clock_timestamp()+interval '5 minutes'
            WHERE job_id=$1 AND batch=$2`,
          [job.jobId, 1, randomUUID()],
        );
        const runningBefore = await batchSnapshot(job.jobId, 0);
        const waitingBefore = await batchSnapshot(job.jobId, 1);
        const answer = await cancel(actor.id, actor.version, job.displayId);
        assert.equal(answer.outcome, 'requested');
        assert.deepEqual(await batchSnapshot(job.jobId, 0), runningBefore);
        assert.deepEqual(await batchSnapshot(job.jobId, 1), waitingBefore);
        assert.equal((await jobRow(job.jobId)).status, 'running');
        const renewal = await result(
          'SELECT cc.renew_job_batch_lease($1,$2,$3,$4) AS result',
          [customer, job.jobId, 0, entry.attemptId],
        );
        assert.equal(renewal.outcome, 'renewed');
        assert.equal(renewal.cancelRequested, true);
        // The awaiting-devices batch keeps its poll schedule.
        assert.equal(
          (await batchRow(job.jobId, 1)).poll_attempt,
          waitingBefore.poll_attempt,
        );
      },
    );

    await check(
      'each refusal raises its reason and a repeated request keeps the first person and time',
      async () => {
        const owner = await makePrincipal({ grants: [district('jobs:read')] });
        const outsider = await makePrincipal();
        const manager = await makePrincipal({
          grants: [district('jobs:manage')],
        });
        const job = await makeJob({
          requestedBy: owner.id,
          batches: 1,
          itemCount: 2,
        });
        const refuses = async (actor, reason, displayId = job.displayId) =>
          assert.rejects(
            () => cancel(actor.id, actor.version, displayId),
            (error) => {
              assert.equal(error.code, 'P0001', reason);
              assert.equal(error.detail, reason);
              return true;
            },
          );
        // A person outside the visibility learns nothing about the job.
        await refuses(outsider, 'job-not-found');
        // A jobs:read holder who did not request the job cannot cancel it.
        const reader = await makePrincipal({ grants: [district('jobs:read')] });
        await refuses(reader, 'cancel-not-permitted');
        // A finished job refuses.
        const finished = await makeJob({
          requestedBy: owner.id,
          status: 'completed',
          batches: 1,
          itemCount: 2,
          finished: true,
        });
        await refuses(owner, 'job-finished', finished.displayId);
        // A job that waits for its command polls holds nothing to stop.
        const waiting = await makeJob({
          requestedBy: owner.id,
          status: 'awaiting-devices',
          batches: 1,
          itemCount: 2,
          batchStatus: 'awaiting-devices',
        });
        await refuses(owner, 'nothing-to-stop', waiting.displayId);
        // A job without a pending, starting, or running batch holds nothing to stop.
        const ended = await makeJob({
          requestedBy: owner.id,
          status: 'completed',
          batches: 1,
          itemCount: 2,
          batchStatus: 'settled',
        });
        await refuses(owner, 'nothing-to-stop', ended.displayId);
        // A rejected cancel changes nothing.
        assert.equal((await jobRow(ended.jobId)).cancel_requested_at, null);
        // The first request stores its person and time, and a second one keeps both.
        const first = await cancel(owner.id, owner.version, job.displayId);
        assert.equal(first.outcome, 'requested');
        const stored = await jobRow(job.jobId);
        const repeated = await cancel(
          manager.id,
          manager.version,
          job.displayId,
        );
        assert.deepEqual(repeated, { outcome: 'repeated' });
        const after = await jobRow(job.jobId);
        assert.equal(after.cancel_requested_by, owner.id);
        assert.deepEqual(after.cancel_requested_at, stored.cancel_requested_at);
        // One request writes one audit row.
        assert.equal(await cancelEvents(job.displayId), 1);
      },
    );

    await check(
      'a disabled person refuses the cancel that waited on the customer batch lock',
      async () => {
        const administrator = await makeAdministrator();
        const actor = await makePrincipal({
          grants: [district('jobs:read'), district('jobs:manage')],
        });
        const job = await makeJob({
          requestedBy: actor.id,
          batches: 1,
          itemCount: 2,
        });
        const holder = await connect('cc-migrator', 'cc-app');
        const canceller = await connect('cc-app', 'cc-app');
        const cancellerPid = await backendPid(canceller);
        let pending = null;
        try {
          await holder.query('BEGIN');
          await holder.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
            `cc.job-batches:${customer}`,
          ]);
          pending = cancelOn(canceller, actor.id, actor.version, job.displayId);
          pending.catch(() => undefined);
          assert.equal(
            await waitBlocked(cancellerPid),
            true,
            'The cancel waits on the customer batch lock.',
          );
          // The production access function disables the person and advances its version.
          await holder.query(
            'SELECT cc.change_platform_access($1,$2,$3,$4,$5,$6,$7,$8) AS result',
            [
              administrator.id,
              administrator.version,
              actor.id,
              actor.version,
              false,
              JSON.stringify([]),
              randomUUID(),
              JSON.stringify([]),
            ],
          );
          await holder.query('COMMIT');
          await assert.rejects(pending, (error) => {
            assert.equal(error.code, 'P0001');
            assert.equal(error.detail, 'job-not-found');
            return true;
          });
          assert.equal((await jobRow(job.jobId)).cancel_requested_at, null);
          assert.equal((await batchRow(job.jobId, 0)).status, 'pending');
          assert.equal(await cancelEvents(job.displayId), 0);
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          await pending?.catch(() => undefined);
          await Promise.allSettled([holder.end(), canceller.end()]);
        }
        // The control run without the access change stores the request.
        const controlActor = await makePrincipal({
          grants: [district('jobs:read')],
        });
        const controlJob = await makeJob({
          requestedBy: controlActor.id,
          status: 'accepted',
          batches: 1,
          itemCount: 2,
        });
        const control = await cancel(
          controlActor.id,
          controlActor.version,
          controlJob.displayId,
        );
        assert.equal(control.outcome, 'requested');
        assert.equal(
          (await jobRow(controlJob.jobId)).cancel_requested_by,
          controlActor.id,
        );
      },
    );

    await check(
      'the cancel repeats the job and grant checks after the principal row wait',
      async () => {
        const administrator = await makeAdministrator();
        const owner = await makePrincipal({ grants: [district('jobs:read')] });
        const actor = await makePrincipal({
          grants: [district('jobs:read'), district('jobs:manage')],
        });
        const job = await makeJob({
          requestedBy: owner.id,
          batches: 1,
          itemCount: 2,
        });
        const holder = await connect('cc-migrator', 'cc-app');
        const canceller = await connect('cc-app', 'cc-app');
        const cancellerPid = await backendPid(canceller);
        let pending = null;
        try {
          await holder.query('BEGIN');
          // The principal row is a later blocking lock of the cancel, after its early checks.
          await holder.query(
            'SELECT 1 FROM cc.application_principals WHERE id=$1 FOR UPDATE',
            [actor.id],
          );
          pending = cancelOn(canceller, actor.id, actor.version, job.displayId);
          pending.catch(() => undefined);
          assert.equal(
            await waitBlocked(cancellerPid),
            true,
            'The cancel waits on the principal row.',
          );
          // The production access function revokes jobs:manage and advances the version.
          await holder.query(
            'SELECT cc.change_platform_access($1,$2,$3,$4,$5,$6,$7,$8) AS result',
            [
              administrator.id,
              administrator.version,
              actor.id,
              actor.version,
              true,
              JSON.stringify([
                {
                  action: 'jobs:read',
                  scope: { kind: 'district', customerId: customer },
                },
              ]),
              randomUUID(),
              JSON.stringify([]),
            ],
          );
          await holder.query('COMMIT');
          await assert.rejects(pending, (error) => {
            assert.equal(error.code, 'P0001');
            assert.equal(error.detail, 'job-not-found');
            return true;
          });
          assert.equal((await jobRow(job.jobId)).cancel_requested_at, null);
          assert.equal(await cancelEvents(job.displayId), 0);
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          await pending?.catch(() => undefined);
          await Promise.allSettled([holder.end(), canceller.end()]);
        }
      },
    );

    await check(
      'the reservation takes no batch of a job with a cancel request',
      async () => {
        const actor = await makePrincipal({ grants: [district('jobs:read')] });
        const job = await makeJob({
          requestedBy: actor.id,
          batches: 2,
          itemCount: 3,
        });
        // The request stores on the header while the batches stay pending.
        await admin(
          `UPDATE cc.jobs SET cancel_requested_at=clock_timestamp(),cancel_requested_by=$2
            WHERE job_id=$1`,
          [job.jobId, actor.id],
        );
        const reserved = await reserve();
        assert.equal(
          reserved.some((batch) => batch.jobId === job.jobId),
          false,
        );
        assert.equal((await batchRow(job.jobId, 0)).status, 'pending');
      },
    );

    await check(
      'the verification claim answers claimed, held, and each rejected reason with a 120 second lease',
      async () => {
        const job = await makeJob({
          batches: 1,
          itemCount: 3,
          versioned: true,
          batchStatus: 'settled',
        });
        const attempt = randomUUID();
        const claimed = await claimVerification(job.jobId, 0, 1, attempt);
        assert.equal(claimed.outcome, 'claimed');
        const row = await batchRow(job.jobId, 0);
        assert.equal(row.verify_attempt, attempt);
        const leaseSeconds = Number(
          (
            await adminRow(
              `SELECT extract(epoch FROM verify_lease_expires_at-clock_timestamp())::float AS s
                FROM cc.job_batches WHERE job_id=$1 AND batch=0`,
              [job.jobId],
            )
          ).s,
        );
        assert.ok(
          leaseSeconds > 115 && leaseSeconds <= 121,
          `The verify lease lasts 120 seconds, not ${leaseSeconds}.`,
        );
        // A live lease answers held and changes nothing.
        const held = await claimVerification(job.jobId, 0, 1, randomUUID());
        assert.equal(held.outcome, 'held');
        assert.equal((await batchRow(job.jobId, 0)).verify_attempt, attempt);
        // A replaced version answers version-changed.
        assert.equal(
          (await claimVerification(job.jobId, 0, 2, randomUUID())).reason,
          'version-changed',
        );
        // A batch that is not settled answers not-settled.
        const pending = await makeJob({
          status: 'accepted',
          batches: 1,
          itemCount: 2,
          versioned: true,
          batchStatus: 'pending',
        });
        assert.equal(
          (await claimVerification(pending.jobId, 0, 1, randomUUID())).reason,
          'not-settled',
        );
        // A command batch gets no reconcile.
        const command = await makeJob({
          kind: 'device-command',
          status: 'accepted',
          batches: 1,
          itemCount: 2,
          versioned: true,
          batchStatus: 'settled',
        });
        assert.equal(
          (await claimVerification(command.jobId, 0, 1, randomUUID())).reason,
          'unsupported',
        );
        // A rejected claim changes nothing.
        assert.equal((await batchRow(command.jobId, 0)).verify_attempt, null);
        // A status batch takes a reconcile.
        const statusJob = await makeJob({
          kind: 'device-status',
          status: 'accepted',
          batches: 1,
          itemCount: 2,
          versioned: true,
          batchStatus: 'settled',
        });
        assert.equal(
          (await claimVerification(statusJob.jobId, 0, 1, randomUUID()))
            .outcome,
          'claimed',
        );
        // An import batch takes a reconcile too: its items hold field writes and status changes
        // (IMP-2 addendum section 14 E6).
        const importJob = await makeJob({
          kind: 'device-import-apply',
          status: 'accepted',
          batches: 1,
          itemCount: 2,
          versioned: true,
          batchStatus: 'settled',
        });
        assert.equal(
          (await claimVerification(importJob.jobId, 0, 1, randomUUID()))
            .outcome,
          'claimed',
        );
      },
    );

    await check(
      'the verification read answers the credential and the settings, and any other state answers superseded',
      async () => {
        const job = await makeSettledBatch();
        const ready = await readVerification(job.jobId, 0, job.attempt);
        assert.equal(ready.outcome, 'ready');
        assert.equal(
          ready.inputArtifactId,
          (await batchRow(job.jobId, 0)).input_artifact_id,
        );
        assert.equal(
          ready.resultArtifactId,
          (await batchRow(job.jobId, 0)).result_artifact_id,
        );
        assert.equal(ready.resultVersion, 1);
        assert.equal(ready.generation, generation);
        assert.deepEqual(ready.envelope, credential.envelope);
        const settings = await result(
          'SELECT cc.job_settings($1,NULL) AS result',
          [customer],
        );
        assert.deepEqual(ready.settings, settings);
        // A replaced attempt answers superseded.
        assert.equal(
          (await readVerification(job.jobId, 0, randomUUID())).outcome,
          'superseded',
        );
        // A lapsed lease answers superseded.
        await admin(
          `UPDATE cc.job_batches SET verify_lease_expires_at=clock_timestamp()-interval '1 second'
            WHERE job_id=$1 AND batch=0`,
          [job.jobId],
        );
        assert.equal(
          (await readVerification(job.jobId, 0, job.attempt)).outcome,
          'superseded',
        );
        // A disconnected connection answers superseded.
        await admin(
          `UPDATE cc.job_batches SET verify_lease_expires_at=clock_timestamp()+interval '120 seconds'
            WHERE job_id=$1 AND batch=0`,
          [job.jobId],
        );
        await migrator.query('UPDATE cc.google_connection SET active=false');
        try {
          assert.equal(
            (await readVerification(job.jobId, 0, job.attempt)).outcome,
            'superseded',
          );
        } finally {
          await migrator.query('UPDATE cc.google_connection SET active=$1', [
            wasActive,
          ]);
        }
      },
    );

    await check(
      'a renewal extends a live verify lease and answers fenced after it lapsed',
      async () => {
        const job = await makeSettledBatch({ leaseSeconds: 30 });
        const before = await adminRow(
          `SELECT extract(epoch FROM verify_lease_expires_at)::float AS at
            FROM cc.job_batches WHERE job_id=$1 AND batch=0`,
          [job.jobId],
        );
        const renewed = await renewVerification(job.jobId, 0, job.attempt);
        assert.equal(renewed.outcome, 'renewed');
        const after = await adminRow(
          `SELECT extract(epoch FROM verify_lease_expires_at)::float AS at
            FROM cc.job_batches WHERE job_id=$1 AND batch=0`,
          [job.jobId],
        );
        assert.ok(after.at > before.at, 'The renewal extends the lease.');
        // A replaced attempt answers fenced.
        assert.equal(
          (await renewVerification(job.jobId, 0, randomUUID())).outcome,
          'fenced',
        );
        // A lapsed lease answers fenced.
        await admin(
          `UPDATE cc.job_batches SET verify_lease_expires_at=clock_timestamp()-interval '1 second'
            WHERE job_id=$1 AND batch=0`,
          [job.jobId],
        );
        assert.equal(
          (await renewVerification(job.jobId, 0, job.attempt)).outcome,
          'fenced',
        );
      },
    );

    await check(
      'a reconcile publish sets the version, the counters, one audit row, and the entities',
      async () => {
        const deviceOne = await makeDevice('b6b-entity-1');
        const deviceFour = await makeDevice('b6b-entity-4');
        const job = await makeSettledBatch({ itemCount: 4 });
        // The job waits on one unknown item of the previous version.
        await admin(
          `UPDATE cc.jobs SET status='needs-review',unknown=1 WHERE job_id=$1`,
          [job.jobId],
        );
        const version = await makeArtifact();
        const observedAt = await testTime(60);
        const answer = await publishReconcile(
          job.jobId,
          0,
          job.attempt,
          2,
          version,
          counts({ succeeded: 4 }),
          [
            {
              operationNumber: 1,
              deviceId: deviceOne,
              source: 'read-back',
              observedAt,
              values: { annotatedLocation: 'B6B applied location' },
            },
            {
              operationNumber: 4,
              deviceId: deviceFour,
              source: 'read-back',
              observedAt,
              removed: true,
            },
          ],
        );
        assert.equal(answer.outcome, 'published');
        assert.equal(answer.version, 2);
        const row = await batchRow(job.jobId, 0);
        assert.equal(row.result_version, 2);
        assert.equal(row.result_artifact_id, version);
        assert.equal(row.succeeded, 4);
        assert.equal(row.skipped, 0);
        assert.equal(row.verify_attempt, null);
        assert.equal(row.verify_lease_expires_at, null);
        assert.notEqual(row.changed_at, null);
        // The earlier batch-result row stays, and the publish adds one reconcile-result row.
        assert.equal(await auditCount(job.jobId, 'batch-result'), 1);
        assert.equal(await auditCount(job.jobId, 'reconcile-result'), 1);
        // The read-back value lands by the stamp rule, and the 404 soft-deletes its device.
        assert.equal(
          (await deviceRow(deviceOne)).annotated_location,
          'B6B applied location',
        );
        assert.notEqual((await deviceRow(deviceFour)).removed_at, null);
        assert.equal(await overlayCount(deviceOne), 1);
        assert.equal(await overlayCount(deviceFour), 0);
        // The publication row of this publish names the device IDs, the removed IDs, and the batch.
        const publication = await adminRow(
          `SELECT device_ids,removed_ids,batch FROM cc.job_publications WHERE job_id=$1
            ORDER BY publication_id DESC LIMIT 1`,
          [job.jobId],
        );
        assert.deepEqual(publication.device_ids, [deviceOne]);
        assert.deepEqual(publication.removed_ids, [deviceFour]);
        assert.equal(publication.batch, 0);
        // The settled unknown item completes the job.
        assert.equal((await jobRow(job.jobId)).status, 'completed');
      },
    );

    await check(
      'a replaced final version and a replaced reconcile version keep a null retention',
      async () => {
        const job = await makeSettledBatch({ itemCount: 2 });
        const finalVersion = (await batchRow(job.jobId, 0)).result_artifact_id;
        const second = await makeArtifact();
        const third = await makeArtifact();
        const first = await publishReconcile(
          job.jobId,
          0,
          job.attempt,
          2,
          second,
          counts({ succeeded: 2 }),
          [],
        );
        assert.equal(first.outcome, 'published');
        // A second reconcile needs a new claim, because the first publish cleared the attempt.
        const next = randomUUID();
        assert.equal(
          (await claimVerification(job.jobId, 0, 2, next)).outcome,
          'claimed',
        );
        const publishThird = await publishReconcile(
          job.jobId,
          0,
          next,
          3,
          third,
          counts({ succeeded: 2 }),
          [],
        );
        assert.equal(publishThird.outcome, 'published');
        assert.equal((await artifactRow(finalVersion)).retention_until, null);
        assert.equal((await artifactRow(second)).retention_until, null);
        assert.equal((await artifactRow(third)).retention_until, null);
      },
    );

    await check(
      'a rejected reconcile publish changes no version, counter, device, overlay, audit row, or publication row',
      async () => {
        const device = await makeDevice('b6b-rejected', {
          annotatedLocation: 'B6B unchanged',
          stamp: await testTime(-3600),
        });
        const job = await makeSettledBatch({ itemCount: 2 });
        const observedAt = await testTime(60);
        const entity = {
          operationNumber: 1,
          deviceId: device,
          source: 'read-back',
          observedAt,
          values: { annotatedLocation: 'B6B rejected value' },
        };
        const before = {
          batch: await batchSnapshot(job.jobId, 0),
          job: await jobSnapshot(job.jobId),
          device: await deviceRow(device),
          overlays: await overlayCount(),
          publications: await publicationCount(job.jobId),
          batchAudit: await auditCount(job.jobId, 'batch-result'),
          reconcileAudit: await auditCount(job.jobId, 'reconcile-result'),
        };
        const rejected = [
          // A replaced version.
          [3, counts({ succeeded: 2 }), [entity], 'version-conflict'],
          [2, counts({ succeeded: 1 }), [entity], 'counts-incomplete'],
          [2, counts({ succeeded: 1, issued: 1 }), [entity], 'issued-present'],
        ];
        for (const [version, published, entities, reason] of rejected) {
          const artifact = await makeArtifact();
          const answer = await publishReconcile(
            job.jobId,
            0,
            job.attempt,
            version,
            artifact,
            published,
            entities,
          );
          assert.equal(answer.outcome, 'rejected', reason);
          assert.equal(answer.reason, reason);
        }
        assert.deepEqual(await batchSnapshot(job.jobId, 0), before.batch);
        assert.deepEqual(await jobSnapshot(job.jobId), before.job);
        assert.deepEqual(await deviceRow(device), before.device);
        assert.equal(await overlayCount(), before.overlays);
        assert.equal(await publicationCount(job.jobId), before.publications);
        assert.equal(
          await auditCount(job.jobId, 'batch-result'),
          before.batchAudit,
        );
        assert.equal(
          await auditCount(job.jobId, 'reconcile-result'),
          before.reconcileAudit,
        );
        // A replaced attempt is refused too.
        const artifact = await makeArtifact();
        const replaced = await publishReconcile(
          job.jobId,
          0,
          randomUUID(),
          2,
          artifact,
          counts({ succeeded: 2 }),
          [entity],
        );
        assert.equal(replaced.outcome, 'rejected');
        assert.equal(replaced.reason, 'superseded');
        assert.deepEqual(await deviceRow(device), before.device);
      },
    );

    await check(
      'a verify lease that lapses in a device lock wait changes nothing',
      async () => {
        const device = await makeDevice('b6b-lapsed');
        const job = await makeSettledBatch({ itemCount: 2, leaseSeconds: 1 });
        const observedAt = await testTime(60);
        const entity = {
          operationNumber: 1,
          deviceId: device,
          source: 'read-back',
          observedAt,
          values: { annotatedLocation: 'B6B lapsed value' },
        };
        const before = {
          batch: await batchSnapshot(job.jobId, 0),
          job: await jobSnapshot(job.jobId),
          device: await deviceRow(device),
          overlays: await overlayCount(),
          publications: await publicationCount(job.jobId),
          reconcileAudit: await auditCount(job.jobId, 'reconcile-result'),
        };
        const artifact = await makeArtifact();
        const holder = await connect('cc-migrator', 'cc-app');
        const publisher = await connect('cc-app', 'cc-app');
        const publisherPid = await backendPid(publisher);
        let pending = null;
        try {
          await holder.query('BEGIN');
          await holder.query(
            'SELECT 1 FROM cc.devices WHERE customer_id=$1 AND device_id=$2 FOR UPDATE',
            [customer, device],
          );
          pending = publishOn(
            publisher,
            job.jobId,
            0,
            job.attempt,
            2,
            artifact,
            counts({ succeeded: 2 }),
            [entity],
          );
          pending.catch(() => undefined);
          assert.equal(
            await waitBlocked(publisherPid),
            true,
            'The publish waits on the device row.',
          );
          await sleep(1300);
          await holder.query('ROLLBACK');
          const answer = await pending;
          assert.equal(answer.outcome, 'rejected');
          assert.equal(answer.reason, 'lease-expired');
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          await pending?.catch(() => undefined);
          await Promise.allSettled([holder.end(), publisher.end()]);
        }
        assert.deepEqual(await batchSnapshot(job.jobId, 0), before.batch);
        assert.deepEqual(await jobSnapshot(job.jobId), before.job);
        assert.deepEqual(await deviceRow(device), before.device);
        assert.equal(await overlayCount(), before.overlays);
        assert.equal(await publicationCount(job.jobId), before.publications);
        assert.equal(
          await auditCount(job.jobId, 'reconcile-result'),
          before.reconcileAudit,
        );
      },
    );

    await check(
      'the application role executes every new function and another role is refused',
      async () => {
        for (const signature of [
          'cc.request_job_batch_cancel(uuid,integer,text,text,uuid)',
          'cc.claim_job_batch_verification(text,uuid,integer,integer,uuid)',
          'cc.read_job_batch_verification(text,uuid,integer,uuid)',
          'cc.renew_job_batch_verification(text,uuid,integer,uuid)',
          'cc.publish_job_batch_reconcile(text,uuid,integer,uuid,integer,text,jsonb,jsonb)',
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
        // The entity application is the private helper of the publish.
        assert.equal(
          (
            await adminRow(
              'SELECT has_function_privilege($1,$2,$3) AS granted',
              [
                'cc-app',
                'cc.apply_job_batch_reconcile_entities(text,uuid,integer,jsonb)',
                'EXECUTE',
              ],
            )
          ).granted,
          false,
        );
        const role = `cc-b6b-probe-${randomUUID().slice(0, 8)}`;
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
            const owner = await makePrincipal({
              grants: [district('jobs:read')],
            });
            const job = await makeJob({
              requestedBy: owner.id,
              batches: 1,
              itemCount: 1,
            });
            const displayId = job.displayId;
            for (const [text, values] of [
              [
                'SELECT cc.request_job_batch_cancel($1,$2,$3,$4,$5)',
                [randomUUID(), 1, customer, displayId, randomUUID()],
              ],
              [
                'SELECT cc.claim_job_batch_verification($1,$2,$3,$4,$5)',
                [customer, randomUUID(), 0, 1, randomUUID()],
              ],
              [
                'SELECT cc.read_job_batch_verification($1,$2,$3,$4)',
                [customer, randomUUID(), 0, randomUUID()],
              ],
              [
                'SELECT cc.renew_job_batch_verification($1,$2,$3,$4)',
                [customer, randomUUID(), 0, randomUUID()],
              ],
              [
                'SELECT cc.publish_job_batch_reconcile($1,$2,$3,$4,$5,$6,$7,$8)',
                [
                  customer,
                  randomUUID(),
                  0,
                  randomUUID(),
                  2,
                  'artifact',
                  JSON.stringify(counts()),
                  JSON.stringify([]),
                ],
              ],
            ])
              await assert.rejects(
                () => outsider.query(text, values),
                (error) => error.code === '42501',
              );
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
    if (lentEnvelope)
      await migrator
        .query('UPDATE cc.google_credentials SET envelope=NULL WHERE id=$1', [
          connection.credential_id,
        ])
        .catch(() => undefined);
    if (wasActive === false)
      await migrator
        .query('UPDATE cc.google_connection SET active=false')
        .catch(() => undefined);
  }
  return results;
}
