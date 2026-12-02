import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// The batch runner SQL checks of card B5a: the run read of addendum section 6.1, the result publish
// and its EntityCache application of sections 6.3 and 9, the graceful stop of section 6.4, the job
// failure of design section 7.2, the retention of section 2.5, the poll start of section 6.6 step 4,
// and the grants of the new functions. Every check reports its own name, like the other integration
// files.
export async function qualifyJobBatchRunner({
  runtime,
  migrator,
  connect,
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
  // A preceding suite can leave the active credential in the key-unavailable state of the
  // credential lifecycle, with a null envelope. The read answers the envelope of a live credential,
  // so this suite lends the active row the envelope of its customer's oldest usable credential and
  // restores the null at the end. The envelope check of 007 is structural, so the loan is valid.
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
  const previews = [];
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
  /**
   * Wait until a session of another connection blocks on a row lock. A blocked statement reports
   * its blockers through pg_blocking_pids, so a check never races a fixed sleep.
   */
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
    const previewMark = previews.length;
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
    // The overlay rows reference the job, so they leave first. Each check removes the rows it added,
    // so its jobs never hold jobs_one_running for the next check.
    const removedDevices = devices.splice(deviceMark);
    for (const deviceId of removedDevices)
      await migrator
        .query(
          'DELETE FROM cc.device_write_overlays WHERE customer_id=$1 AND device_id=$2',
          [customer, deviceId],
        )
        .catch(() => undefined);
    const removedJobs = jobs.splice(jobMark);
    if (removedJobs.length)
      await migrator
        .query(
          'UPDATE cc.device_update_previews SET job_id=NULL WHERE job_id=ANY($1::uuid[])',
          [removedJobs],
        )
        .catch(() => undefined);
    for (const jobId of removedJobs)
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
    const id = `batch-runner-${randomUUID()}`;
    await admin(
      `INSERT INTO cc.artifacts(id,backend,locator,schema_version,attempt_id)
        VALUES($1,'s3',gen_random_uuid()::text,1,$2)`,
      [id, randomUUID()],
    );
    artifacts.push(id);
    return id;
  };
  /** One published job file: ready, inactive, with a digest and a size. */
  const publishArtifact = async () => {
    const id = `batch-runner-${randomUUID()}`;
    await admin(
      `INSERT INTO cc.artifacts(id,backend,locator,schema_version,attempt_id,sha256,size_bytes,
        publication_state,active,reference_count)
      VALUES($1,'s3',gen_random_uuid()::text,1,$2,$3,1,'ready',false,0)`,
      [id, randomUUID(), 'a'.repeat(64)],
    );
    artifacts.push(id);
    return id;
  };
  /** One device with its current values and their stamps. The stamp comes from the test clock. */
  const makeDevice = async (
    id,
    {
      annotatedLocation = 'B5A location',
      assetTag = 'B5A asset',
      annotatedUser = 'b5a@example.org',
      notes = 'B5A notes',
      orgUnitPath = '/B5A School',
      status = 'ACTIVE',
      stamp = null,
      presenceSeconds = null,
      removed = false,
      removedSeconds = null,
    } = {},
  ) => {
    const observed = stamp ?? (await testTime(-3600));
    // The presence observation is `last_entity_sync`: the newest list answer for the row. The
    // removal fence compares a 404 against it.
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
      VALUES($1,$2,$3,'B5A model',$4,$5,$6,$7,$8,$9,COALESCE($11::timestamptz,clock_timestamp()),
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
  };
  const actionOf = {
    'device-update': 'annotated-location',
    'device-command': 'reboot',
    'device-status': 'disable',
  };
  const actionGrant = {
    'annotated-location': 'devices:write',
    reboot: 'devices:commands',
    disable: 'devices:status',
    deprovision: 'devices:deprovision',
  };
  /** A confirmer with the two write action grants of its device write action. */
  const makeConfirmer = async (action = 'annotated-location') => {
    const id = randomUUID();
    await admin(
      `INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled)
        VALUES($1,'job-batch-runner',$2,$2,true)`,
      [id, `${randomUUID()}@example.org`],
    );
    principals.push(id);
    for (const granted of ['devices:bulk-actions', actionGrant[action]])
      await admin(
        'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
        [
          id,
          granted,
          JSON.stringify({ kind: 'district', customerId: customer }),
        ],
      );
    const row = await adminRow(
      'SELECT permission_version FROM cc.application_principals WHERE id=$1',
      [id],
    );
    return { id, version: row.permission_version, action };
  };
  /**
   * A pipeline job with its pending batches. Tests insert pipeline jobs directly. A device write job
   * also gets the frozen preview and detail row that the read and the claim use.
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
    action,
    deprovisionReason = null,
    subject = 'runner@example.org',
  } = {}) => {
    const jobId = randomUUID();
    const [label, sequence] = prefix[kind];
    const total = targetCount ?? batches * itemCount;
    const resolvedAction = action ?? actionOf[kind];
    const confirmer = await makeConfirmer(resolvedAction);
    const plan = pipeline && resolvedAction && batches > 0;
    if (plan) {
      // The production planner writes the header, the detail row, and the pending batches. The
      // fixture names no detail column, so the suite survives the removal of card B10e.
      const previewId = randomUUID();
      await admin(
        `INSERT INTO cc.device_update_previews(preview_id,display_id,customer_id,created_by,
          permission_version,generation,action,action_version,selected,eligible,unchanged,excluded,
          deprovision_reason,manifest_digest,expires_at)
        VALUES($1,cc.job_display_id('PV',nextval('cc.preview_number_pv')),$2,$3,$4,$5,$6,1,$7,$7,0,0,
          $8,'manifest-digest',clock_timestamp()+interval '1 hour')`,
        [
          previewId,
          customer,
          confirmer.id,
          confirmer.version,
          generation,
          resolvedAction,
          batches * itemCount,
          deprovisionReason,
        ],
      );
      previews.push(previewId);
      await admin(
        `INSERT INTO cc.device_update_preview_targets(preview_id,ordinal,device_id,serial_number,
          org_unit_path,observed_value,observed_at,disposition)
        SELECT $1::uuid,g.ordinal,'runner-target-'||$1::text||'-'||g.ordinal,'SN-runner-'||g.ordinal,
          '/B5A School','ACTIVE',clock_timestamp(),'eligible'
        FROM generate_series(0,$2::integer-1) g(ordinal)`,
        [previewId, batches * itemCount],
      );
      const planBatches = [];
      for (let index = 0; index < batches; index += 1)
        planBatches.push({
          batch: index,
          firstItem: index * itemCount + 1,
          itemCount,
          inputArtifactId: await publishArtifact(),
        });
      const manifest = await publishArtifact();
      await adminRow(
        `SELECT cc.create_job_plan($1::text,$2::uuid,$3::uuid,$4::uuid,$5::integer,$6::uuid,
          $7::text,$8::integer,$9::jsonb) AS result`,
        [
          customer,
          previewId,
          jobId,
          confirmer.id,
          confirmer.version,
          randomUUID(),
          manifest,
          itemCount,
          JSON.stringify(planBatches),
        ],
      );
      // The fixture keeps the shape of a directly inserted job. The planner records one creation
      // publication and freezes the shared credential subject; the checks count later publications
      // alone and read the subject that the case sets.
      await admin('DELETE FROM cc.job_publications WHERE job_id=$1', [jobId]);
      await admin(
        'UPDATE cc.device_update_jobs SET delegated_subject=$2 WHERE job_id=$1',
        [jobId, subject],
      );
      await admin(
        `UPDATE cc.jobs SET status=$2,failure=$3,target_count=$4,
          cancel_requested_at=CASE WHEN $5 THEN clock_timestamp() ELSE NULL END,
          cancel_requested_by=CASE WHEN $5 THEN $6::uuid ELSE NULL END
        WHERE job_id=$1`,
        [jobId, status, failure, total, cancel, confirmer.id],
      );
    } else {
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
          confirmer.id,
          generation,
          total,
          randomUUID(),
          itemCount,
          pipeline ? batches : null,
          failure,
          cancel,
        ],
      );
      for (let index = 0; index < batches; index += 1) {
        const input = await makeArtifact();
        await admin(
          `INSERT INTO cc.job_batches(job_id,batch,first_item,item_count,input_artifact_id,status)
            VALUES($1,$2,$3,$4,$5,'pending')`,
          [jobId, index, index * itemCount + 1, itemCount, input],
        );
      }
    }
    jobs.push(jobId);
    return jobId;
  };
  const reserve = (concurrency = 2) =>
    result('SELECT cc.reserve_job_batches($1,$2) AS result', [
      customer,
      concurrency,
    ]);
  const claim = (jobId, batch, attempt) =>
    result('SELECT cc.claim_job_batch($1,$2,$3,$4,$5) AS result', [
      customer,
      jobId,
      batch,
      attempt,
      `claim-execution-${randomUUID()}`,
    ]);
  const readRun = (jobId, batch, attempt) =>
    result('SELECT cc.read_job_batch_run($1,$2,$3,$4) AS result', [
      customer,
      jobId,
      batch,
      attempt,
    ]);
  const publishValues = (
    jobId,
    batch,
    attempt,
    version,
    artifactId,
    counts,
    final,
    entities,
    nextPollAt = null,
  ) => [
    customer,
    jobId,
    batch,
    attempt,
    version,
    artifactId,
    JSON.stringify(counts),
    final,
    nextPollAt,
    JSON.stringify(entities),
  ];
  const publishSql =
    'SELECT cc.publish_job_batch_result($1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz,$10) AS result';
  const publishResult = (
    jobId,
    batch,
    attempt,
    version,
    artifactId,
    counts,
    final,
    entities,
    nextPollAt = null,
  ) =>
    result(
      publishSql,
      publishValues(
        jobId,
        batch,
        attempt,
        version,
        artifactId,
        counts,
        final,
        entities,
        nextPollAt,
      ),
    );
  const publishOn = (client, ...args) =>
    callOn(client, publishSql, publishValues(...args));
  const publishVersionValues = (
    jobId,
    batch,
    attempt,
    version,
    artifactId,
    counts,
    final,
    nextPollAt = null,
  ) => [
    customer,
    jobId,
    batch,
    attempt,
    version,
    artifactId,
    JSON.stringify(counts),
    final,
    nextPollAt,
  ];
  const publishVersionOn = (client, ...args) =>
    callOn(
      client,
      'SELECT cc.publish_job_batch_version($1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz) AS result',
      publishVersionValues(...args),
    );
  const release = (jobId, batch, attempt) =>
    result('SELECT cc.release_job_batch($1,$2,$3,$4) AS result', [
      customer,
      jobId,
      batch,
      attempt,
    ]);
  const recordFailureSql =
    'SELECT cc.record_job_batch_failure($1,$2,$3,$4,$5,$6) AS result';
  const recordFailure = (jobId, batch, attempt, failure, scope = null) =>
    result(recordFailureSql, [customer, jobId, batch, attempt, failure, scope]);
  const recordFailureOn = (client, ...args) =>
    callOn(client, recordFailureSql, [customer, ...args]);
  const readRunSql = 'SELECT cc.read_job_batch_run($1,$2,$3,$4) AS result';
  const readRunOn = (client, jobId, batch, attempt) =>
    callOn(client, readRunSql, [customer, jobId, batch, attempt]);
  const startPolls = () =>
    result('SELECT cc.start_job_batch_polls($1) AS result', [customer]);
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
  const batchRow = (jobId, batch) =>
    adminRow('SELECT * FROM cc.job_batches WHERE job_id=$1 AND batch=$2', [
      jobId,
      batch,
    ]);
  /** The lease deadline of the attempt or the poll, in epoch milliseconds. */
  const leaseMs = async (jobId, batch, poll) =>
    Number(
      (
        await adminRow(
          poll
            ? `SELECT floor(extract(epoch FROM poll_lease_expires_at)*1000)::bigint AS ms
                FROM cc.job_batches WHERE job_id=$1 AND batch=$2`
            : `SELECT floor(extract(epoch FROM lease_expires_at)*1000)::bigint AS ms
                FROM cc.job_batches WHERE job_id=$1 AND batch=$2`,
          [jobId, batch],
        )
      ).ms,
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
  const detailSnapshot = (jobId) =>
    adminRow(
      'SELECT to_jsonb(u) AS row FROM cc.device_update_jobs u WHERE u.job_id=$1',
      [jobId],
    ).then((row) => row?.row ?? null);
  const deviceSnapshot = (deviceId) =>
    adminRow(
      'SELECT to_jsonb(d) AS row FROM cc.devices d WHERE d.customer_id=$1 AND d.device_id=$2',
      [customer, deviceId],
    ).then((row) => row.row);
  const overlayRows = (deviceId) =>
    adminRow(
      `SELECT COALESCE(jsonb_agg(jsonb_build_object('field',o.field,'value',o.value,
          'observedAt',o.observed_at,'source',o.source,'jobId',o.job_id,
          'operationNumber',o.operation_number,'expiresAt',o.expires_at)
        ORDER BY o.field),'[]'::jsonb) AS rows
        FROM cc.device_write_overlays o WHERE o.customer_id=$1 AND o.device_id=$2`,
      [customer, deviceId],
    ).then((row) => row.rows);
  const publicationCount = async (jobId) =>
    (
      await adminRow(
        'SELECT count(*)::integer AS n FROM cc.job_publications WHERE job_id=$1',
        [jobId],
      )
    ).n;
  const publicationRows = (jobId) =>
    admin(
      `SELECT publication_id::text AS publication_id,revision::integer AS revision,
        status_changed,device_ids,removed_ids,batch
        FROM cc.job_publications WHERE job_id=$1
        ORDER BY cc.job_publications.publication_id`,
      [jobId],
    );
  const artifactRow = (id) =>
    adminRow(
      'SELECT id,retention_until,retention_until::text AS retention_text FROM cc.artifacts WHERE id=$1',
      [id],
    );
  const auditRows = async (jobId, role) =>
    (
      await adminRow(
        'SELECT count(*)::integer AS n FROM cc.job_audit_files WHERE job_id=$1 AND role=$2',
        [jobId, role],
      )
    ).n;
  /** A due poll schedule on one batch, or a live poll lease, for the poll start and publish checks. */
  const schedulePoll = (
    jobId,
    batch,
    { dueSeconds = 0, leaseSeconds = null, attempt = null } = {},
  ) =>
    admin(
      `UPDATE cc.job_batches SET status='awaiting-devices',
        next_poll_at=clock_timestamp()+($3||' seconds')::interval,
        poll_attempt=$4,
        poll_lease_expires_at=CASE WHEN $5::integer IS NULL THEN NULL
          ELSE clock_timestamp()+($5||' seconds')::interval END
        WHERE job_id=$1 AND batch=$2`,
      [jobId, batch, String(dueSeconds), attempt, leaseSeconds],
    );
  const expireLease = (jobId, batch, seconds = 31) =>
    admin(
      `UPDATE cc.job_batches SET lease_expires_at=clock_timestamp()-($3||' seconds')::interval
        WHERE job_id=$1 AND batch=$2`,
      [jobId, batch, String(seconds)],
    );
  const expirePollLease = (jobId, batch) =>
    admin(
      `UPDATE cc.job_batches SET poll_lease_expires_at=clock_timestamp()-interval '1 second'
        WHERE job_id=$1 AND batch=$2`,
      [jobId, batch],
    );

  try {
    await check(
      'the run read answers the credential, the subject, the action, and the Deprovision reason',
      async () => {
        const jobId = await makeJob({
          kind: 'device-update',
          batches: 1,
          itemCount: 4,
        });
        const [reserved] = await reserve(1);
        assert.equal(reserved.jobId, jobId);
        const claimed = await claim(jobId, 0, reserved.attemptId);
        assert.equal(claimed.outcome, 'claimed');
        const answer = await readRun(jobId, 0, reserved.attemptId);
        assert.equal(answer.outcome, 'ready');
        assert.equal(answer.poll, false);
        assert.equal(answer.customerId, customer);
        assert.equal(answer.jobId, jobId);
        assert.equal(answer.batch, 0);
        assert.equal(answer.attemptId, reserved.attemptId);
        assert.equal(answer.generation, generation);
        assert.equal(answer.credentialId, connection.credential_id);
        assert.deepEqual(answer.envelope, credential.envelope);
        assert.equal(answer.hasCredential, true);
        assert.equal(
          Date.parse(answer.leaseExpiresAt),
          await leaseMs(jobId, 0, false),
          'the runner answer names the attempt lease.',
        );
        assert.equal(answer.delegatedSubject, 'runner@example.org');
        assert.equal(answer.action, 'annotated-location');
        assert.equal(answer.deprovisionReason, null);
      },
    );

    await check(
      'the run read answers a Deprovision action and its frozen reason',
      async () => {
        const jobId = await makeJob({
          kind: 'device-update',
          batches: 1,
          itemCount: 4,
          action: 'deprovision',
          deprovisionReason: 'DEPROVISION_REASON_RETIRING_DEVICE',
        });
        const [reserved] = await reserve(1);
        assert.equal(
          (await claim(jobId, 0, reserved.attemptId)).outcome,
          'claimed',
        );
        const answer = await readRun(jobId, 0, reserved.attemptId);
        assert.equal(answer.outcome, 'ready');
        assert.equal(answer.action, 'deprovision');
        assert.equal(
          answer.deprovisionReason,
          'DEPROVISION_REASON_RETIRING_DEVICE',
        );
      },
    );

    await check(
      'a live poll attempt reads the same answer, and a replaced or lapsed attempt is superseded',
      async () => {
        // The poll path of an awaiting-devices batch.
        const pollJob = await makeJob({
          kind: 'device-command',
          status: 'awaiting-devices',
          batches: 1,
          itemCount: 4,
        });
        const pollAttempt = randomUUID();
        await schedulePoll(pollJob, 0, {
          dueSeconds: -1,
          leaseSeconds: 300,
          attempt: pollAttempt,
        });
        const pollArtifact = await makeArtifact();
        await admin(
          'UPDATE cc.job_batches SET result_artifact_id=$3,result_version=7 WHERE job_id=$1 AND batch=$2',
          [pollJob, 0, pollArtifact],
        );
        const polled = await readRun(pollJob, 0, pollAttempt);
        assert.equal(polled.outcome, 'ready');
        assert.equal(polled.poll, true);
        assert.equal(polled.attemptId, pollAttempt);
        assert.equal(polled.resultArtifactId, pollArtifact);
        assert.equal(polled.resultVersion, 7);
        assert.equal(polled.hasCredential, true);
        assert.equal(polled.generation, generation);
        assert.equal(
          Date.parse(polled.leaseExpiresAt),
          await leaseMs(pollJob, 0, true),
          'the poll answer names the poll lease.',
        );
        assert.deepEqual(polled.envelope, credential.envelope);
        assert.equal(polled.delegatedSubject, 'runner@example.org');
        assert.equal(polled.action, 'reboot');
        assert.equal(polled.deprovisionReason, null);
        // A replaced poll attempt and a lapsed poll lease both answer superseded.
        assert.equal(
          (await readRun(pollJob, 0, randomUUID())).outcome,
          'superseded',
        );
        await expirePollLease(pollJob, 0);
        assert.equal(
          (await readRun(pollJob, 0, pollAttempt)).outcome,
          'superseded',
        );

        // The runner path of a running batch: a pending batch, a replaced attempt, a lapsed lease,
        // and a settled batch all answer superseded.
        const runJob = await makeJob({ batches: 1, itemCount: 4 });
        assert.equal(
          (await readRun(runJob, 0, randomUUID())).outcome,
          'superseded',
          'A pending batch answers superseded.',
        );
        const [reserved] = await reserve(1);
        assert.equal(reserved.jobId, runJob);
        await claim(runJob, 0, reserved.attemptId);
        assert.equal(
          (await readRun(runJob, 0, randomUUID())).outcome,
          'superseded',
        );
        // The recovery grace is 30 seconds, so the lapsed lease must be older than it.
        await expireLease(runJob, 0, 31);
        assert.equal(
          (await readRun(runJob, 0, reserved.attemptId)).outcome,
          'superseded',
        );
        // The recovery returns the batch to pending, and the next attempt settles it.
        assert.deepEqual(
          await result('SELECT cc.recover_job_batches($1) AS result', [
            customer,
          ]),
          [],
        );
        const [again] = await reserve(1);
        assert.equal(
          (await claim(runJob, 0, again.attemptId)).outcome,
          'claimed',
        );
        const settledArtifact = await makeArtifact();
        const settled = await publishResult(
          runJob,
          0,
          again.attemptId,
          1,
          settledArtifact,
          counts({ succeeded: 4 }),
          true,
          [],
        );
        assert.equal(settled.outcome, 'published');
        assert.equal(settled.batchStatus, 'settled');
        assert.equal(
          (await readRun(runJob, 0, again.attemptId)).outcome,
          'superseded',
        );
      },
    );

    await check(
      'a published round writes the device row, its stamp, and its overlay by the stamp rule',
      async () => {
        const jobId = await makeJob({ batches: 1, itemCount: 3 });
        const [reserved] = await reserve(1);
        await claim(jobId, 0, reserved.attemptId);
        const revisionStart = (await jobSnapshot(jobId)).revision;
        // The first claim records the start publication, so each publish adds one row above this.
        const claimCount = await publicationCount(jobId);
        const older = await testTime(-3600);
        const deviceId = await makeDevice('b5a-round-device', { stamp: older });
        const first = await testTime(-1800);
        const second = await testTime(-300);
        const round = await testTime(-2700);
        const version1 = await makeArtifact();
        const published = await publishResult(
          jobId,
          0,
          reserved.attemptId,
          1,
          version1,
          counts({ succeeded: 1, unknown: 2 }),
          false,
          [
            {
              operationNumber: 1,
              deviceId,
              source: 'write-response',
              observedAt: first,
              values: { annotatedLocation: 'B5A new', notes: 'B5A new notes' },
            },
          ],
        );
        assert.equal(published.outcome, 'published');
        assert.deepEqual(published.published, [deviceId]);
        assert.deepEqual(published.removed, []);
        assert.equal(published.publication.batch, 0);
        const stamped = await adminRow(
          `SELECT annotated_location='B5A new' AS location,
            notes='B5A new notes' AS notes,
            annotated_location_observed_at=$2::timestamptz AS location_stamp,
            notes_observed_at=$2::timestamptz AS notes_stamp,
            asset_tag='B5A asset' AS asset_stays,
            asset_tag_observed_at=$3::timestamptz AS asset_stamp,
            org_unit_path='/B5A School' AS path_stays
            FROM cc.devices WHERE customer_id=$1 AND device_id=$4`,
          [customer, first, older, deviceId],
        );
        assert.equal(stamped.location, true);
        assert.equal(stamped.notes, true);
        assert.equal(stamped.location_stamp, true);
        assert.equal(stamped.notes_stamp, true);
        assert.equal(stamped.asset_stays, true);
        assert.equal(stamped.asset_stamp, true);
        assert.equal(stamped.path_stays, true);
        const overlays = await overlayRows(deviceId);
        assert.equal(overlays.length, 2);
        for (const overlay of overlays) {
          assert.equal(overlay.jobId, jobId);
          assert.equal(overlay.operationNumber, 1);
          assert.equal(overlay.source, 'write-response');
        }
        const overlayTimes = await adminRow(
          `SELECT bool_and(o.expires_at=o.observed_at+interval '36 hours') AS expiry
            FROM cc.device_write_overlays o WHERE o.customer_id=$1 AND o.device_id=$2`,
          [customer, deviceId],
        );
        assert.equal(overlayTimes.expiry, true);
        const publication = await adminRow(
          'SELECT device_ids,batch FROM cc.job_publications WHERE job_id=$1 ORDER BY publication_id DESC LIMIT 1',
          [jobId],
        );
        assert.deepEqual(publication.device_ids, [deviceId]);
        assert.equal(publication.batch, 0);
        // One publication row per publish, one revision advance, and the answer names that row.
        assert.equal(await publicationCount(jobId), claimCount + 1);
        assert.equal((await jobSnapshot(jobId)).revision, revisionStart + 1);
        assert.equal(
          String(published.publication.publicationId),
          (await publicationRows(jobId))[claimCount].publication_id,
        );
        // An older observation changes no field, no stamp, and no overlay.
        const version2 = await makeArtifact();
        const stale = await publishResult(
          jobId,
          0,
          reserved.attemptId,
          2,
          version2,
          counts({ succeeded: 1, unknown: 2 }),
          false,
          [
            {
              operationNumber: 1,
              deviceId,
              source: 'read-back',
              observedAt: round,
              values: {
                annotatedLocation: 'B5A stale',
                notes: 'B5A stale notes',
              },
            },
          ],
        );
        assert.equal(stale.outcome, 'published');
        assert.deepEqual(stale.published, []);
        assert.deepEqual(stale.removed, []);
        const afterStale = await adminRow(
          `SELECT annotated_location,notes,annotated_location_observed_at::text AS stamp,
            asset_tag FROM cc.devices WHERE customer_id=$1 AND device_id=$2`,
          [customer, deviceId],
        );
        assert.equal(afterStale.annotated_location, 'B5A new');
        assert.equal(afterStale.notes, 'B5A new notes');
        const afterOverlays = await overlayRows(deviceId);
        assert.deepEqual(
          afterOverlays,
          overlays,
          'The overlays keep the first round.',
        );
        // The stale round still records its own publication row and advances the revision once.
        assert.equal(await publicationCount(jobId), claimCount + 2);
        assert.equal((await jobSnapshot(jobId)).revision, revisionStart + 2);
        assert.deepEqual(
          (await publicationRows(jobId))[claimCount + 1].device_ids,
          [],
          'The stale round publishes no device.',
        );
        // A newer observation replaces the field and its overlay.
        const version3 = await makeArtifact();
        const newer = await publishResult(
          jobId,
          0,
          reserved.attemptId,
          3,
          version3,
          counts({ succeeded: 1, unknown: 2 }),
          false,
          [
            {
              operationNumber: 1,
              deviceId,
              source: 'read-back',
              observedAt: second,
              values: { annotatedLocation: 'B5A newer' },
            },
          ],
        );
        assert.equal(newer.outcome, 'published');
        assert.deepEqual(newer.published, [deviceId]);
        const replaced = await adminRow(
          `SELECT annotated_location='B5A newer' AS location,
            annotated_location_observed_at=$2::timestamptz AS stamp,
            notes='B5A new notes' AS notes
            FROM cc.devices WHERE customer_id=$1 AND device_id=$3`,
          [customer, second, deviceId],
        );
        assert.equal(replaced.location, true);
        assert.equal(replaced.stamp, true);
        assert.equal(replaced.notes, true);
        const replacedOverlay = await adminRow(
          `SELECT value,source,operation_number FROM cc.device_write_overlays o
            WHERE o.customer_id=$1 AND o.device_id=$2 AND o.field='annotatedLocation'`,
          [customer, deviceId],
        );
        assert.equal(replacedOverlay.value, 'B5A newer');
        assert.equal(replacedOverlay.source, 'read-back');
        assert.equal(replacedOverlay.operation_number, 1);
        assert.equal(await publicationCount(jobId), claimCount + 3);
        assert.equal((await jobSnapshot(jobId)).revision, revisionStart + 3);
        assert.deepEqual(
          (await publicationRows(jobId))[claimCount + 2].device_ids,
          [deviceId],
        );
      },
    );

    await check(
      'a read-back 404 soft-deletes its device, and one publication row names the removed IDs',
      async () => {
        const jobId = await makeJob({ batches: 1, itemCount: 3 });
        const [reserved] = await reserve(1);
        await claim(jobId, 0, reserved.attemptId);
        const kept = await makeDevice('b5a-404-kept');
        const gone = await makeDevice('b5a-404-gone');
        // The read-back answer lands after the device existed, so its absence is newer than the
        // presence observation of the row.
        const observed = await testTime(5);
        const artifact = await makeArtifact();
        const revisionBefore = (await jobSnapshot(jobId)).revision;
        const claimCount = await publicationCount(jobId);
        const answer = await publishResult(
          jobId,
          0,
          reserved.attemptId,
          1,
          artifact,
          counts({ succeeded: 2, failed: 1 }),
          true,
          [
            {
              operationNumber: 1,
              deviceId: kept,
              source: 'write-response',
              observedAt: observed,
              values: { status: 'DISABLED' },
            },
            {
              operationNumber: 2,
              deviceId: gone,
              source: 'read-back',
              observedAt: observed,
              removed: true,
            },
          ],
        );
        assert.equal(answer.outcome, 'published');
        assert.deepEqual(answer.published, [kept]);
        assert.deepEqual(answer.removed, [gone]);
        assert.equal(answer.batchStatus, 'settled');
        const removed = await adminRow(
          'SELECT removed_at IS NOT NULL AS removed FROM cc.devices WHERE customer_id=$1 AND device_id=$2',
          [customer, gone],
        );
        assert.equal(removed.removed, true);
        const keptRow = await adminRow(
          `SELECT status,status_observed_at=$2::timestamptz AS stamp FROM cc.devices
            WHERE customer_id=$1 AND device_id=$3`,
          [customer, observed, kept],
        );
        assert.equal(keptRow.status, 'DISABLED');
        assert.equal(keptRow.stamp, true);
        assert.deepEqual(await overlayRows(gone), []);
        const keptOverlays = await overlayRows(kept);
        assert.equal(keptOverlays.length, 1);
        assert.equal(keptOverlays[0].field, 'status');
        assert.equal(keptOverlays[0].value, 'DISABLED');
        const publication = await adminRow(
          `SELECT publication_id::text AS publication_id,device_ids,removed_ids,batch
            FROM cc.job_publications
            WHERE job_id=$1
            ORDER BY cc.job_publications.publication_id DESC LIMIT 1`,
          [jobId],
        );
        assert.deepEqual(publication.device_ids, [kept]);
        assert.deepEqual(publication.removed_ids, [gone]);
        assert.equal(publication.batch, 0);
        // One publication row carries this final version, and the revision advances once.
        assert.equal(
          String(answer.publication.publicationId),
          publication.publication_id,
        );
        assert.equal(await publicationCount(jobId), claimCount + 1);
        assert.equal((await jobSnapshot(jobId)).revision, revisionBefore + 1);
        assert.equal(await auditRows(jobId, 'batch-result'), 1);
      },
    );

    await check(
      'a rejected publish changes no device row, overlay, counter, or publication row',
      async () => {
        const jobId = await makeJob({ batches: 1, itemCount: 3 });
        const [reserved] = await reserve(1);
        await claim(jobId, 0, reserved.attemptId);
        const deviceId = await makeDevice('b5a-rejected');
        const observed = await testTime(-600);
        const artifact = await makeArtifact();
        const before = {
          device: await deviceSnapshot(deviceId),
          overlays: await overlayRows(deviceId),
          batch: await batchSnapshot(jobId, 0),
          job: await jobSnapshot(jobId),
          publications: await publicationCount(jobId),
        };
        const rejected = await publishResult(
          jobId,
          0,
          randomUUID(),
          1,
          artifact,
          counts({ succeeded: 1, unknown: 2 }),
          false,
          [
            {
              operationNumber: 1,
              deviceId,
              source: 'write-response',
              observedAt: observed,
              values: { annotatedLocation: 'B5A rejected' },
            },
          ],
        );
        assert.deepEqual(rejected, {
          outcome: 'rejected',
          reason: 'superseded',
        });
        assert.deepEqual(await deviceSnapshot(deviceId), before.device);
        assert.deepEqual(await overlayRows(deviceId), before.overlays);
        assert.deepEqual(await batchSnapshot(jobId, 0), before.batch);
        assert.deepEqual(await jobSnapshot(jobId), before.job);
        assert.equal(await publicationCount(jobId), before.publications);
        // A malformed element rejects before any lock.
        const element = {
          operationNumber: 1,
          deviceId,
          source: 'write-response',
          observedAt: observed,
          values: { annotatedLocation: 'B5A rejected' },
        };
        const invalid = [
          ['not an array', { element }],
          ['an over-long list', Array.from({ length: 1001 }, () => element)],
          ['an operation below one', [{ ...element, operationNumber: 0 }]],
          ['an unknown field', [{ ...element, values: { accessType: 'x' } }]],
          ['an unknown source', [{ ...element, source: 'refresh-read' }]],
          ['a removal outside a read-back', [{ ...element, removed: true }]],
          [
            'a removal with values',
            [{ ...element, source: 'read-back', removed: true }],
          ],
          [
            'neither values nor a removal',
            [
              {
                operationNumber: 1,
                deviceId,
                source: 'read-back',
                observedAt: observed,
              },
            ],
          ],
          ['an empty value object', [{ ...element, values: {} }]],
          [
            'a bad observation time',
            [{ ...element, observedAt: 'not-a-time' }],
          ],
          [
            'an over-long device ID',
            [{ ...element, deviceId: 'x'.repeat(129) }],
          ],
        ];
        for (const [label, entities] of invalid) {
          await assert.rejects(
            publishResult(
              jobId,
              0,
              reserved.attemptId,
              1,
              artifact,
              counts({ succeeded: 1, unknown: 2 }),
              false,
              entities,
            ),
            (error) => error.code === '22023',
            label,
          );
          assert.deepEqual(
            await deviceSnapshot(deviceId),
            before.device,
            label,
          );
          assert.deepEqual(await overlayRows(deviceId), before.overlays, label);
          assert.deepEqual(await batchSnapshot(jobId, 0), before.batch, label);
          assert.deepEqual(await jobSnapshot(jobId), before.job, label);
          assert.equal(
            await publicationCount(jobId),
            before.publications,
            label,
          );
        }
      },
    );

    await check(
      'an operation outside the batch raises and the round rolls back',
      async () => {
        const jobId = await makeJob({ batches: 1, itemCount: 3 });
        const [reserved] = await reserve(1);
        await claim(jobId, 0, reserved.attemptId);
        const deviceId = await makeDevice('b5a-outside');
        const observed = await testTime(-600);
        const artifact = await makeArtifact();
        const before = {
          device: await deviceSnapshot(deviceId),
          batch: await batchSnapshot(jobId, 0),
          job: await jobSnapshot(jobId),
          publications: await publicationCount(jobId),
        };
        await assert.rejects(
          publishResult(
            jobId,
            0,
            reserved.attemptId,
            1,
            artifact,
            counts({ succeeded: 1, unknown: 2 }),
            false,
            [
              {
                operationNumber: 4,
                deviceId,
                source: 'write-response',
                observedAt: observed,
                values: { annotatedLocation: 'B5A outside' },
              },
            ],
          ),
          (error) => error.code === '22023',
        );
        assert.deepEqual(await deviceSnapshot(deviceId), before.device);
        assert.deepEqual(await batchSnapshot(jobId, 0), before.batch);
        assert.deepEqual(await jobSnapshot(jobId), before.job);
        assert.equal(await publicationCount(jobId), before.publications);
      },
    );

    await check(
      'a replaced round version and a replaced poll version get the 24-hour retention',
      async () => {
        const jobId = await makeJob({ batches: 1, itemCount: 3 });
        const [reserved] = await reserve(1);
        await claim(jobId, 0, reserved.attemptId);
        const round1 = await makeArtifact();
        const round2 = await makeArtifact();
        const final = await makeArtifact();
        await publishResult(
          jobId,
          0,
          reserved.attemptId,
          1,
          round1,
          counts({ succeeded: 1, unknown: 2 }),
          false,
          [],
        );
        assert.equal((await artifactRow(round1)).retention_until, null);
        await publishResult(
          jobId,
          0,
          reserved.attemptId,
          2,
          round2,
          counts({ succeeded: 2, unknown: 1 }),
          false,
          [],
        );
        const retention = await adminRow(
          `SELECT a.retention_until IS NOT NULL AS kept,
            a.retention_until>clock_timestamp()+interval '23 hours 50 minutes' AS long_enough,
            a.retention_until<=clock_timestamp()+interval '24 hours 10 minutes' AS bounded
            FROM cc.artifacts a WHERE a.id=$1`,
          [round1],
        );
        assert.equal(retention.kept, true);
        assert.equal(retention.long_enough, true);
        assert.equal(retention.bounded, true);
        assert.equal((await artifactRow(round2)).retention_until, null);
        // The final version replaces the last round version and keeps a null retention.
        const settled = await publishResult(
          jobId,
          0,
          reserved.attemptId,
          3,
          final,
          counts({ succeeded: 3 }),
          true,
          [],
        );
        assert.equal(settled.outcome, 'published');
        assert.equal(settled.batchStatus, 'settled');
        assert.notEqual((await artifactRow(round2)).retention_until, null);
        assert.equal((await artifactRow(final)).retention_until, null);
        assert.equal(await auditRows(jobId, 'batch-result'), 1);
        // A final version that a later replacement supersedes keeps a null retention, because its
        // audit row marks it.
        const reconcile = await makeArtifact();
        await admin(
          `INSERT INTO cc.job_audit_files(job_id,role,batch,result_version,artifact_id)
            VALUES($1,'reconcile-result',0,4,$2)`,
          [jobId, reconcile],
        );
        await admin(
          'UPDATE cc.job_batches SET result_artifact_id=$2 WHERE job_id=$1 AND batch=0',
          [jobId, reconcile],
        );
        assert.equal((await artifactRow(final)).retention_until, null);
        // The poll path replaces a non-final poll version too.
        const pollJob = await makeJob({
          kind: 'device-command',
          status: 'awaiting-devices',
          batches: 1,
          itemCount: 3,
        });
        const pollAttempt = randomUUID();
        await schedulePoll(pollJob, 0, {
          dueSeconds: -1,
          leaseSeconds: 300,
          attempt: pollAttempt,
        });
        const poll1 = await makeArtifact();
        const poll2 = await makeArtifact();
        const scheduled = await testTime(15);
        await publishResult(
          pollJob,
          0,
          pollAttempt,
          1,
          poll1,
          counts({ issued: 1, unknown: 2 }),
          false,
          [],
          scheduled,
        );
        assert.equal((await artifactRow(poll1)).retention_until, null);
        // The poll publish clears the poll lease, so the next poll attempt is a new identity.
        const nextAttempt = randomUUID();
        await schedulePoll(pollJob, 0, {
          dueSeconds: -1,
          leaseSeconds: 300,
          attempt: nextAttempt,
        });
        const polled = await publishResult(
          pollJob,
          0,
          nextAttempt,
          2,
          poll2,
          counts({ issued: 1, succeeded: 2 }),
          false,
          [],
          scheduled,
        );
        assert.equal(polled.outcome, 'published');
        assert.equal(polled.batchStatus, 'awaiting-devices');
        assert.notEqual((await artifactRow(poll1)).retention_until, null);
        assert.equal((await artifactRow(poll2)).retention_until, null);
        // The B4 closing write replaces a version too, so the replaced artifact gets the retention.
        const closeJob = await makeJob({ batches: 1, itemCount: 3 });
        const oldVersion = await makeArtifact();
        const closedVersion = await makeArtifact();
        await admin(
          `UPDATE cc.job_batches SET status='running',close_reason='interrupted',
            result_artifact_id=$2,result_version=1,unknown=3
            WHERE job_id=$1 AND batch=0`,
          [closeJob, oldVersion],
        );
        const closed = await result(
          `SELECT cc.close_job_batch($1,$2,$3,$4,$5,$6,$7::timestamptz) AS result`,
          [
            customer,
            closeJob,
            0,
            2,
            closedVersion,
            JSON.stringify(counts({ unknown: 3 })),
            null,
          ],
        );
        assert.equal(closed.outcome, 'closed');
        assert.notEqual((await artifactRow(oldVersion)).retention_until, null);
        assert.equal((await artifactRow(closedVersion)).retention_until, null);
      },
    );

    await check(
      'three graceful stops do not reach the attempt limit, and a lost lease returns the batch to pending',
      async () => {
        const jobId = await makeJob({ batches: 1, itemCount: 3 });
        const artifactsSeen = [];
        for (let round = 1; round <= 3; round += 1) {
          const [reserved] = await reserve(1);
          assert.equal(reserved.jobId, jobId);
          assert.equal(
            reserved.attemptCount,
            1,
            `Attempt ${round} starts at one.`,
          );
          assert.equal(
            (await claim(jobId, 0, reserved.attemptId)).outcome,
            'claimed',
          );
          const artifact = await makeArtifact();
          artifactsSeen.push(artifact);
          const published = await publishResult(
            jobId,
            0,
            reserved.attemptId,
            round,
            artifact,
            counts({ succeeded: 1, unknown: 2 }),
            false,
            [],
          );
          assert.equal(published.outcome, 'published');
          const released = await release(jobId, 0, reserved.attemptId);
          assert.equal(released.outcome, 'released');
          assert.equal(released.attemptCount, 0);
          const row = await batchRow(jobId, 0);
          assert.equal(row.status, 'pending');
          assert.equal(row.attempt_id, null);
          assert.equal(row.execution_id, null);
          assert.equal(row.start_deadline_at, null);
          assert.equal(row.lease_expires_at, null);
          assert.equal(row.claimed_at, null);
          assert.equal(row.heartbeat_at, null);
          assert.equal(row.result_version, round, 'The version stays.');
          assert.equal(row.result_artifact_id, artifact);
          assert.equal(row.succeeded, 1, 'The counters stay.');
          assert.equal(row.unknown, 2);
          assert.equal(row.attempt_count, 0);
        }
        // A lost lease at one attempt returns the batch to pending, so the batch does not end.
        const [next] = await reserve(1);
        assert.equal(next.attemptCount, 1);
        assert.equal(
          (await claim(jobId, 0, next.attemptId)).outcome,
          'claimed',
        );
        await expireLease(jobId, 0, 31);
        assert.deepEqual(
          await result('SELECT cc.recover_job_batches($1) AS result', [
            customer,
          ]),
          [],
        );
        const row = await batchRow(jobId, 0);
        assert.equal(row.status, 'pending');
        assert.equal(row.close_reason, null);
        assert.equal(row.result_version, 3);
        const job = await adminRow(
          'SELECT status,finished_at FROM cc.jobs WHERE job_id=$1',
          [jobId],
        );
        assert.equal(job.status, 'running');
        assert.equal(job.finished_at, null);
        assert.equal(artifactsSeen.length, 3);
      },
    );

    await check(
      'a release under a cancel request or a stop changes nothing',
      async () => {
        const cancelledJob = await makeJob({ batches: 1, itemCount: 3 });
        // The earlier jobs of this check keep a running batch, which holds its slot.
        const [cancelledReserved] = await reserve(4);
        await claim(cancelledJob, 0, cancelledReserved.attemptId);
        await admin(
          `UPDATE cc.jobs SET cancel_requested_at=clock_timestamp(),cancel_requested_by=requested_by
            WHERE job_id=$1`,
          [cancelledJob],
        );
        const cancelledBatch = await batchSnapshot(cancelledJob, 0);
        const cancelledJobRow = await jobSnapshot(cancelledJob);
        const cancelled = await release(
          cancelledJob,
          0,
          cancelledReserved.attemptId,
        );
        assert.equal(cancelled.outcome, 'rejected');
        assert.equal(cancelled.reason, 'cancel-requested');
        assert.deepEqual(await batchSnapshot(cancelledJob, 0), cancelledBatch);
        assert.deepEqual(await jobSnapshot(cancelledJob), cancelledJobRow);

        const stoppedJob = await makeJob({ batches: 1, itemCount: 3 });
        const [stoppedReserved] = await reserve(4);
        await claim(stoppedJob, 0, stoppedReserved.attemptId);
        await admin(
          "UPDATE cc.jobs SET failure='permission-changed' WHERE job_id=$1",
          [stoppedJob],
        );
        const stoppedBatch = await batchSnapshot(stoppedJob, 0);
        const stoppedJobRow = await jobSnapshot(stoppedJob);
        const stopped = await release(stoppedJob, 0, stoppedReserved.attemptId);
        assert.equal(stopped.outcome, 'rejected');
        assert.equal(stopped.reason, 'stopped');
        assert.deepEqual(await batchSnapshot(stoppedJob, 0), stoppedBatch);
        assert.deepEqual(await jobSnapshot(stoppedJob), stoppedJobRow);
        // A replaced attempt and a lapsed lease refuse the release too.
        const staleJob = await makeJob({ batches: 1, itemCount: 3 });
        const [staleReserved] = await reserve(4);
        await claim(staleJob, 0, staleReserved.attemptId);
        const staleBatch = await batchSnapshot(staleJob, 0);
        const stale = await release(staleJob, 0, randomUUID());
        assert.equal(stale.reason, 'superseded');
        assert.deepEqual(await batchSnapshot(staleJob, 0), staleBatch);
        await expireLease(staleJob, 0, 1);
        const lapsedBatch = await batchSnapshot(staleJob, 0);
        const lapsed = await release(staleJob, 0, staleReserved.attemptId);
        assert.equal(lapsed.reason, 'lease-expired');
        assert.deepEqual(await batchSnapshot(staleJob, 0), lapsedBatch);
      },
    );

    await check(
      'a recorded job failure stops the claim of a sibling batch',
      async () => {
        const jobId = await makeJob({
          kind: 'device-update',
          batches: 2,
          itemCount: 3,
        });
        const [reserved] = await reserve(1);
        assert.equal(reserved.batch, 0);
        assert.equal(
          (await claim(jobId, 0, reserved.attemptId)).outcome,
          'claimed',
        );
        const recorded = await recordFailure(
          jobId,
          0,
          reserved.attemptId,
          'api-not-enabled',
          'delegation-not-authorized',
        );
        assert.equal(recorded.outcome, 'recorded');
        assert.equal(recorded.failure, 'api-not-enabled');
        assert.equal(recorded.scopeFailure, 'delegation-not-authorized');
        assert.equal(recorded.scopeObservations, 1);
        let job = await adminRow(
          'SELECT failure,status FROM cc.jobs WHERE job_id=$1',
          [jobId],
        );
        assert.equal(job.failure, 'api-not-enabled');
        assert.equal(job.status, 'running');
        const detail = await adminRow(
          'SELECT scope_observations,scope_failure,heartbeat_at FROM cc.device_update_jobs WHERE job_id=$1',
          [jobId],
        );
        assert.equal(detail.scope_observations, 1);
        assert.equal(detail.scope_failure, 'delegation-not-authorized');
        assert.notEqual(detail.heartbeat_at, null);
        // A later report keeps the first failure and records another scope observation.
        const repeated = await recordFailure(
          jobId,
          0,
          reserved.attemptId,
          'quota',
        );
        assert.equal(repeated.outcome, 'recorded');
        assert.equal(repeated.failure, 'api-not-enabled');
        assert.equal(repeated.scopeObservations, 1);
        job = await adminRow('SELECT failure FROM cc.jobs WHERE job_id=$1', [
          jobId,
        ]);
        assert.equal(job.failure, 'api-not-enabled');
        // A replaced attempt records nothing.
        const staleBatch = await batchSnapshot(jobId, 0);
        const staleDetail = await detailSnapshot(jobId);
        const stale = await recordFailure(
          jobId,
          0,
          randomUUID(),
          'network-failure',
        );
        assert.equal(stale.outcome, 'rejected');
        assert.equal(stale.reason, 'superseded');
        assert.deepEqual(await batchSnapshot(jobId, 0), staleBatch);
        assert.deepEqual(await detailSnapshot(jobId), staleDetail);
        // The claim of the sibling batch answers stopped. The live runner of the failed batch keeps
        // the job open until its own batch ends (section 4.3).
        const [sibling] = await reserve(2);
        assert.equal(sibling.batch, 1);
        const stopped = await claim(jobId, 1, sibling.attemptId);
        assert.equal(stopped.outcome, 'stopped');
        assert.equal(stopped.cancelRequested, false);
        assert.equal(stopped.closeReason, 'api-not-enabled');
        const siblingRow = await batchRow(jobId, 1);
        assert.equal(siblingRow.status, 'skipped');
        assert.equal(siblingRow.close_reason, 'api-not-enabled');
        assert.equal(siblingRow.skipped, 3);
        assert.equal(siblingRow.attempt_id, null);
        job = await adminRow(
          'SELECT status,finished_at,failure FROM cc.jobs WHERE job_id=$1',
          [jobId],
        );
        assert.equal(job.failure, 'api-not-enabled');
        assert.equal(job.status, 'running');
        assert.equal(job.finished_at, null);
        // The recovery ends the failed running batch with the job failure, and the job then ends.
        await expireLease(jobId, 0, 31);
        assert.deepEqual(
          await result('SELECT cc.recover_job_batches($1) AS result', [
            customer,
          ]),
          [],
        );
        const failedRow = await batchRow(jobId, 0);
        assert.equal(failedRow.status, 'skipped');
        assert.equal(failedRow.close_reason, 'api-not-enabled');
        assert.equal(failedRow.skipped, 3);
        job = await adminRow(
          'SELECT status,finished_at FROM cc.jobs WHERE job_id=$1',
          [jobId],
        );
        assert.equal(job.status, 'failed');
        assert.notEqual(job.finished_at, null);
      },
    );

    await check(
      'the poll start picks at most ten due batches in order and sets the 10-minute lease',
      async () => {
        const scheduledJobs = [];
        for (let index = 0; index < 12; index += 1) {
          const jobId = await makeJob({
            kind: 'device-command',
            status: 'awaiting-devices',
            batches: 1,
            itemCount: 3,
          });
          await schedulePoll(jobId, 0, { dueSeconds: -30 + index });
          scheduledJobs.push(jobId);
        }
        // A live poll lease, a future schedule, and a job without a batch count are never picked.
        const leased = await makeJob({
          kind: 'device-command',
          status: 'awaiting-devices',
          batches: 1,
          itemCount: 3,
        });
        await schedulePoll(leased, 0, {
          dueSeconds: -60,
          leaseSeconds: 300,
          attempt: randomUUID(),
        });
        const future = await makeJob({
          kind: 'device-command',
          status: 'awaiting-devices',
          batches: 1,
          itemCount: 3,
        });
        await schedulePoll(future, 0, { dueSeconds: 3600 });
        const planned = await makeJob({
          kind: 'device-command',
          status: 'awaiting-devices',
          batches: 0,
          itemCount: 3,
          pipeline: false,
          targetCount: 3,
        });
        const plannedInput = await makeArtifact();
        await admin(
          `INSERT INTO cc.job_batches(job_id,batch,first_item,item_count,input_artifact_id,status,
            next_poll_at)
            VALUES($1,0,1,3,$2,'awaiting-devices',clock_timestamp()-interval '60 seconds')`,
          [planned, plannedInput],
        );
        const expected = (
          await admin(
            `SELECT b.job_id,b.batch FROM cc.job_batches b JOIN cc.jobs j ON j.job_id=b.job_id
              WHERE j.customer_id=$1 AND j.batch_count IS NOT NULL AND b.status='awaiting-devices'
                AND b.next_poll_at IS NOT NULL AND b.next_poll_at<=clock_timestamp() AND
                (b.poll_lease_expires_at IS NULL OR b.poll_lease_expires_at<=clock_timestamp())
              ORDER BY b.next_poll_at,j.display_id,b.batch`,
            [customer],
          )
        ).map((row) => ({ jobId: row.job_id, batch: row.batch }));
        const first = await startPolls();
        assert.equal(first.length, 10);
        assert.deepEqual(
          first.map((one) => ({ jobId: one.jobId, batch: one.batch })),
          expected.slice(0, 10),
        );
        for (const one of first) {
          assert.equal(one.customerId, customer);
          assert.match(one.pollAttempt, /^[0-9a-f-]{36}$/);
          const row = await adminRow(
            `SELECT b.poll_attempt,p.correlation_id,
              b.poll_lease_expires_at>clock_timestamp()+interval '9 minutes' AS long_enough,
              b.poll_lease_expires_at<=clock_timestamp()+interval '10 minutes' AS bounded
              FROM cc.job_batches b JOIN cc.jobs p ON p.job_id=b.job_id
              WHERE b.job_id=$1 AND b.batch=$2`,
            [one.jobId, one.batch],
          );
          assert.equal(row.poll_attempt, one.pollAttempt);
          assert.equal(row.correlation_id, one.correlationId);
          assert.equal(row.long_enough, true);
          assert.equal(row.bounded, true);
        }
        // The next call picks the remaining due batches, and the one after that picks none.
        const second = await startPolls();
        assert.equal(second.length, 2);
        assert.deepEqual(
          second.map((one) => ({ jobId: one.jobId, batch: one.batch })),
          expected.slice(10),
        );
        assert.deepEqual(await startPolls(), []);
        assert.equal(
          (await batchRow(leased, 0)).poll_attempt === null,
          false,
          'The live poll lease keeps its attempt.',
        );
        assert.equal((await batchRow(future, 0)).poll_attempt, null);
        assert.equal((await batchRow(planned, 0)).poll_attempt, null);
        assert.equal(scheduledJobs.length, 12);
      },
    );

    await check(
      'one publication row and one revision advance serve a round, a final, and a poll publish',
      async () => {
        const jobId = await makeJob({ batches: 1, itemCount: 3 });
        const [reserved] = await reserve(1);
        await claim(jobId, 0, reserved.attemptId);
        const deviceId = await makeDevice('b5a-publication');
        const observed = await testTime(-60);
        const revisionStart = (await jobSnapshot(jobId)).revision;
        const claimCount = await publicationCount(jobId);
        const round = await publishResult(
          jobId,
          0,
          reserved.attemptId,
          1,
          await makeArtifact(),
          counts({ succeeded: 1, unknown: 2 }),
          false,
          [
            {
              operationNumber: 1,
              deviceId,
              source: 'write-response',
              observedAt: observed,
              values: { annotatedLocation: 'B5A one row' },
            },
          ],
        );
        assert.equal(round.outcome, 'published');
        let rows = await publicationRows(jobId);
        assert.equal(rows.length, claimCount + 1);
        const roundRow = rows[claimCount];
        assert.equal(roundRow.revision, revisionStart + 1);
        assert.equal(roundRow.status_changed, false);
        assert.deepEqual(roundRow.device_ids, [deviceId]);
        assert.deepEqual(roundRow.removed_ids, []);
        assert.equal(roundRow.batch, 0);
        assert.equal(
          String(round.publication.publicationId),
          roundRow.publication_id,
        );
        assert.equal(
          String(round.job.publication.publicationId),
          roundRow.publication_id,
        );
        const final = await publishResult(
          jobId,
          0,
          reserved.attemptId,
          2,
          await makeArtifact(),
          counts({ succeeded: 3 }),
          true,
          [
            {
              operationNumber: 1,
              deviceId,
              source: 'read-back',
              observedAt: await testTime(-30),
              values: { notes: 'B5A final note' },
            },
          ],
        );
        assert.equal(final.outcome, 'published');
        rows = await publicationRows(jobId);
        assert.equal(rows.length, claimCount + 2);
        const finalRow = rows[claimCount + 1];
        assert.equal(finalRow.revision, revisionStart + 2);
        assert.deepEqual(finalRow.device_ids, [deviceId]);
        assert.equal(finalRow.batch, 0);
        assert.equal(
          String(final.publication.publicationId),
          finalRow.publication_id,
        );
        assert.equal(
          String(final.job.publication.publicationId),
          finalRow.publication_id,
        );
        // The poll publish of an awaiting-devices batch records one row too.
        const pollJob = await makeJob({
          kind: 'device-command',
          status: 'awaiting-devices',
          batches: 1,
          itemCount: 3,
        });
        const pollAttempt = randomUUID();
        await schedulePoll(pollJob, 0, {
          dueSeconds: -1,
          leaseSeconds: 300,
          attempt: pollAttempt,
        });
        const pollRevision = (await jobSnapshot(pollJob)).revision;
        const poll = await publishResult(
          pollJob,
          0,
          pollAttempt,
          1,
          await makeArtifact(),
          counts({ issued: 1, unknown: 2 }),
          false,
          [],
          await testTime(15),
        );
        assert.equal(poll.outcome, 'published');
        const pollRows = await publicationRows(pollJob);
        assert.equal(pollRows.length, 1);
        assert.equal(pollRows[0].revision, pollRevision + 1);
        assert.equal(pollRows[0].batch, 0);
        assert.equal(
          pollRows[0].publication_id,
          String(poll.publication.publicationId),
        );
      },
    );

    await check(
      'a runner publication whose lease lapses in the device wait changes nothing',
      async () => {
        const jobId = await makeJob({ batches: 1, itemCount: 3 });
        const [reserved] = await reserve(1);
        await claim(jobId, 0, reserved.attemptId);
        const deviceId = await makeDevice('b5a-r1-runner');
        const observed = await testTime(-60);
        const artifact = await makeArtifact();
        await admin(
          `UPDATE cc.job_batches SET lease_expires_at=clock_timestamp()+interval '1 second'
            WHERE job_id=$1 AND batch=0`,
          [jobId],
        );
        const before = {
          device: await deviceSnapshot(deviceId),
          batch: await batchSnapshot(jobId, 0),
          job: await jobSnapshot(jobId),
          publications: await publicationCount(jobId),
        };
        const holder = await connect('cc-migrator', 'cc-app');
        const publisher = await connect('cc-app', 'cc-app');
        // The pid reads before the blocking call, because this client queues a later statement
        // behind an in-flight one.
        const publisherPid = await backendPid(publisher);
        let publish = null;
        try {
          await holder.query('BEGIN');
          await holder.query(
            'SELECT 1 FROM cc.devices WHERE customer_id=$1 AND device_id=$2 FOR UPDATE',
            [customer, deviceId],
          );
          publish = publishOn(
            publisher,
            jobId,
            0,
            reserved.attemptId,
            1,
            artifact,
            counts({ succeeded: 1, unknown: 2 }),
            false,
            [
              {
                operationNumber: 1,
                deviceId,
                source: 'write-response',
                observedAt: observed,
                values: { annotatedLocation: 'B5A lapsed runner' },
              },
            ],
          );
          publish.catch(() => undefined);
          assert.equal(
            await waitBlocked(publisherPid),
            true,
            'The publish waits for the device row.',
          );
          // The lease lapses in the wait, and the row releases after it.
          await sleep(1300);
          await holder.query('ROLLBACK');
          assert.deepEqual(await publish, {
            outcome: 'rejected',
            reason: 'lease-expired',
          });
          assert.deepEqual(await deviceSnapshot(deviceId), before.device);
          assert.deepEqual(await batchSnapshot(jobId, 0), before.batch);
          assert.deepEqual(await jobSnapshot(jobId), before.job);
          assert.equal(await publicationCount(jobId), before.publications);
          assert.equal((await artifactRow(artifact)).retention_until, null);
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          await publish?.catch(() => undefined);
          await Promise.allSettled([holder.end(), publisher.end()]);
        }
      },
    );

    await check(
      'a poll publication whose lease lapses in the device wait changes nothing',
      async () => {
        const jobId = await makeJob({
          kind: 'device-command',
          status: 'awaiting-devices',
          batches: 1,
          itemCount: 3,
        });
        const pollAttempt = randomUUID();
        await schedulePoll(jobId, 0, {
          dueSeconds: -1,
          leaseSeconds: 1,
          attempt: pollAttempt,
        });
        const deviceId = await makeDevice('b5a-r1-poll');
        const observed = await testTime(-60);
        const artifact = await makeArtifact();
        const scheduled = await testTime(15);
        const before = {
          device: await deviceSnapshot(deviceId),
          batch: await batchSnapshot(jobId, 0),
          job: await jobSnapshot(jobId),
          publications: await publicationCount(jobId),
        };
        const holder = await connect('cc-migrator', 'cc-app');
        const publisher = await connect('cc-app', 'cc-app');
        const publisherPid = await backendPid(publisher);
        let publish = null;
        try {
          await holder.query('BEGIN');
          await holder.query(
            'SELECT 1 FROM cc.devices WHERE customer_id=$1 AND device_id=$2 FOR UPDATE',
            [customer, deviceId],
          );
          publish = publishOn(
            publisher,
            jobId,
            0,
            pollAttempt,
            1,
            artifact,
            counts({ issued: 1, unknown: 2 }),
            false,
            [
              {
                operationNumber: 1,
                deviceId,
                source: 'read-back',
                observedAt: observed,
                values: { status: 'DISABLED' },
              },
            ],
            scheduled,
          );
          publish.catch(() => undefined);
          assert.equal(
            await waitBlocked(publisherPid),
            true,
            'The poll publish waits for the device row.',
          );
          await sleep(1300);
          await holder.query('ROLLBACK');
          assert.deepEqual(await publish, {
            outcome: 'rejected',
            reason: 'lease-expired',
          });
          assert.deepEqual(await deviceSnapshot(deviceId), before.device);
          assert.deepEqual(await batchSnapshot(jobId, 0), before.batch);
          assert.deepEqual(await jobSnapshot(jobId), before.job);
          assert.equal(await publicationCount(jobId), before.publications);
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          await publish?.catch(() => undefined);
          await Promise.allSettled([holder.end(), publisher.end()]);
        }
      },
    );

    await check(
      'a failure report whose lease lapses in the detail wait records nothing',
      async () => {
        const jobId = await makeJob({
          kind: 'device-update',
          batches: 1,
          itemCount: 3,
        });
        const [reserved] = await reserve(1);
        await claim(jobId, 0, reserved.attemptId);
        await admin(
          `UPDATE cc.job_batches SET lease_expires_at=clock_timestamp()+interval '1 second'
            WHERE job_id=$1 AND batch=0`,
          [jobId],
        );
        const before = {
          batch: await batchSnapshot(jobId, 0),
          job: await jobSnapshot(jobId),
          detail: await detailSnapshot(jobId),
        };
        const holder = await connect('cc-migrator', 'cc-app');
        const recorder = await connect('cc-app', 'cc-app');
        const recorderPid = await backendPid(recorder);
        let report = null;
        try {
          await holder.query('BEGIN');
          await holder.query(
            'SELECT 1 FROM cc.device_update_jobs WHERE job_id=$1 FOR UPDATE',
            [jobId],
          );
          report = recordFailureOn(
            recorder,
            jobId,
            0,
            reserved.attemptId,
            'api-not-enabled',
            'delegation-not-authorized',
          );
          report.catch(() => undefined);
          assert.equal(
            await waitBlocked(recorderPid),
            true,
            'The failure report waits for the detail row.',
          );
          await sleep(1300);
          await holder.query('ROLLBACK');
          assert.deepEqual(await report, {
            outcome: 'rejected',
            reason: 'lease-expired',
          });
          assert.deepEqual(await batchSnapshot(jobId, 0), before.batch);
          assert.deepEqual(await jobSnapshot(jobId), before.job);
          assert.deepEqual(await detailSnapshot(jobId), before.detail);
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          await report?.catch(() => undefined);
          await Promise.allSettled([holder.end(), recorder.end()]);
        }
      },
    );

    await check(
      'a replacement whose artifact write waits past the lease refuses the version',
      async () => {
        const jobId = await makeJob({ batches: 1, itemCount: 3 });
        const [reserved] = await reserve(1);
        await claim(jobId, 0, reserved.attemptId);
        const round1 = await makeArtifact();
        const round2 = await makeArtifact();
        const first = await publishResult(
          jobId,
          0,
          reserved.attemptId,
          1,
          round1,
          counts({ succeeded: 1, unknown: 2 }),
          false,
          [],
        );
        assert.equal(first.outcome, 'published');
        await admin(
          `UPDATE cc.job_batches SET lease_expires_at=clock_timestamp()+interval '1 second'
            WHERE job_id=$1 AND batch=0`,
          [jobId],
        );
        const before = {
          batch: await batchSnapshot(jobId, 0),
          job: await jobSnapshot(jobId),
          publications: await publicationCount(jobId),
        };
        const holder = await connect('cc-migrator', 'cc-app');
        const publisher = await connect('cc-app', 'cc-app');
        const publisherPid = await backendPid(publisher);
        let replacement = null;
        try {
          await holder.query('BEGIN');
          await holder.query(
            'SELECT 1 FROM cc.artifacts WHERE id=$1 FOR UPDATE',
            [round1],
          );
          replacement = publishVersionOn(
            publisher,
            jobId,
            0,
            reserved.attemptId,
            2,
            round2,
            counts({ succeeded: 2, unknown: 1 }),
            false,
          );
          replacement.catch(() => undefined);
          assert.equal(
            await waitBlocked(publisherPid),
            true,
            'The replacement waits for the replaced artifact.',
          );
          await sleep(1300);
          await holder.query('ROLLBACK');
          await assert.rejects(
            replacement,
            (error) => error.code === 'P0007',
            'The lapsed attempt refuses the replacement.',
          );
          assert.deepEqual(await batchSnapshot(jobId, 0), before.batch);
          assert.deepEqual(await jobSnapshot(jobId), before.job);
          assert.equal(await publicationCount(jobId), before.publications);
          assert.equal((await artifactRow(round1)).retention_until, null);
          assert.equal((await artifactRow(round2)).retention_until, null);
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          await replacement?.catch(() => undefined);
          await Promise.allSettled([holder.end(), publisher.end()]);
        }
        // The same version publishes once the attempt holds a live lease again.
        await admin(
          `UPDATE cc.job_batches SET lease_expires_at=clock_timestamp()+interval '180 seconds'
            WHERE job_id=$1 AND batch=0`,
          [jobId],
        );
        const control = await publishResult(
          jobId,
          0,
          reserved.attemptId,
          2,
          round2,
          counts({ succeeded: 2, unknown: 1 }),
          false,
          [],
        );
        assert.equal(control.outcome, 'published');
        assert.notEqual((await artifactRow(round1)).retention_until, null);
      },
    );

    await check(
      'the runner refuses a replaced or disconnected connection, and the poll reads metadata without one',
      async () => {
        const jobId = await makeJob({
          kind: 'device-update',
          batches: 1,
          itemCount: 3,
        });
        const [reserved] = await reserve(1);
        await claim(jobId, 0, reserved.attemptId);
        assert.equal(
          (await readRun(jobId, 0, reserved.attemptId)).outcome,
          'ready',
          'The control reads the live connection.',
        );
        const replaced = await adminRow(
          `INSERT INTO cc.google_credentials(id,generation,customer_id,envelope,client_id,delegated_subject)
            SELECT gen_random_uuid(),(SELECT max(generation)+1 FROM cc.google_credentials),customer_id,
              envelope,client_id,delegated_subject FROM cc.google_credentials WHERE id=$1
            RETURNING id,generation`,
          [connection.credential_id],
        );
        await admin(
          'UPDATE cc.google_connection SET credential_id=$2,generation=$3 WHERE customer_id=$1',
          [customer, replaced.id, replaced.generation],
        );
        try {
          const stale = await readRun(jobId, 0, reserved.attemptId);
          assert.equal(stale.outcome, 'superseded');
          assert.equal(stale.envelope, undefined);
          assert.equal(stale.credentialId, undefined);
        } finally {
          await admin(
            'UPDATE cc.google_connection SET credential_id=$2,generation=$3 WHERE customer_id=$1',
            [customer, connection.credential_id, generation],
          );
          await admin('DELETE FROM cc.google_credentials WHERE id=$1', [
            replaced.id,
          ]);
        }
        await admin(
          'UPDATE cc.google_connection SET active=false WHERE customer_id=$1',
          [customer],
        );
        try {
          const disconnected = await readRun(jobId, 0, reserved.attemptId);
          assert.equal(disconnected.outcome, 'superseded');
          assert.equal(disconnected.envelope, undefined);
        } finally {
          await admin(
            'UPDATE cc.google_connection SET active=true WHERE customer_id=$1',
            [customer],
          );
        }
        assert.equal(
          (await readRun(jobId, 0, reserved.attemptId)).outcome,
          'ready',
        );
        // The poll branch shares the same projection.
        const pollJob = await makeJob({
          kind: 'device-command',
          status: 'awaiting-devices',
          batches: 1,
          itemCount: 3,
        });
        const pollAttempt = randomUUID();
        await schedulePoll(pollJob, 0, {
          dueSeconds: -1,
          leaseSeconds: 300,
          attempt: pollAttempt,
        });
        assert.equal((await readRun(pollJob, 0, pollAttempt)).outcome, 'ready');
        // The poll keeps the result pointer as metadata, so a credential-free read can still
        // settle a deadline (review R4).
        const pollArtifact = await makeArtifact();
        await admin(
          'UPDATE cc.job_batches SET result_artifact_id=$3,result_version=5 WHERE job_id=$1 AND batch=$2',
          [pollJob, 0, pollArtifact],
        );
        const livePoll = await readRun(pollJob, 0, pollAttempt);
        assert.equal(livePoll.outcome, 'ready');
        assert.equal(livePoll.hasCredential, true);
        assert.equal(livePoll.generation, generation);
        assert.equal(livePoll.resultArtifactId, pollArtifact);
        assert.equal(livePoll.resultVersion, 5);
        assert.ok(Number.isFinite(Date.parse(livePoll.leaseExpiresAt)));
        const pollReplaced = await adminRow(
          `INSERT INTO cc.google_credentials(id,generation,customer_id,envelope,client_id,delegated_subject)
            SELECT gen_random_uuid(),(SELECT max(generation)+1 FROM cc.google_credentials),customer_id,
              envelope,client_id,delegated_subject FROM cc.google_credentials WHERE id=$1
            RETURNING id,generation`,
          [connection.credential_id],
        );
        await admin(
          'UPDATE cc.google_connection SET credential_id=$2,generation=$3 WHERE customer_id=$1',
          [customer, pollReplaced.id, pollReplaced.generation],
        );
        try {
          const replacedPoll = await readRun(pollJob, 0, pollAttempt);
          assert.equal(replacedPoll.outcome, 'ready');
          assert.equal(replacedPoll.hasCredential, false);
          assert.equal(replacedPoll.credentialId, undefined);
          assert.equal(replacedPoll.envelope, undefined);
          assert.equal(replacedPoll.generation, undefined);
          assert.equal(replacedPoll.action, 'reboot');
          assert.equal(replacedPoll.deprovisionReason, null);
          assert.equal(replacedPoll.resultArtifactId, pollArtifact);
          assert.equal(replacedPoll.resultVersion, 5);
          assert.ok(Number.isFinite(Date.parse(replacedPoll.leaseExpiresAt)));
        } finally {
          await admin(
            'UPDATE cc.google_connection SET credential_id=$2,generation=$3 WHERE customer_id=$1',
            [customer, connection.credential_id, generation],
          );
          await admin('DELETE FROM cc.google_credentials WHERE id=$1', [
            pollReplaced.id,
          ]);
        }
        await admin(
          'UPDATE cc.google_connection SET active=false WHERE customer_id=$1',
          [customer],
        );
        try {
          const disconnectedPoll = await readRun(pollJob, 0, pollAttempt);
          assert.equal(disconnectedPoll.outcome, 'ready');
          assert.equal(disconnectedPoll.hasCredential, false);
          assert.equal(disconnectedPoll.credentialId, undefined);
          assert.equal(disconnectedPoll.envelope, undefined);
          assert.equal(disconnectedPoll.generation, undefined);
          assert.equal(disconnectedPoll.action, 'reboot');
          assert.equal(disconnectedPoll.resultArtifactId, pollArtifact);
          assert.equal(disconnectedPoll.resultVersion, 5);
        } finally {
          await admin(
            'UPDATE cc.google_connection SET active=true WHERE customer_id=$1',
            [customer],
          );
        }
        // A live connection without an envelope answers no credential too.
        await admin(
          'UPDATE cc.google_credentials SET envelope=NULL WHERE id=$1',
          [connection.credential_id],
        );
        try {
          const emptyPoll = await readRun(pollJob, 0, pollAttempt);
          assert.equal(emptyPoll.outcome, 'ready');
          assert.equal(emptyPoll.hasCredential, false);
          assert.equal(emptyPoll.envelope, undefined);
          assert.equal(
            (await readRun(jobId, 0, reserved.attemptId)).outcome,
            'superseded',
            'The runner path stays fenced without an envelope.',
          );
        } finally {
          await admin(
            'UPDATE cc.google_credentials SET envelope=$2 WHERE id=$1',
            [connection.credential_id, credential.envelope],
          );
        }
        const restoredPoll = await readRun(pollJob, 0, pollAttempt);
        assert.equal(restoredPoll.outcome, 'ready');
        assert.equal(restoredPoll.hasCredential, true);
        assert.equal(restoredPoll.resultArtifactId, pollArtifact);
      },
    );

    await check(
      'a credential replacement committed in the connection wait refuses the runner read and leaves the poll read credential-free',
      async () => {
        const jobId = await makeJob({
          kind: 'device-update',
          batches: 1,
          itemCount: 3,
        });
        const [reserved] = await reserve(1);
        await claim(jobId, 0, reserved.attemptId);
        const pollJob = await makeJob({
          kind: 'device-command',
          status: 'awaiting-devices',
          batches: 1,
          itemCount: 3,
        });
        const pollAttempt = randomUUID();
        await schedulePoll(pollJob, 0, {
          dueSeconds: -1,
          leaseSeconds: 300,
          attempt: pollAttempt,
        });
        const holder = await connect('cc-migrator', 'cc-app');
        const runnerReader = await connect('cc-app', 'cc-app');
        const pollReader = await connect('cc-app', 'cc-app');
        const runnerReaderPid = await backendPid(runnerReader);
        const pollReaderPid = await backendPid(pollReader);
        let runnerRead = null;
        let pollRead = null;
        let replaced = null;
        try {
          await holder.query('BEGIN');
          await holder.query(
            'SELECT 1 FROM cc.google_connection WHERE customer_id=$1 FOR UPDATE',
            [customer],
          );
          runnerRead = readRunOn(runnerReader, jobId, 0, reserved.attemptId);
          pollRead = readRunOn(pollReader, pollJob, 0, pollAttempt);
          runnerRead.catch(() => undefined);
          pollRead.catch(() => undefined);
          assert.equal(
            await waitBlocked(runnerReaderPid),
            true,
            'The runner read waits for the connection row.',
          );
          assert.equal(
            await waitBlocked(pollReaderPid),
            true,
            'The poll read waits for the connection row.',
          );
          replaced = (
            await holder.query(
              `INSERT INTO cc.google_credentials(id,generation,customer_id,envelope,client_id,delegated_subject)
                SELECT gen_random_uuid(),(SELECT max(generation)+1 FROM cc.google_credentials),
                  customer_id,envelope,client_id,delegated_subject FROM cc.google_credentials WHERE id=$1
                RETURNING id,generation`,
              [connection.credential_id],
            )
          ).rows[0];
          await holder.query(
            'UPDATE cc.google_connection SET credential_id=$2,generation=$3 WHERE customer_id=$1',
            [customer, replaced.id, replaced.generation],
          );
          await holder.query('COMMIT');
          assert.equal((await runnerRead).outcome, 'superseded');
          const waitedPoll = await pollRead;
          assert.equal(
            waitedPoll.outcome,
            'ready',
            'The poll read sees the replacement and answers no credential.',
          );
          assert.equal(waitedPoll.hasCredential, false);
          assert.equal(waitedPoll.credentialId, undefined);
          assert.equal(waitedPoll.envelope, undefined);
          assert.equal(waitedPoll.generation, undefined);
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          await runnerRead?.catch(() => undefined);
          await pollRead?.catch(() => undefined);
          if (replaced) {
            await admin(
              'UPDATE cc.google_connection SET credential_id=$2,generation=$3 WHERE customer_id=$1',
              [customer, connection.credential_id, generation],
            );
            await admin('DELETE FROM cc.google_credentials WHERE id=$1', [
              replaced.id,
            ]);
          }
          await Promise.allSettled([
            holder.end(),
            runnerReader.end(),
            pollReader.end(),
          ]);
        }
      },
    );

    await check(
      'the removal fence refuses a stale 404 and advances a newer repeated absence',
      async () => {
        const jobId = await makeJob({ batches: 1, itemCount: 3 });
        const [reserved] = await reserve(1);
        await claim(jobId, 0, reserved.attemptId);
        // The presence answer of the stale device is newer than its 404.
        const staleDevice = await makeDevice('b5a-fence-stale');
        const genuineDevice = await makeDevice('b5a-fence-genuine', {
          presenceSeconds: -1200,
        });
        const repeatedDevice = await makeDevice('b5a-fence-repeated', {
          presenceSeconds: -1800,
          removed: true,
          removedSeconds: -1200,
        });
        const observed = await testTime(-600);
        const answer = await publishResult(
          jobId,
          0,
          reserved.attemptId,
          1,
          await makeArtifact(),
          counts({ failed: 3 }),
          false,
          [
            {
              operationNumber: 1,
              deviceId: staleDevice,
              source: 'read-back',
              observedAt: observed,
              removed: true,
            },
            {
              operationNumber: 2,
              deviceId: genuineDevice,
              source: 'read-back',
              observedAt: observed,
              removed: true,
            },
            {
              operationNumber: 3,
              deviceId: repeatedDevice,
              source: 'read-back',
              observedAt: observed,
              removed: true,
            },
          ],
        );
        assert.equal(answer.outcome, 'published');
        assert.deepEqual(answer.removed, [genuineDevice, repeatedDevice]);
        assert.equal((await deviceSnapshot(staleDevice)).removed_at, null);
        const accepted = await admin(
          `SELECT device_id,removed_at=$3::timestamptz AS stamped FROM cc.devices
            WHERE customer_id=$1 AND device_id=ANY($2::text[]) ORDER BY device_id`,
          [customer, [genuineDevice, repeatedDevice], observed],
        );
        assert.deepEqual(accepted, [
          { device_id: genuineDevice, stamped: true },
          { device_id: repeatedDevice, stamped: true },
        ]);
        assert.deepEqual((await publicationRows(jobId)).at(-1).removed_ids, [
          genuineDevice,
          repeatedDevice,
        ]);
        // An absence older than the tombstone changes nothing.
        const older = await testTime(-900);
        const repeat = await publishResult(
          jobId,
          0,
          reserved.attemptId,
          2,
          await makeArtifact(),
          counts({ failed: 1, unknown: 2 }),
          false,
          [
            {
              operationNumber: 2,
              deviceId: genuineDevice,
              source: 'read-back',
              observedAt: older,
              removed: true,
            },
          ],
        );
        assert.deepEqual(repeat.removed, []);
        const kept = await adminRow(
          `SELECT removed_at=$2::timestamptz AS stamped FROM cc.devices
            WHERE customer_id=$1 AND device_id=$3`,
          [customer, observed, genuineDevice],
        );
        assert.equal(kept.stamped, true);
      },
    );

    await check(
      'a value that its destination refuses rejects before the job lock',
      async () => {
        const jobId = await makeJob({ batches: 1, itemCount: 3 });
        const [reserved] = await reserve(1);
        await claim(jobId, 0, reserved.attemptId);
        const deviceId = await makeDevice('b5a-domain');
        const observed = await testTime(-60);
        const element = (values, at = observed) => [
          {
            operationNumber: 1,
            deviceId,
            source: 'write-response',
            observedAt: at,
            values,
          },
        ];
        const holder = await connect('cc-migrator', 'cc-app');
        try {
          await holder.query('BEGIN');
          await holder.query(
            'SELECT 1 FROM cc.jobs WHERE job_id=$1 FOR UPDATE',
            [jobId],
          );
          const invalid = [
            ['an over-long status', { status: 'S'.repeat(65) }],
            ['a null OrgUnit path', { orgUnitPath: null }],
            ['an unrooted OrgUnit path', { orgUnitPath: 'B5A School' }],
            [
              'an over-long OrgUnit path',
              { orgUnitPath: `/${'x'.repeat(4096)}` },
            ],
          ];
          for (const [label, values] of invalid) {
            const settled = await Promise.race([
              publishResult(
                jobId,
                0,
                reserved.attemptId,
                1,
                await makeArtifact(),
                counts({ succeeded: 1, unknown: 2 }),
                false,
                element(values),
              ).then(
                () => 'resolved',
                (error) => error.code ?? 'error',
              ),
              sleep(3000).then(() => 'timeout'),
            ]);
            assert.equal(settled, '22023', label);
          }
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          await holder.end().catch(() => undefined);
        }
        // The exact boundaries of each destination publish.
        const status64 = 'S'.repeat(64);
        const path4096 = `/${'x'.repeat(4095)}`;
        const first = await publishResult(
          jobId,
          0,
          reserved.attemptId,
          1,
          await makeArtifact(),
          counts({ succeeded: 1, unknown: 2 }),
          false,
          element({ status: status64 }),
        );
        assert.equal(first.outcome, 'published');
        assert.equal((await deviceSnapshot(deviceId)).status, status64);
        const second = await publishResult(
          jobId,
          0,
          reserved.attemptId,
          2,
          await makeArtifact(),
          counts({ succeeded: 2, unknown: 1 }),
          false,
          element({ orgUnitPath: path4096 }, await testTime(-50)),
        );
        assert.equal(second.outcome, 'published');
        assert.equal((await deviceSnapshot(deviceId)).org_unit_path, path4096);
        // A null status clears the field.
        const third = await publishResult(
          jobId,
          0,
          reserved.attemptId,
          3,
          await makeArtifact(),
          counts({ succeeded: 3 }),
          false,
          element({ status: null }, await testTime(-40)),
        );
        assert.equal(third.outcome, 'published');
        assert.equal((await deviceSnapshot(deviceId)).status, null);
      },
    );

    await check(
      'the poll start takes the customer batch lock, so the reservation cannot deadlock it',
      async () => {
        // The older job holds a pending sibling and a due poll batch. The newer job holds a pending
        // sibling and an earlier due poll batch. The reservation reaches the newer pending batch
        // only after the older one.
        const older = await makeJob({
          kind: 'inventory-refresh',
          batches: 2,
          itemCount: 3,
        });
        await schedulePoll(older, 1, { dueSeconds: -10 });
        const newer = await makeJob({
          kind: 'inventory-refresh',
          batches: 2,
          itemCount: 3,
        });
        await schedulePoll(newer, 1, { dueSeconds: -20 });
        const holder = await connect('cc-migrator', 'cc-app');
        const reserving = await connect('cc-app', 'cc-app');
        const polling = await connect('cc-app', 'cc-app');
        const reservingPid = await backendPid(reserving);
        let reservation = null;
        let polls = null;
        try {
          await holder.query('BEGIN');
          await holder.query(
            'SELECT 1 FROM cc.job_batches WHERE job_id=$1 AND batch=0 FOR UPDATE',
            [older],
          );
          reservation = callOn(
            reserving,
            'SELECT cc.reserve_job_batches($1,$2) AS result',
            [customer, 2],
          );
          reservation.catch(() => undefined);
          assert.equal(
            await waitBlocked(reservingPid),
            true,
            'The reservation waits for the pending batch.',
          );
          polls = callOn(
            polling,
            'SELECT cc.start_job_batch_polls($1) AS result',
            [customer],
          );
          polls.catch(() => undefined);
          await sleep(400);
          await holder.query('ROLLBACK');
          const reservedRows = await reservation;
          const polledRows = await polls;
          assert.deepEqual(
            reservedRows.map((one) => ({ jobId: one.jobId, batch: one.batch })),
            [
              { jobId: older, batch: 0 },
              { jobId: newer, batch: 0 },
            ],
          );
          assert.deepEqual(
            polledRows.map((one) => ({ jobId: one.jobId, batch: one.batch })),
            [
              { jobId: newer, batch: 1 },
              { jobId: older, batch: 1 },
            ],
          );
          assert.match(polledRows[0].pollAttempt, /^[0-9a-f-]{36}$/);
          assert.equal(
            (await batchRow(newer, 1)).poll_attempt,
            polledRows[0].pollAttempt,
          );
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          await reservation?.catch(() => undefined);
          await polls?.catch(() => undefined);
          await Promise.allSettled([
            holder.end(),
            reserving.end(),
            polling.end(),
          ]);
        }
      },
    );

    await check(
      'the application role executes the new functions and another role is refused',
      async () => {
        const signatures = [
          'cc.read_job_batch_run(text,uuid,integer,uuid)',
          'cc.publish_job_batch_result(text,uuid,integer,uuid,integer,text,jsonb,boolean,timestamptz,jsonb)',
          'cc.release_job_batch(text,uuid,integer,uuid)',
          'cc.record_job_batch_failure(text,uuid,integer,uuid,text,text)',
          'cc.start_job_batch_polls(text)',
          'cc.mark_job_batch_result_retention()',
        ];
        for (const signature of signatures)
          assert.equal(
            (
              await adminRow(
                "SELECT has_function_privilege('cc-app',$1,'EXECUTE') AS ok",
                [signature],
              )
            ).ok,
            true,
            signature,
          );
        const name = `cc-runner-${randomUUID().slice(0, 8)}`;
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
            outsider.query('SELECT cc.read_job_batch_run($1,$2,$3,$4)', [
              customer,
              randomUUID(),
              0,
              randomUUID(),
            ]),
          );
          await denied(
            outsider.query(
              'SELECT cc.publish_job_batch_result($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
              [
                customer,
                randomUUID(),
                0,
                randomUUID(),
                1,
                'artifact-probe',
                {},
                false,
                null,
                [],
              ],
            ),
          );
          await denied(
            outsider.query('SELECT cc.release_job_batch($1,$2,$3,$4)', [
              customer,
              randomUUID(),
              0,
              randomUUID(),
            ]),
          );
          await denied(
            outsider.query(
              'SELECT cc.record_job_batch_failure($1,$2,$3,$4,$5,$6)',
              [customer, randomUUID(), 0, randomUUID(), 'quota', null],
            ),
          );
          await denied(
            outsider.query('SELECT cc.start_job_batch_polls($1)', [customer]),
          );
          for (const signature of signatures)
            assert.equal(
              (
                await adminRow(
                  "SELECT has_function_privilege($1,$2,'EXECUTE') AS ok",
                  [name, signature],
                )
              ).ok,
              false,
              signature,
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
    for (const deviceId of devices)
      await migrator
        .query(
          'DELETE FROM cc.device_write_overlays WHERE customer_id=$1 AND device_id=$2',
          [customer, deviceId],
        )
        .catch(() => undefined);
    if (jobs.length)
      await migrator
        .query(
          'UPDATE cc.device_update_previews SET job_id=NULL WHERE job_id=ANY($1::uuid[])',
          [jobs],
        )
        .catch(() => undefined);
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
    for (const deviceId of devices)
      await migrator
        .query('DELETE FROM cc.devices WHERE customer_id=$1 AND device_id=$2', [
          customer,
          deviceId,
        ])
        .catch(() => undefined);
    if (lentEnvelope)
      await migrator.query(
        'UPDATE cc.google_credentials SET envelope=NULL WHERE id=$1',
        [connection.credential_id],
      );
    await migrator.query('UPDATE cc.google_connection SET active=$1', [
      wasActive,
    ]);
  }
  if (failures.length > 0)
    throw new Error(`Job batch runner checks failed: ${failures.join(' | ')}`);
  return results;
}
