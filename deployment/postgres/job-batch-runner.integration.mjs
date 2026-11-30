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
  const credential = (
    await migrator.query(
      'SELECT envelope,delegated_subject FROM cc.google_credentials WHERE id=$1',
      [connection.credential_id],
    )
  ).rows[0];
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
      removed = false,
    } = {},
  ) => {
    const observed = stamp ?? (await testTime(-3600));
    await admin(
      `INSERT INTO cc.devices(customer_id,device_id,serial_number,model,asset_tag,org_unit_path,
        annotated_location,annotated_user,notes,status,last_entity_sync,removed_at,
        annotated_location_observed_at,asset_tag_observed_at,annotated_user_observed_at,
        notes_observed_at,org_unit_path_observed_at,status_observed_at)
      VALUES($1,$2,$3,'B5A model',$4,$5,$6,$7,$8,$9,clock_timestamp(),
        CASE WHEN $11::boolean THEN clock_timestamp() END,$10::timestamptz,$10::timestamptz,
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
        removed,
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
    const requestedBy =
      action && actionOf[kind]
        ? (await makeConfirmer(action)).id
        : (await makeConfirmer()).id;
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
        requestedBy,
        generation,
        total,
        randomUUID(),
        itemCount,
        pipeline ? batches : null,
        failure,
        cancel,
      ],
    );
    const resolvedAction = action ?? actionOf[kind];
    if (pipeline && resolvedAction && batches > 0) {
      const confirmer = await makeConfirmer(resolvedAction);
      const previewId = randomUUID();
      await admin(
        `INSERT INTO cc.device_update_previews(preview_id,display_id,customer_id,created_by,
          permission_version,generation,action,action_version,selected,eligible,unchanged,excluded,
          deprovision_reason,manifest_digest,expires_at)
        VALUES($1,cc.job_display_id('PV',nextval('cc.preview_number_pv')),$2,$3,$4,$5,$6,1,0,0,0,0,
          $7,'manifest-digest',clock_timestamp()+interval '1 hour')`,
        [
          previewId,
          customer,
          requestedBy,
          confirmer.version,
          generation,
          resolvedAction,
          deprovisionReason,
        ],
      );
      previews.push(previewId);
      await admin(
        `INSERT INTO cc.device_update_jobs(job_id,preview_id,action,confirmed_by,
          confirmer_permission_version,delegated_subject,batch_size,batch_count)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          jobId,
          previewId,
          resolvedAction,
          confirmer.id,
          confirmer.version,
          subject,
          itemCount,
          batches,
        ],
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
      `SELECT cc.publish_job_batch_result($1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz,$10) AS result`,
      [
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
      ],
    );
  const release = (jobId, batch, attempt) =>
    result('SELECT cc.release_job_batch($1,$2,$3,$4) AS result', [
      customer,
      jobId,
      batch,
      attempt,
    ]);
  const recordFailure = (jobId, batch, attempt, failure, scope = null) =>
    result('SELECT cc.record_job_batch_failure($1,$2,$3,$4,$5,$6) AS result', [
      customer,
      jobId,
      batch,
      attempt,
      failure,
      scope,
    ]);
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
  const publicationRows = (jobId) =>
    adminRow(
      `SELECT COALESCE(jsonb_agg(jsonb_build_object('deviceIds',p.device_ids,
          'removedIds',p.removed_ids,'batch',p.batch,'statusChanged',p.status_changed)
        ORDER BY p.publication_id),'[]'::jsonb) AS rows
        FROM cc.job_publications p WHERE p.job_id=$1`,
      [jobId],
    ).then((row) => row.rows);
  const publicationCount = async (jobId) =>
    (
      await adminRow(
        'SELECT count(*)::integer AS n FROM cc.job_publications WHERE job_id=$1',
        [jobId],
      )
    ).n;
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
        const polled = await readRun(pollJob, 0, pollAttempt);
        assert.equal(polled.outcome, 'ready');
        assert.equal(polled.poll, true);
        assert.equal(polled.attemptId, pollAttempt);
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
        const observed = await testTime(-600);
        const artifact = await makeArtifact();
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
          `SELECT device_ids,removed_ids,batch FROM cc.job_publications
            WHERE job_id=$1 ORDER BY publication_id DESC LIMIT 1`,
          [jobId],
        );
        assert.deepEqual(publication.device_ids, [kept]);
        assert.deepEqual(publication.removed_ids, [gone]);
        assert.equal(publication.batch, 0);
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
        let detail = await adminRow(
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
        // The old poll start answers nothing for these pipeline jobs, because no operation is issued on
        // a pipeline batch and it skips a planned job.
        assert.deepEqual(
          await result('SELECT cc.due_device_command_polls($1) AS result', [
            customer,
          ]),
          [],
        );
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
    await migrator.query('UPDATE cc.google_connection SET active=$1', [
      wasActive,
    ]);
  }
  if (failures.length > 0)
    throw new Error(`Job batch runner checks failed: ${failures.join(' | ')}`);
  return results;
}
