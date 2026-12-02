import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// The device write switch of card B9a: the write slot, the admission, the import wait, the import
// cancel, the import link, the receipt, and the two confirm checks of addendum sections 2.1, 3, 4.2,
// and 11. Every check calls the functions directly, as the card asks. No check calls Google.
export async function qualifyDeviceWriteSwitch({
  runtime,
  migrator,
  connect,
  close,
  password,
}) {
  const connection = (
    await migrator.query(
      'SELECT customer_id,generation,active,credential_id FROM cc.google_connection',
    )
  ).rows[0];
  const customer = connection.customer_id;
  const generation = connection.generation;
  const wasActive = connection.active;
  if (wasActive !== true)
    await migrator.query('UPDATE cc.google_connection SET active=true');
  const subject = (
    await migrator.query(
      'SELECT delegated_subject FROM cc.google_credentials WHERE id=$1',
      [connection.credential_id],
    )
  ).rows[0]?.delegated_subject;
  assert.ok(subject, 'The shared fixture holds one delegated subject.');
  const results = [];
  const failures = [];
  const jobs = [];
  const previews = [];
  const userPreviews = [];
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
  /**
   * The lock a blocked session waits on, read after `waitBlocked` answers true. An advisory wait
   * proves the begin reaches the global access lock before any row lock.
   */
  const waitLockType = async (pid) =>
    (
      await adminRow(
        'SELECT locktype FROM pg_locks WHERE pid=$1 AND NOT granted ORDER BY locktype LIMIT 1',
        [pid],
      )
    )?.locktype;
  const check = async (name, body) => {
    const marks = {
      jobs: jobs.length,
      previews: previews.length,
      userPreviews: userPreviews.length,
      artifacts: artifacts.length,
      principals: principals.length,
      devices: devices.length,
    };
    try {
      await body();
      results.push(`${name}: pass`);
    } catch (error) {
      failures.push(name);
      results.push(`${name}: FAIL ${error.message}`);
    }
    // The preview row references the job, so the link clears first. Each check removes the rows it
    // added, so its jobs never hold jobs_one_running for the next check.
    const removedJobs = jobs.splice(marks.jobs);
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
    for (const previewId of previews.splice(marks.previews))
      await migrator
        .query('DELETE FROM cc.device_update_previews WHERE preview_id=$1', [
          previewId,
        ])
        .catch(() => undefined);
    for (const previewId of userPreviews.splice(marks.userPreviews))
      await migrator
        .query('DELETE FROM cc.user_attribute_previews WHERE preview_id=$1', [
          previewId,
        ])
        .catch(() => undefined);
    for (const id of principals.splice(marks.principals)) {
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
    for (const id of artifacts.splice(marks.artifacts))
      await migrator
        .query('DELETE FROM cc.artifacts WHERE id=$1', [id])
        .catch(() => undefined);
    for (const deviceId of devices.splice(marks.devices))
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
    const id = `b9a-artifact-${randomUUID()}`;
    await admin(
      `INSERT INTO cc.artifacts(id,backend,locator,schema_version,attempt_id)
        VALUES($1,'s3',gen_random_uuid()::text,1,$2)`,
      [id, randomUUID()],
    );
    artifacts.push(id);
    return id;
  };
  /** One test-clock time, relative to the clock that the later SQL calls compare as text. */
  const testTime = async (seconds) => {
    const row = await adminRow(
      `SELECT (clock_timestamp()+($1||' seconds')::interval)::text AS at`,
      [String(seconds)],
    );
    return row.at;
  };
  const makeDevice = async (deviceId) => {
    await admin(
      `INSERT INTO cc.devices(customer_id,device_id,serial_number,model,org_unit_path,last_entity_sync)
        VALUES($1,$2,$3,'B9A model','/B9A School',clock_timestamp())`,
      [customer, deviceId, `SN-${deviceId}`],
    );
    devices.push(deviceId);
    return deviceId;
  };
  const prefix = {
    'device-update': ['UPD', 'cc.job_number_upd'],
    'device-command': ['CMD', 'cc.job_number_cmd'],
    'device-status': ['STS', 'cc.job_number_sts'],
    'device-import': ['IMP', 'cc.job_number_imp'],
    'user-attribute-update': ['UAT', 'cc.job_number_uat'],
  };
  const nextDisplay = async (kind) => {
    const [label, sequence] = prefix[kind];
    return (
      await adminRow('SELECT cc.job_display_id($1,nextval($2)) AS id', [
        label,
        sequence,
      ])
    ).id;
  };
  /** One principal with its grants. The district scope names the fixture customer. */
  const makePrincipal = async ({ grants = [], enabled = true } = {}) => {
    const id = randomUUID();
    await admin(
      `INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled)
        VALUES($1,'device-write-switch',$2,$2,$3)`,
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
  const digestOf = () => 'a'.repeat(64);
  const writeActor = async () =>
    makePrincipal({
      grants: [
        district('devices:write'),
        district('devices:bulk-actions'),
        district('devices:commands'),
        district('devices:wipe'),
        district('devices:status'),
        district('devices:deprovision'),
        district('jobs:read'),
      ],
    });
  /** A full platform administrator, the actor of the production access change. */
  const makeAdministrator = async () => {
    const actions = (
      await admin('SELECT action FROM cc.application_actions ORDER BY action')
    ).map((row) => row.action);
    return makePrincipal({
      grants: actions.map((action) => [action, { kind: 'platform' }]),
    });
  };
  /** One job header. A pipeline job picks its own identity and adds batch rows below. */
  const makeJobHeader = async ({
    kind = 'device-update',
    status = 'running',
    scopeKind = 'devices',
    targetCount = 1,
    requestedBy,
    batchCount = null,
    batchSize = null,
    finished = false,
    cancel = false,
  }) => {
    const jobId = randomUUID();
    const displayId = await nextDisplay(kind);
    await admin(
      `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,requested_by,
        generation,target_count,correlation_id,batch_size,batch_count,
        cancel_requested_at,cancel_requested_by,finished_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,
        CASE WHEN $13 THEN clock_timestamp() ELSE NULL END,
        CASE WHEN $13 THEN $7::uuid ELSE NULL END,
        CASE WHEN $14 THEN clock_timestamp() ELSE NULL END)`,
      [
        jobId,
        displayId,
        customer,
        kind,
        scopeKind,
        status,
        requestedBy,
        generation,
        targetCount,
        randomUUID(),
        batchSize,
        batchCount,
        cancel,
        finished,
      ],
    );
    jobs.push(jobId);
    return { jobId, displayId };
  };
  /**
   * One frozen preview with its targets. Tests insert the preview rows directly, as the card
   * acceptance allows. `targets` overrides the generated list for the import-link check.
   */
  const makePreview = async ({
    action = 'annotated-location',
    actionVersion = action === 'annotated-location' ? 3 : 1,
    digest = 'a'.repeat(64),
    expiresSeconds = 3600,
    createdBy,
    jobId = null,
    eligible = 2,
    excluded = 0,
    conflicts = 0,
    previewGeneration = generation,
    targets = null,
    fields = [],
  }) => {
    const previewId = randomUUID();
    await admin(
      `INSERT INTO cc.device_update_previews(preview_id,display_id,customer_id,created_by,
        permission_version,generation,action,action_version,selected,eligible,unchanged,excluded,
        conflicts,field_changes,manifest_digest,expires_at,job_id)
      VALUES($1,cc.job_display_id('PV',nextval('cc.preview_number_pv')),$2,$3,$4,$5,$6,$7,$8,$9,0,
        $10,$11,$12,$13,clock_timestamp()+($14||' seconds')::interval,$15)`,
      [
        previewId,
        customer,
        createdBy.id,
        createdBy.version,
        previewGeneration,
        action,
        actionVersion,
        eligible + excluded + conflicts,
        eligible,
        excluded,
        conflicts,
        fields.length ? eligible * fields.length : 0,
        digest,
        String(expiresSeconds),
        jobId,
      ],
    );
    previews.push(previewId);
    const rows =
      targets ??
      Array.from({ length: eligible + excluded + conflicts }, (_, index) => ({
        ordinal: index,
        deviceId: `b9a-device-${randomUUID().slice(0, 8)}`,
        disposition:
          index < excluded
            ? 'excluded'
            : index < excluded + conflicts
              ? 'conflict'
              : 'eligible',
        exclusionReason: index < excluded ? 'not-selected' : null,
      }));
    for (const row of rows)
      await admin(
        `INSERT INTO cc.device_update_preview_targets(preview_id,ordinal,device_id,serial_number,
          org_unit_path,observed_value,observed_at,disposition,exclusion_reason)
        VALUES($1,$2,$3,$4,'/B9A School','ACTIVE',clock_timestamp(),$5,$6)`,
        [
          previewId,
          row.ordinal,
          row.deviceId,
          `SERIAL-${row.deviceId}`,
          row.disposition,
          row.exclusionReason ?? null,
        ],
      );
    for (const row of rows)
      for (const field of fields)
        await admin(
          `INSERT INTO cc.device_update_target_fields(preview_id,ordinal,field,requested_value,
            baseline_value,observed_value,disposition)
          VALUES($1,$2,$3,$4,$5,NULL,$6)`,
          [
            previewId,
            row.ordinal,
            field.field,
            field.requested ?? 'b9a-note',
            field.baseline ?? 'b9a-old-note',
            row.disposition === 'eligible'
              ? (field.disposition ?? 'eligible')
              : row.disposition,
          ],
        );
    return { previewId, eligible, excluded, conflicts };
  };
  /** The detail row of one device write job. */
  const makeWriteDetail = async ({
    jobId,
    previewId,
    action,
    actor,
    batches,
    importJobId = null,
    waitForJobId = null,
  }) => {
    await admin(
      `INSERT INTO cc.device_update_jobs(job_id,preview_id,import_job_id,wait_for_job_id,action,
        confirmed_by,confirmer_permission_version,delegated_subject,batch_size,batch_count)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,250,$9)`,
      [
        jobId,
        previewId,
        importJobId,
        waitForJobId,
        action,
        actor.id,
        actor.version,
        subject,
        batches,
      ],
    );
  };
  /**
   * One pipeline write job with its preview, detail row, and pending batches. A versioned batch
   * holds result version 1 with its `batch-result` audit row, as a first publish leaves it.
   */
  const makePipelineWriteJob = async ({
    kind = 'device-update',
    action = 'annotated-location',
    status = 'running',
    batches = 2,
    itemCount = 2,
    targetCount = null,
    requestedBy = null,
    importJobId = null,
    waitForJobId = null,
    finished = false,
    cancel = false,
    batchStatus = 'pending',
    versionedBatches = [],
    preview = null,
    targets = null,
    fields = [],
  }) => {
    const actor =
      requestedBy === null
        ? await makePrincipal({ grants: [district('jobs:read')] })
        : { id: requestedBy, version: null };
    const confirmer =
      actor.version === null
        ? {
            id: actor.id,
            version: (
              await adminRow(
                'SELECT permission_version FROM cc.application_principals WHERE id=$1',
                [actor.id],
              )
            ).permission_version,
          }
        : actor;
    const frozen =
      preview ??
      (await makePreview({
        action,
        createdBy: confirmer,
        eligible: itemCount,
        targets,
        fields,
      }));
    const total = targetCount ?? batches * itemCount;
    const job = await makeJobHeader({
      kind,
      status,
      targetCount: total,
      requestedBy: confirmer.id,
      batchCount: batches,
      batchSize: itemCount,
      finished,
      cancel,
    });
    await makeWriteDetail({
      jobId: job.jobId,
      previewId: frozen.previewId,
      action,
      actor: confirmer,
      batches,
      importJobId,
      waitForJobId,
    });
    await admin(
      'UPDATE cc.device_update_previews SET job_id=$2 WHERE preview_id=$1',
      [frozen.previewId, job.jobId],
    );
    for (let index = 0; index < batches; index += 1) {
      const input = await makeArtifact();
      const versioned = versionedBatches.includes(index);
      const output = versioned ? await makeArtifact() : null;
      await admin(
        `INSERT INTO cc.job_batches(job_id,batch,first_item,item_count,input_artifact_id,status,
          result_artifact_id,result_version)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          job.jobId,
          index,
          index * itemCount + 1,
          itemCount,
          input,
          batchStatus,
          output,
          versioned ? 1 : 0,
        ],
      );
      if (versioned)
        await admin(
          `INSERT INTO cc.job_audit_files(job_id,role,batch,result_version,artifact_id)
            VALUES($1,'batch-result',$2,1,$3)`,
          [job.jobId, index, output],
        );
    }
    return { ...job, previewId: frozen.previewId };
  };
  /** One old write job: a header without a batch count, a preview, and a detail row. */
  const makeOldWriteJob = async ({
    kind = 'device-update',
    action = 'annotated-location',
    status = 'running',
    targetCount = 2,
    requestedBy = null,
  }) => {
    const confirmer =
      requestedBy === null
        ? await makePrincipal({ grants: [district('jobs:read')] })
        : {
            id: requestedBy,
            version: (
              await adminRow(
                'SELECT permission_version FROM cc.application_principals WHERE id=$1',
                [requestedBy],
              )
            ).permission_version,
          };
    const frozen = await makePreview({
      action,
      createdBy: confirmer,
      eligible: targetCount,
    });
    const job = await makeJobHeader({
      kind,
      status,
      targetCount,
      requestedBy: confirmer.id,
    });
    await makeWriteDetail({
      jobId: job.jobId,
      previewId: frozen.previewId,
      action,
      actor: confirmer,
      batches: 1,
    });
    await admin(
      'UPDATE cc.device_update_previews SET job_id=$2 WHERE preview_id=$1',
      [frozen.previewId, job.jobId],
    );
    return { ...job, previewId: frozen.previewId };
  };
  /** One user-attribute-update job with its edit-list preview and detail row. */
  const makeUserJob = async ({
    status = 'accepted',
    requestedBy = null,
    withDetail = true,
  }) => {
    const confirmer =
      requestedBy === null
        ? await makePrincipal({ grants: [district('jobs:read')] })
        : {
            id: requestedBy,
            version: (
              await adminRow(
                'SELECT permission_version FROM cc.application_principals WHERE id=$1',
                [requestedBy],
              )
            ).permission_version,
          };
    const previewId = randomUUID();
    await admin(
      `INSERT INTO cc.user_attribute_previews(preview_id,customer_id,created_by,
        permission_version,generation,source,selected,eligible,unchanged,conflicts,expires_at)
      VALUES($1,$2,$3,$4,$5,'edit-list',1,1,0,0,clock_timestamp()+interval '1 hour')`,
      [previewId, customer, confirmer.id, confirmer.version, generation],
    );
    userPreviews.push(previewId);
    const job = await makeJobHeader({
      kind: 'user-attribute-update',
      status,
      targetCount: 1,
      requestedBy: confirmer.id,
    });
    if (withDetail)
      await admin(
        `INSERT INTO cc.user_attribute_update_jobs(job_id,preview_id,confirmed_by,
          confirmer_permission_version)
        VALUES($1,$2,$3,$4)`,
        [job.jobId, previewId, confirmer.id, confirmer.version],
      );
    return job;
  };
  const jobRow = (jobId) =>
    adminRow(
      `SELECT status,cancel_requested_at::text AS cancel_requested_at,cancel_requested_by,
        finished_at::text AS finished_at,batch_count,batch_size,target_count
      FROM cc.jobs WHERE job_id=$1`,
      [jobId],
    );
  const batchRows = (jobId) =>
    admin(
      `SELECT batch,item_count,status,cancelled,result_version,close_reason,attempt_id
      FROM cc.job_batches WHERE job_id=$1 ORDER BY batch`,
      [jobId],
    );
  const cancelEvents = async (displayId) =>
    (
      await adminRow(
        `SELECT count(*)::integer AS n FROM cc.security_events
          WHERE event='job-cancel-requested' AND detail=$1`,
        [displayId],
      )
    ).n;
  const cancelSql =
    'SELECT cc.request_job_batch_cancel($1,$2,$3,$4,$5) AS result';
  const cancelValues = (actor, displayId) => [
    actor.id,
    actor.version,
    customer,
    displayId,
    randomUUID(),
  ];
  const cancel = (actor, displayId) =>
    result(cancelSql, cancelValues(actor, displayId));
  const beginSql =
    'SELECT cc.begin_device_write_confirm($1,$2,$3,$4,$5,$6) AS result';
  const begin = (actor, previewId, digest = 'a'.repeat(64), phrase = null) =>
    result(beginSql, [
      actor.id,
      actor.version,
      customer,
      previewId,
      digest,
      phrase,
    ]);
  const finishSql =
    'SELECT cc.finish_device_write_confirm($1,$2,$3,$4,$5) AS result';
  const finish = (actor, previewId, jobId) =>
    result(finishSql, [actor.id, actor.version, customer, previewId, jobId]);
  const confirmSql =
    'SELECT cc.confirm_device_update_preview($1,$2,$3,$4,$5,$6,$7,$8) AS result';
  const confirm = (actor, previewId, digest = 'a'.repeat(64), phrase = null) =>
    result(confirmSql, [
      actor.id,
      actor.version,
      customer,
      previewId,
      digest,
      'b9a-manifest-artifact',
      randomUUID(),
      phrase,
    ]);
  const receipt = (jobId) =>
    adminRow('SELECT cc.device_update_receipt($1) AS result', [jobId]).then(
      (row) => row.result,
    );
  const count = async (text, values = []) => (await adminRow(text, values)).n;

  try {
    await check(
      'the write slot covers the user kinds only, so two running pipeline jobs run together',
      async () => {
        const actor = await makePrincipal({ grants: [district('jobs:read')] });
        const first = await makePipelineWriteJob({ requestedBy: actor.id });
        const second = await makePipelineWriteJob({ requestedBy: actor.id });
        const running = await count(
          `SELECT count(*)::integer AS n FROM cc.jobs
            WHERE customer_id=$1 AND kind='device-update' AND status='running' AND
              batch_count IS NOT NULL`,
          [customer],
        );
        assert.ok(running >= 2, 'two pipeline jobs hold running at once');
        assert.notEqual((await jobRow(first.jobId)).status, 'completed');
        assert.notEqual((await jobRow(second.jobId)).status, 'completed');
        // An old device write job still takes the one slot of the user kinds.
        const old = await makeOldWriteJob({ requestedBy: actor.id });
        assert.equal((await jobRow(old.jobId)).status, 'running');
        await assert.rejects(
          () => makeOldWriteJob({ requestedBy: actor.id }),
          (error) => error.code === '23505',
        );
        // A running user-kind job beside the running old device job also refuses.
        await assert.rejects(
          async () => {
            const detail = await makeUserJob({ requestedBy: actor.id });
            await admin(`UPDATE cc.jobs SET status='running' WHERE job_id=$1`, [
              detail.jobId,
            ]);
          },
          (error) => error.code === '23505',
        );
        // The index keeps the user kinds in its predicate, so card B10 can narrow it later.
        const index = await adminRow(
          `SELECT indexdef FROM pg_indexes WHERE schemaname='cc' AND
            indexname='jobs_one_running'`,
        );
        assert.match(index.indexdef, /user-schema-change/);
        assert.match(index.indexdef, /batch_count IS NULL/);
      },
    );

    await check(
      'a running pipeline job leaves a queued user job free to take admission',
      async () => {
        const actor = await makePrincipal({ grants: [district('jobs:read')] });
        const pipeline = await makePipelineWriteJob({ requestedBy: actor.id });
        const admittedJob = await makeUserJob({
          status: 'accepted',
          requestedBy: actor.id,
        });
        // The admission takes the candidate with the lowest target count, then the oldest row. Another
        // suite of this run may leave a pending user job of the same customer, so the fixture moves this
        // job ahead of every row that this run created.
        await admin(
          `UPDATE cc.jobs SET target_count=1,created_at=clock_timestamp()-interval '100 years'
            WHERE job_id=$1`,
          [admittedJob.jobId],
        );
        const admitted = await result(
          'SELECT cc.admit_device_update_job($1,$2) AS result',
          [customer, false],
        );
        assert.equal(admitted?.jobId, admittedJob.jobId);
        assert.equal((await jobRow(admittedJob.jobId)).status, 'running');
        // The pipeline job took no admission state and holds no write slot.
        assert.equal((await jobRow(pipeline.jobId)).status, 'running');
        // Take the admitted job out of running, then a running old device job holds the slot.
        await admin(
          `UPDATE cc.jobs SET status='completed',finished_at=clock_timestamp()
            WHERE job_id=$1`,
          [admittedJob.jobId],
        );
        const old = await makeOldWriteJob({ requestedBy: actor.id });
        const queuedJob = await makeUserJob({
          status: 'accepted',
          requestedBy: actor.id,
        });
        const refused = await result(
          'SELECT cc.admit_device_update_job($1,$2) AS result',
          [customer, false],
        );
        assert.equal(refused, null);
        assert.equal((await jobRow(queuedJob.jobId)).status, 'queued');
        assert.equal((await jobRow(old.jobId)).status, 'running');
      },
    );

    await check(
      'the reservation waits for an unfinished import update job and reserves after it ends',
      async () => {
        const actor = await makePrincipal({ grants: [district('jobs:read')] });
        const terminal = ['completed', 'failed', 'cancelled'];
        const updates = [];
        const waiters = [];
        for (const unused of terminal) {
          const update = await makePipelineWriteJob({
            requestedBy: actor.id,
            batches: 1,
            itemCount: 2,
          });
          const waiter = await makePipelineWriteJob({
            kind: 'device-status',
            action: 'disable',
            requestedBy: actor.id,
            batches: 1,
            itemCount: 2,
            waitForJobId: update.jobId,
          });
          updates.push(update);
          waiters.push(waiter);
        }
        // A job without a wait reserves as before.
        const free = await makePipelineWriteJob({
          requestedBy: actor.id,
          batches: 1,
          itemCount: 2,
        });
        const reserve = () =>
          result('SELECT cc.reserve_job_batches($1,$2) AS result', [
            customer,
            8,
          ]);
        const first = await reserve();
        const firstJobs = new Set(first.map((batch) => batch.jobId));
        for (const waiter of waiters)
          assert.equal(
            firstJobs.has(waiter.jobId),
            false,
            'the waiting status job takes no reservation',
          );
        for (const update of updates)
          assert.equal(firstJobs.has(update.jobId), true);
        assert.equal(firstJobs.has(free.jobId), true);
        for (const waiter of waiters)
          assert.equal((await batchRows(waiter.jobId))[0].status, 'pending');
        // The fan-in of each update job ends it, and the next pass reserves its status job.
        const counters = [
          { succeeded: 2, failed: 0, cancelled: 0 },
          { succeeded: 0, failed: 2, cancelled: 0 },
          { succeeded: 0, failed: 0, cancelled: 2 },
        ];
        for (const [index, update] of updates.entries()) {
          const counter = counters[index];
          // A cancelled job holds its request, as the cancel path leaves it (the jobs check requires
          // the request when the status is cancelled).
          if (terminal[index] === 'cancelled')
            await admin(
              `UPDATE cc.jobs SET cancel_requested_at=clock_timestamp(),cancel_requested_by=$2
                WHERE job_id=$1`,
              [update.jobId, actor.id],
            );
          await admin(
            `UPDATE cc.job_batches SET status='settled',result_version=1,
              succeeded=$2,failed=$3,cancelled=$4,changed_at=clock_timestamp()
              WHERE job_id=$1`,
            [
              update.jobId,
              counter.succeeded,
              counter.failed,
              counter.cancelled,
            ],
          );
          await admin('SELECT cc.fan_in_job_batches($1) AS result', [
            update.jobId,
          ]);
          const row = await jobRow(update.jobId);
          assert.equal(row.status, terminal[index]);
          assert.notEqual(row.finished_at, null);
        }
        const second = await reserve();
        const secondJobs = new Set(second.map((batch) => batch.jobId));
        for (const waiter of waiters)
          assert.equal(
            secondJobs.has(waiter.jobId),
            true,
            'the status job reserves after its update job ends',
          );
      },
    );

    await check(
      'the cancel of an import update job ends each waiting status job in the same transaction',
      async () => {
        const actor = await makePrincipal({ grants: [district('jobs:read')] });
        const importJob = await makeJobHeader({
          kind: 'device-import',
          scopeKind: 'rows',
          targetCount: 4,
          requestedBy: actor.id,
        });
        const update = await makePipelineWriteJob({
          requestedBy: actor.id,
          batches: 2,
          itemCount: 3,
          importJobId: importJob.jobId,
        });
        const first = await makePipelineWriteJob({
          kind: 'device-status',
          action: 'disable',
          requestedBy: actor.id,
          batches: 2,
          itemCount: 2,
          waitForJobId: update.jobId,
        });
        const second = await makePipelineWriteJob({
          kind: 'device-status',
          action: 'reenable',
          requestedBy: actor.id,
          batches: 1,
          itemCount: 4,
          waitForJobId: update.jobId,
        });
        // A waiting job with one sent batch keeps its rows and takes the cancel fence.
        const fenced = await makePipelineWriteJob({
          kind: 'device-status',
          action: 'disable',
          requestedBy: actor.id,
          batches: 2,
          itemCount: 2,
          waitForJobId: update.jobId,
          versionedBatches: [1],
        });
        const answer = await cancel(actor, update.displayId);
        assert.equal(answer.outcome, 'requested');
        const updateRow = await jobRow(update.jobId);
        assert.notEqual(updateRow.cancel_requested_at, null);
        assert.equal(await cancelEvents(update.displayId), 1);
        for (const batch of await batchRows(update.jobId)) {
          assert.equal(batch.status, 'cancelled');
          assert.equal(batch.cancelled, batch.item_count);
        }
        assert.equal(updateRow.status, 'cancelled');
        for (const waiter of [first, second]) {
          const row = await jobRow(waiter.jobId);
          assert.equal(row.cancel_requested_by, actor.id);
          assert.deepEqual(
            row.cancel_requested_at,
            updateRow.cancel_requested_at,
          );
          assert.equal(row.status, 'cancelled');
          assert.notEqual(row.finished_at, null);
          for (const batch of await batchRows(waiter.jobId)) {
            assert.equal(batch.status, 'cancelled');
            assert.equal(batch.cancelled, batch.item_count);
            assert.equal(batch.attempt_id, null);
          }
          assert.equal(await cancelEvents(waiter.displayId), 1);
        }
        // A batch with a version keeps its status and takes the fence, so its job stays open.
        const fencedRow = await jobRow(fenced.jobId);
        assert.equal(fencedRow.cancel_requested_by, actor.id);
        assert.equal(fencedRow.status, 'running');
        const fencedBatches = await batchRows(fenced.jobId);
        assert.equal(fencedBatches[0].status, 'cancelled');
        assert.equal(fencedBatches[0].cancelled, fencedBatches[0].item_count);
        assert.equal(fencedBatches[1].status, 'pending');
        assert.equal(fencedBatches[1].close_reason, 'cancelled');
        assert.equal(fencedBatches[1].attempt_id, null);
        assert.equal(await cancelEvents(fenced.displayId), 1);
        // An update job without an import leaves its waiting jobs alone.
        const plain = await makePipelineWriteJob({
          requestedBy: actor.id,
          batches: 1,
          itemCount: 2,
        });
        const plainWaiter = await makePipelineWriteJob({
          kind: 'device-status',
          action: 'disable',
          requestedBy: actor.id,
          batches: 1,
          itemCount: 2,
          waitForJobId: plain.jobId,
        });
        assert.equal(
          (await cancel(actor, plain.displayId)).outcome,
          'requested',
        );
        assert.equal(
          (await jobRow(plainWaiter.jobId)).cancel_requested_at,
          null,
        );
        assert.equal(await cancelEvents(plainWaiter.displayId), 0);
      },
    );

    await check(
      'a disabled person refuses the cancel that waited on a waiting status job',
      async () => {
        const administrator = await makeAdministrator();
        const owner = await makePrincipal({ grants: [district('jobs:read')] });
        const importJob = await makeJobHeader({
          kind: 'device-import',
          scopeKind: 'rows',
          targetCount: 2,
          requestedBy: owner.id,
        });
        const update = await makePipelineWriteJob({
          requestedBy: owner.id,
          batches: 1,
          itemCount: 2,
          importJobId: importJob.jobId,
        });
        const waiter = await makePipelineWriteJob({
          kind: 'device-status',
          action: 'disable',
          requestedBy: owner.id,
          batches: 1,
          itemCount: 2,
          waitForJobId: update.jobId,
        });
        const holder = await connect('cc-migrator', 'cc-app');
        const canceller = await connect('cc-app', 'cc-app');
        const cancellerPid = await backendPid(canceller);
        let pending = null;
        try {
          await holder.query('BEGIN');
          // The waiting status job row is a later blocking lock of the cancel.
          await holder.query(
            'SELECT 1 FROM cc.jobs WHERE job_id=$1 FOR UPDATE',
            [waiter.jobId],
          );
          pending = callOn(
            canceller,
            cancelSql,
            cancelValues(owner, update.displayId),
          );
          pending.catch(() => undefined);
          assert.equal(
            await waitBlocked(cancellerPid),
            true,
            'The cancel waits on the waiting status job row.',
          );
          // The production access function disables the person and advances its version.
          await holder.query(
            'SELECT cc.change_platform_access($1,$2,$3,$4,$5,$6,$7,$8) AS result',
            [
              administrator.id,
              administrator.version,
              owner.id,
              owner.version,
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
          assert.equal((await jobRow(update.jobId)).cancel_requested_at, null);
          assert.equal((await jobRow(waiter.jobId)).cancel_requested_at, null);
          for (const batch of await batchRows(update.jobId))
            assert.equal(batch.status, 'pending');
          for (const batch of await batchRows(waiter.jobId))
            assert.equal(batch.status, 'pending');
          assert.equal(await cancelEvents(update.displayId), 0);
          assert.equal(await cancelEvents(waiter.displayId), 0);
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          await pending?.catch(() => undefined);
          await Promise.allSettled([holder.end(), canceller.end()]);
        }
        // The control run without the access change stores the request on both jobs.
        const controlOwner = await makePrincipal({
          grants: [district('jobs:read')],
        });
        const controlImport = await makeJobHeader({
          kind: 'device-import',
          scopeKind: 'rows',
          targetCount: 2,
          requestedBy: controlOwner.id,
        });
        const controlUpdate = await makePipelineWriteJob({
          requestedBy: controlOwner.id,
          batches: 1,
          itemCount: 2,
          importJobId: controlImport.jobId,
        });
        const controlWaiter = await makePipelineWriteJob({
          kind: 'device-status',
          action: 'disable',
          requestedBy: controlOwner.id,
          batches: 1,
          itemCount: 2,
          waitForJobId: controlUpdate.jobId,
        });
        const control = await cancel(controlOwner, controlUpdate.displayId);
        assert.equal(control.outcome, 'requested');
        assert.equal(
          (await jobRow(controlUpdate.jobId)).cancel_requested_by,
          controlOwner.id,
        );
        assert.equal(
          (await jobRow(controlWaiter.jobId)).cancel_requested_by,
          controlOwner.id,
        );
      },
    );

    await check(
      'the import link numbers each change from the eligible preview targets before the drop',
      async () => {
        const actor = await makePrincipal({
          grants: [
            district('devices:read'),
            district('devices:write'),
            district('devices:bulk-actions'),
            district('jobs:read'),
          ],
        });
        const excluded = await makeDevice('b9a-link-excluded');
        const second = await makeDevice('b9a-link-second');
        const third = await makeDevice('b9a-link-third');
        const targets = [
          {
            ordinal: 0,
            deviceId: excluded,
            disposition: 'excluded',
            exclusionReason: 'not-selected',
          },
          { ordinal: 1, deviceId: second, disposition: 'eligible' },
          { ordinal: 2, deviceId: third, disposition: 'eligible' },
        ];
        const update = await makePipelineWriteJob({
          requestedBy: actor.id,
          batches: 1,
          itemCount: 2,
          targets,
          fields: [{ field: 'notes' }],
        });
        const status = await makePipelineWriteJob({
          kind: 'device-status',
          action: 'disable',
          requestedBy: actor.id,
          batches: 1,
          itemCount: 2,
          targets,
          fields: [],
        });
        const importJob = await makeJobHeader({
          kind: 'device-import',
          scopeKind: 'rows',
          targetCount: 2,
          requestedBy: actor.id,
        });
        const planId = randomUUID();
        await admin(
          `INSERT INTO cc.device_import_jobs(job_id,mode,source_type,source_name,source_size_bytes,
            plan_id,plan_revision,plan_state,plan_expires_at)
          VALUES($1,'sync-changes','csv','changes.csv',10,$2,1,'open',
            clock_timestamp()+interval '1 hour')`,
          [importJob.jobId, planId],
        );
        await admin(
          `INSERT INTO cc.device_import_changes(job_id,ordinal,source_row,device_id,change_type,
            field,mode,status_action,current_value,new_value)
          VALUES($1,0,1,$2,'field','notes','replace',NULL,'old','new'),
            ($1,1,2,$3,'status',NULL,NULL,'disable',NULL,NULL)`,
          [importJob.jobId, third, third],
        );
        const answer = await result(
          'SELECT cc.link_device_import_jobs($1,$2,$3,$4,$5,$6,$7,$8) AS result',
          [
            actor.id,
            actor.version,
            customer,
            importJob.jobId,
            planId,
            JSON.stringify([update.previewId, status.previewId]),
            JSON.stringify([]),
            randomUUID(),
          ],
        );
        assert.equal(answer.outcome, 'executed');
        assert.equal(answer.linked, 2);
        // The operation number is the rank of the eligible target among the eligible targets.
        const changes = await admin(
          `SELECT ordinal,linked_job_id,operation_number FROM cc.device_import_changes
            WHERE job_id=$1 ORDER BY ordinal`,
          [importJob.jobId],
        );
        assert.equal(changes[0].linked_job_id, update.jobId);
        assert.equal(changes[0].operation_number, 2);
        assert.equal(changes[1].linked_job_id, status.jobId);
        assert.equal(changes[1].operation_number, 2);
        // The link reads no operation row and writes none.
        assert.equal(
          await count(
            'SELECT count(*)::integer AS n FROM cc.device_update_operations WHERE job_id=ANY($1::uuid[])',
            [[update.jobId, status.jobId]],
          ),
          0,
        );
        // The status job waits on the update job, and every plan job holds the import link.
        const details = await admin(
          `SELECT job_id,import_job_id,wait_for_job_id FROM cc.device_update_jobs
            WHERE job_id=ANY($1::uuid[]) ORDER BY job_id`,
          [[update.jobId, status.jobId]],
        );
        for (const detail of details)
          assert.equal(detail.import_job_id, importJob.jobId);
        assert.equal(
          details.find((detail) => detail.job_id === status.jobId)
            .wait_for_job_id,
          update.jobId,
        );
        // The caller drops the preview targets after the link, and the links stay.
        const dropped = await result(
          'SELECT cc.drop_confirmed_preview_targets($1) AS result',
          [JSON.stringify([update.previewId, status.previewId])],
        );
        assert.equal(dropped, 6);
        assert.equal(
          await count(
            'SELECT count(*)::integer AS n FROM cc.device_update_preview_targets WHERE preview_id=ANY($1::uuid[])',
            [[update.previewId, status.previewId]],
          ),
          0,
        );
        assert.equal(
          await count(
            'SELECT count(*)::integer AS n FROM cc.device_import_changes WHERE job_id=$1 AND linked_job_id IS NOT NULL',
            [importJob.jobId],
          ),
          2,
        );
      },
    );

    await check(
      'the receipt counts the target count of a pipeline job and the operation rows of an old job',
      async () => {
        const actor = await makePrincipal({ grants: [district('jobs:read')] });
        const pipeline = await makePipelineWriteJob({
          requestedBy: actor.id,
          batches: 2,
          itemCount: 3,
          targetCount: 7,
        });
        for (let index = 1; index <= 2; index += 1)
          await admin(
            `INSERT INTO cc.device_update_operations(job_id,operation_number,device_id,serial_number,
              org_unit_path,batch,status)
            VALUES($1,$2,$3,$4,'/B9A School',0,'pending')`,
            [
              pipeline.jobId,
              index,
              `b9a-op-${index}`,
              `SERIAL-b9a-op-${index}`,
            ],
          );
        const pipelineReceipt = await receipt(pipeline.jobId);
        assert.equal(pipelineReceipt.status, 'accepted');
        assert.equal(pipelineReceipt.deviceCount, 7);
        assert.equal(pipelineReceipt.updateCount, 7);
        const old = await makeOldWriteJob({
          status: 'accepted',
          targetCount: 5,
        });
        for (let index = 1; index <= 3; index += 1)
          await admin(
            `INSERT INTO cc.device_update_operations(job_id,operation_number,device_id,serial_number,
              org_unit_path,batch,status)
            VALUES($1,$2,$3,$4,'/B9A School',0,'pending')`,
            [
              old.jobId,
              index,
              `b9a-old-op-${index}`,
              `SERIAL-b9a-old-op-${index}`,
            ],
          );
        const oldReceipt = await receipt(old.jobId);
        assert.equal(oldReceipt.status, 'accepted');
        assert.equal(oldReceipt.deviceCount, 5);
        assert.equal(oldReceipt.updateCount, 3);
      },
    );

    await check(
      'the begin check answers each refusal of the confirmation, existing, and ready',
      async () => {
        const actor = await writeActor();
        const digest = 'a'.repeat(64);
        // Every fixture comes first, so the row-count assertions count only what the checks write.
        const ready = await makePreview({ createdBy: actor, eligible: 2 });
        const staleAction = await makePreview({
          createdBy: actor,
          actionVersion: 2,
        });
        const unsealed = await makePreview({ createdBy: actor, digest: null });
        const conflicted = await makePreview({
          createdBy: actor,
          eligible: 1,
          conflicts: 1,
        });
        const confirmed = await makePipelineWriteJob({
          requestedBy: actor.id,
          batches: 1,
          itemCount: 2,
          targetCount: 2,
        });
        const expired = await makePreview({
          createdBy: actor,
          expiresSeconds: -60,
        });
        const phrasePreview = await makePreview({
          createdBy: actor,
          action: 'wipe-users',
        });
        const frozen = await makePreview({
          createdBy: actor,
          previewGeneration: generation + 1,
        });
        const empty = await makePreview({ createdBy: actor, eligible: 0 });
        const before = {
          jobs: await count('SELECT count(*)::integer AS n FROM cc.jobs'),
          targets: await count(
            'SELECT count(*)::integer AS n FROM cc.device_update_preview_targets',
          ),
          events: await count(
            'SELECT count(*)::integer AS n FROM cc.security_events',
          ),
        };
        // not-found: an unknown preview answers before any lock.
        const missing = randomUUID();
        assert.equal(
          (await begin(actor, missing, digest)).outcome,
          'not-found',
        );
        assert.equal(
          (await confirm(actor, missing, digest)).outcome,
          'not-found',
        );
        // ready: a sealed, eligible, live preview.
        assert.deepEqual(await begin(actor, ready.previewId, digest), {
          outcome: 'ready',
        });
        // permission-changed: a stale permission version refuses both calls.
        const stale = { ...actor, version: actor.version + 1 };
        assert.equal(
          (await begin(stale, ready.previewId, digest)).outcome,
          'permission-changed',
        );
        assert.equal(
          (await confirm(stale, ready.previewId, digest)).outcome,
          'permission-changed',
        );
        // preview-changed: the frozen action version is no longer current.
        assert.equal(
          (await begin(actor, staleAction.previewId, digest)).outcome,
          'preview-changed',
        );
        assert.equal(
          (await confirm(actor, staleAction.previewId, digest)).outcome,
          'preview-changed',
        );
        // preview-unsealed: no digest matches an unsealed preview.
        assert.equal(
          (await begin(actor, unsealed.previewId, digest)).outcome,
          'preview-unsealed',
        );
        assert.equal(
          (await confirm(actor, unsealed.previewId, digest)).outcome,
          'preview-unsealed',
        );
        // preview-conflict: a frozen conflict device never confirms.
        assert.equal(
          (await begin(actor, conflicted.previewId, digest)).outcome,
          'preview-conflict',
        );
        assert.equal(
          (await confirm(actor, conflicted.previewId, digest)).outcome,
          'preview-conflict',
        );
        // existing: a preview that holds a job answers the same receipt.
        const existingBegin = await begin(actor, confirmed.previewId, digest);
        const existingConfirm = await confirm(
          actor,
          confirmed.previewId,
          digest,
        );
        assert.equal(existingBegin.outcome, 'existing');
        assert.equal(existingConfirm.outcome, 'existing');
        assert.deepEqual(existingBegin.receipt, existingConfirm.receipt);
        assert.equal(existingBegin.receipt.updateCount, 2);
        // preview-expired: the fast path refuses an expired preview.
        const expiredBegin = await begin(actor, expired.previewId, digest);
        const expiredConfirm = await confirm(actor, expired.previewId, digest);
        assert.equal(expiredBegin.outcome, 'preview-expired');
        assert.equal(expiredConfirm.outcome, 'preview-expired');
        assert.deepEqual(expiredBegin.expiresAt, expiredConfirm.expiresAt);
        // preview-changed: a different digest refuses both calls.
        assert.equal(
          (await begin(actor, ready.previewId, 'c'.repeat(64))).outcome,
          'preview-changed',
        );
        assert.equal(
          (await confirm(actor, ready.previewId, 'c'.repeat(64))).outcome,
          'preview-changed',
        );
        // phrase-mismatch: the typed phrase of the action.
        assert.equal(
          (await begin(actor, phrasePreview.previewId, digest, 'WRONG'))
            .outcome,
          'phrase-mismatch',
        );
        assert.equal(
          (await confirm(actor, phrasePreview.previewId, digest, 'WRONG'))
            .outcome,
          'phrase-mismatch',
        );
        // connection-changed: a preview that froze another generation.
        assert.equal(
          (await begin(actor, frozen.previewId, digest)).outcome,
          'connection-changed',
        );
        assert.equal(
          (await confirm(actor, frozen.previewId, digest)).outcome,
          'connection-changed',
        );
        // nothing-to-update: an eligible count of zero.
        assert.equal(
          (await begin(actor, empty.previewId, digest)).outcome,
          'nothing-to-update',
        );
        assert.equal(
          (await confirm(actor, empty.previewId, digest)).outcome,
          'nothing-to-update',
        );
        // The checks write no row.
        assert.equal(
          await count('SELECT count(*)::integer AS n FROM cc.jobs'),
          before.jobs,
        );
        assert.equal(
          await count(
            'SELECT count(*)::integer AS n FROM cc.device_update_preview_targets',
          ),
          before.targets,
        );
        assert.equal(
          await count('SELECT count(*)::integer AS n FROM cc.security_events'),
          before.events,
        );
      },
    );

    await check(
      'the finish check refuses after the expiry, a revoked grant, a disabled person, or a connection change',
      async () => {
        const actor = await writeActor();
        const digest = 'a'.repeat(64);
        // Every fixture comes first, so the row-count assertions count only what the checks write.
        const createdPreview = await makePreview({
          createdBy: actor,
          eligible: 2,
        });
        const createdJob = await makePipelineWriteJob({
          requestedBy: actor.id,
          batches: 1,
          itemCount: 2,
          targetCount: 2,
          preview: createdPreview,
        });
        const latePreview = await makePreview({
          createdBy: actor,
          eligible: 2,
        });
        const lateJob = await makePipelineWriteJob({
          requestedBy: actor.id,
          batches: 1,
          itemCount: 2,
          preview: latePreview,
        });
        await admin(
          `UPDATE cc.device_update_previews SET expires_at=clock_timestamp()-interval '1 second'
            WHERE preview_id=$1`,
          [latePreview.previewId],
        );
        const grantPreview = await makePreview({
          createdBy: actor,
          eligible: 2,
        });
        const grantJob = await makePipelineWriteJob({
          requestedBy: actor.id,
          batches: 1,
          itemCount: 2,
          preview: grantPreview,
        });
        const frozen = await makePreview({
          createdBy: actor,
          eligible: 2,
          previewGeneration: generation + 1,
        });
        const frozenJob = await makePipelineWriteJob({
          requestedBy: actor.id,
          batches: 1,
          itemCount: 2,
          preview: frozen,
        });
        const before = {
          jobs: await count('SELECT count(*)::integer AS n FROM cc.jobs'),
          events: await count(
            'SELECT count(*)::integer AS n FROM cc.security_events',
          ),
        };
        const created = await finish(
          actor,
          createdPreview.previewId,
          createdJob.jobId,
        );
        assert.equal(created.outcome, 'created');
        assert.equal(created.receipt.jobId, createdJob.jobId);
        assert.equal(created.receipt.updateCount, 2);
        // The preview must hold the job that the planner wrote.
        assert.equal(
          (await finish(actor, createdPreview.previewId, randomUUID())).outcome,
          'preview-changed',
        );
        // The expiry reads the clock again.
        assert.equal(
          (await finish(actor, latePreview.previewId, lateJob.jobId)).outcome,
          'preview-expired',
        );
        // A revoked write grant refuses the finish.
        await admin(
          `DELETE FROM cc.application_grants WHERE principal_id=$1 AND action='devices:bulk-actions'`,
          [actor.id],
        );
        assert.equal(
          (await finish(actor, grantPreview.previewId, grantJob.jobId)).outcome,
          'permission-changed',
        );
        await admin(
          `INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,'devices:bulk-actions',$2)`,
          [
            actor.id,
            JSON.stringify({ kind: 'district', customerId: customer }),
          ],
        );
        // A disabled person refuses the finish.
        await admin(
          'UPDATE cc.application_principals SET enabled=false WHERE id=$1',
          [actor.id],
        );
        assert.equal(
          (await finish(actor, grantPreview.previewId, grantJob.jobId)).outcome,
          'permission-changed',
        );
        await admin(
          'UPDATE cc.application_principals SET enabled=true WHERE id=$1',
          [actor.id],
        );
        // A connection change refuses the finish.
        assert.equal(
          (await finish(actor, frozen.previewId, frozenJob.jobId)).outcome,
          'connection-changed',
        );
        // The refused calls write nothing.
        assert.equal(
          await count('SELECT count(*)::integer AS n FROM cc.jobs'),
          before.jobs,
        );
        assert.equal(
          await count('SELECT count(*)::integer AS n FROM cc.security_events'),
          before.events,
        );
      },
    );

    await check(
      'a revoked write grant refuses the begin that waited behind the access change',
      async () => {
        const administrator = await makeAdministrator();
        const actor = await writeActor();
        const pendingPreview = await makePreview({
          createdBy: actor,
          eligible: 2,
        });
        const previewId = pendingPreview.previewId;
        const holder = await connect('cc-migrator', 'cc-app');
        const confirmer = await connect('cc-app', 'cc-app');
        const confirmerPid = await backendPid(confirmer);
        let pending = null;
        try {
          await holder.query('BEGIN');
          // The production access change takes the global access lock, and the begin takes it first
          // (017 rule G). Session A therefore takes it before the preview row, as the access change
          // does, and holds the preview row while session B begins.
          await holder.query('SELECT pg_advisory_xact_lock(7240173008)');
          await holder.query(
            'SELECT 1 FROM cc.device_update_previews WHERE preview_id=$1 FOR UPDATE',
            [previewId],
          );
          pending = callOn(confirmer, beginSql, [
            actor.id,
            actor.version,
            customer,
            previewId,
            digestOf(),
            null,
          ]);
          pending.catch(() => undefined);
          assert.equal(
            await waitBlocked(confirmerPid),
            true,
            'The begin waits on the global access lock.',
          );
          // The wait is an advisory-lock wait, so the begin takes the global access lock before the
          // preview row. A begin that took the row first would wait on the transaction instead.
          assert.equal(
            await waitLockType(confirmerPid),
            'advisory',
            'The begin reaches the global access lock before the preview row.',
          );
          // The production access function revokes the two write grants and advances the version.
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
          const answer = await pending;
          assert.equal(answer.outcome, 'permission-changed');
          const row = await adminRow(
            'SELECT job_id FROM cc.device_update_previews WHERE preview_id=$1',
            [previewId],
          );
          assert.equal(row.job_id, null);
          assert.equal(
            await count(
              `SELECT count(*)::integer AS n FROM cc.jobs WHERE requested_by=$1 AND status='running'`,
              [actor.id],
            ),
            0,
          );
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          await pending?.catch(() => undefined);
          await Promise.allSettled([holder.end(), confirmer.end()]);
        }
        // The control run answers ready.
        const controlActor = await writeActor();
        const controlPreview = await makePreview({
          createdBy: controlActor,
          eligible: 2,
        });
        assert.equal(
          (await begin(controlActor, controlPreview.previewId, digestOf()))
            .outcome,
          'ready',
        );
      },
    );

    await check(
      'the application role executes the two new functions and another role is refused',
      async () => {
        for (const signature of [
          'cc.begin_device_write_confirm(uuid,integer,text,uuid,text,text)',
          'cc.finish_device_write_confirm(uuid,integer,text,uuid,uuid)',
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
        // The replaced functions keep their released grants.
        for (const signature of [
          'cc.admit_device_update_job(text,boolean)',
          'cc.reserve_job_batches(text,integer)',
          'cc.request_job_batch_cancel(uuid,integer,text,text,uuid)',
          'cc.link_device_import_jobs(uuid,integer,text,uuid,uuid,jsonb,jsonb,uuid)',
        ])
          assert.equal(
            (
              await adminRow(
                'SELECT has_function_privilege($1,$2,$3) AS granted',
                ['cc-app', signature, 'EXECUTE'],
              )
            ).granted,
            true,
            `${signature} keeps its application grant.`,
          );
        const role = `cc-b9a-probe-${randomUUID().slice(0, 8)}`;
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
              [
                'SELECT cc.begin_device_write_confirm($1,$2,$3,$4,$5,$6)',
                [randomUUID(), 1, customer, randomUUID(), 'a'.repeat(64), null],
              ],
              [
                'SELECT cc.finish_device_write_confirm($1,$2,$3,$4,$5)',
                [randomUUID(), 1, customer, randomUUID(), randomUUID()],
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
    if (wasActive === false)
      await migrator
        .query('UPDATE cc.google_connection SET active=false')
        .catch(() => undefined);
  }
  return results;
}
