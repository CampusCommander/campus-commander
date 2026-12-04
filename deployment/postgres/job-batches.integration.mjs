import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// The job batch checks of card B1: the schema of addendum sections 2.2 to 2.6, the reservation of
// section 4.2, the batch states of section 4.3, the claim of section 6.1, the lease of section 6.2,
// the publish of sections 6.3 and 6.6 step 6, and the fan-in of section 8. Every check reports its own
// name, like the other integration files.
export async function qualifyJobBatches({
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
  const results = [];
  const failures = [];
  const jobs = [];
  const artifacts = [];
  const settings = [];
  const previews = [];
  const principals = [];
  let actor;
  const result = (text, values = []) =>
    runtime.query(text, values).then((r) => r.rows[0].result);
  const admin = (text, values = []) =>
    migrator.query(text, values).then((r) => r.rows);
  const adminRow = (text, values = []) =>
    migrator.query(text, values).then((r) => r.rows[0]);
  const check = async (name, body) => {
    const jobMark = jobs.length;
    const artifactMark = artifacts.length;
    const settingsMark = settings.length;
    const previewMark = previews.length;
    const principalMark = principals.length;
    try {
      // Every check owns the reservation state of the shared customer. The suite runs every module
      // on one database with one connection row, so a pipeline job that an earlier module left
      // otherwise counts in the slot limit and in the fair share (B10d removed the suites that
      // ended those rows).
      await clearPipeline();
      await body();
      results.push(`${name}: pass`);
    } catch (error) {
      failures.push(name);
      results.push(`${name}: FAIL ${error.message}`);
    }
    // Each check removes the rows it added, so its jobs never hold jobs_one_running for the next one.
    for (const jobId of jobs.splice(jobMark))
      await migrator
        .query('DELETE FROM cc.jobs WHERE job_id=$1', [jobId])
        .catch(() => undefined);
    for (const id of previews.splice(previewMark))
      await migrator
        .query('DELETE FROM cc.device_update_previews WHERE preview_id=$1', [
          id,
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
    for (const id of settings.splice(settingsMark))
      await migrator
        .query('DELETE FROM cc.job_settings_revisions WHERE request_id=$1', [
          id,
        ])
        .catch(() => undefined);
    for (const id of artifacts.splice(artifactMark))
      await migrator
        .query('DELETE FROM cc.artifacts WHERE id=$1', [id])
        .catch(() => undefined);
    process.stderr.write(`check ${results.at(-1)}\n`);
  };
  /** One staged file. The schema accepts a staging row without a digest or a size. */
  const makeArtifact = async () => {
    const id = `batch-file-${randomUUID()}`;
    await admin(
      `INSERT INTO cc.artifacts(id,backend,locator,schema_version,attempt_id)
        VALUES($1,'s3',gen_random_uuid()::text,1,$2)`,
      [id, randomUUID()],
    );
    artifacts.push(id);
    return id;
  };
  const prefix = {
    'inventory-refresh': ['REF', 'cc.job_number_ref'],
    'device-update': ['UPD', 'cc.job_number_upd'],
    'device-command': ['CMD', 'cc.job_number_cmd'],
    'device-status': ['STS', 'cc.job_number_sts'],
    'device-import-apply': ['CHG', 'cc.job_number_chg'],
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
    reenable: 'devices:status',
    deprovision: 'devices:deprovision',
  };
  /** A confirmer with the two write action grants of its device write action. */
  const makeConfirmer = async (
    action = 'annotated-location',
    { enabled = true } = {},
  ) => {
    const id = randomUUID();
    await admin(
      `INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled)
        VALUES($1,'job-batches',$2,$2,$3)`,
      [id, `${randomUUID()}@example.org`, enabled],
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
   * A confirmer of the one import job: one principal holds the bulk action and the action grant of
   * every preview of the job (IMP-2 addendum section 8).
   */
  const makeImportConfirmer = async (actions) => {
    const id = randomUUID();
    await admin(
      `INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled)
        VALUES($1,'job-batches',$2,$2,true)`,
      [id, `${randomUUID()}@example.org`],
    );
    principals.push(id);
    for (const granted of [
      'devices:bulk-actions',
      ...new Set(actions.map((action) => actionGrant[action])),
    ])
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
    return { id, version: row.permission_version };
  };
  /**
   * A pipeline job with its pending batches. Tests insert pipeline jobs directly. A device write job
   * also gets the frozen preview and detail row that the claim revalidation reads (section 6.1).
   */
  const makeJob = async ({
    kind = 'inventory-refresh',
    status = 'running',
    batches = 2,
    itemCount = 4,
    batchSize = null,
    cancel = false,
    failure = null,
    targetCount,
    pipeline = true,
    confirmer,
    previewActions = ['annotated-location'],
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
        batchSize ?? itemCount,
        pipeline ? batches : null,
        failure,
        cancel,
      ],
    );
    if (pipeline && kind === 'device-import-apply' && batches > 0) {
      // The one import job holds a preview per action and one detail row with a null preview id.
      const authority =
        confirmer ?? (await makeImportConfirmer(previewActions));
      for (const action of previewActions) {
        const previewId = randomUUID();
        await admin(
          `INSERT INTO cc.device_update_previews(preview_id,display_id,customer_id,created_by,
            permission_version,generation,action,action_version,selected,eligible,unchanged,excluded,
            manifest_digest,expires_at,job_id,deprovision_reason)
          VALUES($1,cc.job_display_id('PV',nextval('cc.preview_number_pv')),$2,$3,$4,$5,$6,1,0,0,0,0,
            'manifest-digest',clock_timestamp()+interval '1 hour',$7,$8)`,
          [
            previewId,
            customer,
            actor,
            authority.version,
            generation,
            action,
            jobId,
            action === 'deprovision'
              ? 'DEPROVISION_REASON_RETIRING_DEVICE'
              : null,
          ],
        );
        previews.push(previewId);
      }
      await admin(
        `INSERT INTO cc.device_update_jobs(job_id,preview_id,action,confirmed_by,
          confirmer_permission_version,delegated_subject,device_count)
        VALUES($1,NULL,'import-changes',$2,$3,'admin@example.org',$4)`,
        [jobId, authority.id, authority.version, total],
      );
    } else if (pipeline && actionOf[kind] && batches > 0) {
      const authority = confirmer ?? (await makeConfirmer(actionOf[kind]));
      const previewId = randomUUID();
      await admin(
        `INSERT INTO cc.device_update_previews(preview_id,display_id,customer_id,created_by,
          permission_version,generation,action,action_version,selected,eligible,unchanged,excluded,
          manifest_digest,expires_at)
        VALUES($1,cc.job_display_id('PV',nextval('cc.preview_number_pv')),$2,$3,$4,$5,$6,1,0,0,0,0,
          'manifest-digest',clock_timestamp()+interval '1 hour')`,
        [
          previewId,
          customer,
          actor,
          authority.version,
          generation,
          authority.action,
        ],
      );
      previews.push(previewId);
      await admin(
        `INSERT INTO cc.device_update_jobs(job_id,preview_id,action,confirmed_by,
          confirmer_permission_version,delegated_subject)
        VALUES($1,$2,$3,$4,$5,'admin@example.org')`,
        [jobId, previewId, authority.action, authority.id, authority.version],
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
  const jobRow = (jobId) =>
    adminRow(
      `SELECT status,finished_at,started_at,succeeded,failed,unknown,skipped,cancelled,expired,
        failure,revision,batch_size,batch_count,last_dispatched_at
        FROM cc.jobs WHERE job_id=$1`,
      [jobId],
    );
  const batchRow = (jobId, batch) =>
    adminRow('SELECT * FROM cc.job_batches WHERE job_id=$1 AND batch=$2', [
      jobId,
      batch,
    ]);
  const publicationCount = async (jobId) =>
    (
      await adminRow(
        'SELECT count(*)::integer AS n FROM cc.job_publications WHERE job_id=$1',
        [jobId],
      )
    ).n;
  const reserve = (concurrency) =>
    result('SELECT cc.reserve_job_batches($1,$2) AS result', [
      customer,
      concurrency,
    ]);
  /**
   * End every pipeline job and open batch of the shared customer that an earlier check or module
   * left. One database and one connection row serve every module of the suite, so a leftover job
   * otherwise takes a slot of the pass limit and a share of the fair order.
   */
  const clearPipeline = async () => {
    await admin(
      `UPDATE cc.job_batches b SET status='skipped',attempt_id=NULL,execution_id=NULL,
        lease_expires_at=NULL,start_deadline_at=NULL,close_reason='interrupted',
        settled_at=clock_timestamp(),changed_at=clock_timestamp()
      WHERE b.status IN ('pending','starting','running') AND b.job_id IN
        (SELECT job_id FROM cc.jobs WHERE customer_id=$1 AND batch_count IS NOT NULL)`,
      [customer],
    );
    await admin(
      `UPDATE cc.jobs SET status='failed',failure=COALESCE(failure,'interrupted'),
        finished_at=COALESCE(finished_at,clock_timestamp()),changed_at=clock_timestamp()
      WHERE customer_id=$1 AND batch_count IS NOT NULL AND status='running'`,
      [customer],
    );
  };
  const claim = (jobId, batch, attempt) =>
    result('SELECT cc.claim_job_batch($1,$2,$3,$4,$5) AS result', [
      customer,
      jobId,
      batch,
      attempt,
      `execution-${randomUUID()}`,
    ]);
  const renew = (jobId, batch, attempt) =>
    result('SELECT cc.renew_job_batch_lease($1,$2,$3,$4) AS result', [
      customer,
      jobId,
      batch,
      attempt,
    ]);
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
  const publishOn = async (
    client,
    jobId,
    batch,
    attempt,
    version,
    value,
    final,
    nextPollAt = null,
    artifactId,
  ) => {
    const resultArtifact = artifactId ?? (await makeArtifact());
    const rows = await client.query(
      `SELECT cc.publish_job_batch_version($1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz) AS result`,
      [
        customer,
        jobId,
        batch,
        attempt,
        version,
        resultArtifact,
        JSON.stringify(value),
        final,
        nextPollAt,
      ],
    );
    return rows.rows[0].result;
  };
  const publish = (
    jobId,
    batch,
    attempt,
    version,
    value,
    final,
    nextPollAt = null,
    artifactId,
  ) =>
    publishOn(
      runtime,
      jobId,
      batch,
      attempt,
      version,
      value,
      final,
      nextPollAt,
      artifactId,
    );
  const backendPid = async (client) =>
    (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  /** Wait until a statement of `pid` blocks, and prove the holder owns a lock it waits on. */
  const waitBlocked = async (pid, holderPid, label = 'the call') => {
    let last = null;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const row = (
        await migrator.query(
          `SELECT wait_event_type,wait_event,pg_blocking_pids($1::int) AS blockers
            FROM pg_stat_activity WHERE pid=$1::int`,
          [pid],
        )
      ).rows[0];
      last = row ?? null;
      if (row && holderPid !== null && row.blockers.includes(holderPid)) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`${label} never blocked: ${JSON.stringify(last)}`);
  };
  /** Reserve one batch and claim it, so the check holds a live attempt. */
  const started = async (options = {}) => {
    const jobId = await makeJob(options);
    const reserved = await reserve(options.concurrency ?? 4);
    const one = reserved.find((entry) => entry.jobId === jobId);
    assert.ok(one, 'The reservation names the job.');
    const answer = await claim(jobId, one.batch, one.attemptId);
    assert.equal(answer.outcome, 'claimed');
    return { jobId, batch: one.batch, attempt: one.attemptId, answer };
  };
  /** A settled batch built directly, for the fan-in checks. */
  const settledBatch = async (jobId, batch, firstItem, overrides) => {
    const input = await makeArtifact();
    const value = counts(overrides);
    await admin(
      `INSERT INTO cc.job_batches(job_id,batch,first_item,item_count,input_artifact_id,status,
        result_artifact_id,result_version,succeeded,failed,unknown,skipped,cancelled,expired,issued,
        settled_at)
      VALUES($1,$2,$3,$4,$5,'settled',$5,1,$6,$7,$8,$9,$10,$11,$12,clock_timestamp())`,
      [
        jobId,
        batch,
        firstItem,
        value.succeeded +
          value.failed +
          value.unknown +
          value.skipped +
          value.cancelled +
          value.expired +
          value.issued,
        input,
        value.succeeded,
        value.failed,
        value.unknown,
        value.skipped,
        value.cancelled,
        value.expired,
        value.issued,
      ],
    );
  };
  const fanIn = (jobId) =>
    migrator
      .query('SELECT cc.fan_in_job_batches($1) AS result', [jobId])
      .then((r) => r.rows[0].result);
  try {
    await migrator.query('UPDATE cc.google_connection SET active=true');
    actor = randomUUID();
    await admin(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$3)',
      [actor, 'job-batches', `${randomUUID()}@example.org`],
    );

    await check(
      'the schema of sections 2.2 to 2.6 holds its columns, bounds, indexes, and grants',
      async () => {
        for (const [table, columns] of [
          [
            'cc.job_batches',
            [
              'batch',
              'first_item',
              'item_count',
              'input_artifact_id',
              'status',
              'attempt_id',
              'attempt_count',
              'execution_id',
              'start_deadline_at',
              'lease_expires_at',
              'claimed_at',
              'heartbeat_at',
              'result_artifact_id',
              'result_version',
              'succeeded',
              'failed',
              'unknown',
              'skipped',
              'cancelled',
              'expired',
              'issued',
              'close_reason',
              'next_poll_at',
              'poll_attempt',
              'poll_lease_expires_at',
              'stop_reason',
              'verify_attempt',
              'verify_lease_expires_at',
              'settled_at',
              'changed_at',
            ],
          ],
          [
            'cc.job_audit_files',
            [
              'job_id',
              'role',
              'batch',
              'result_version',
              'artifact_id',
              'recorded_at',
            ],
          ],
          [
            'cc.job_settings_revisions',
            [
              'request_id',
              'customer_id',
              'revision',
              'settings',
              'actor_id',
              'actor_version',
              'saved_at',
              'correlation_id',
            ],
          ],
        ]) {
          const names = (
            await admin(
              `SELECT column_name FROM information_schema.columns
                WHERE table_schema='cc' AND table_name=$1`,
              [table.replace('cc.', '')],
            )
          ).map((row) => row.column_name);
          for (const column of columns)
            assert.ok(names.includes(column), `${table} holds ${column}.`);
        }
        const jobColumns = (
          await admin(
            `SELECT column_name FROM information_schema.columns
              WHERE table_schema='cc' AND table_name='jobs'`,
          )
        ).map((row) => row.column_name);
        for (const column of [
          'batch_size',
          'batch_count',
          'last_dispatched_at',
        ])
          assert.ok(jobColumns.includes(column), `cc.jobs holds ${column}.`);
        const indexes = (
          await admin(
            `SELECT indexname FROM pg_indexes
              WHERE schemaname='cc' AND tablename='job_batches' ORDER BY indexname`,
          )
        ).map((row) => row.indexname);
        assert.deepEqual(indexes, [
          'job_batches_active',
          'job_batches_pkey',
          'job_batches_poll',
        ]);
        const privileges = await adminRow(
          `SELECT has_table_privilege('cc-app','cc.job_audit_files','INSERT') AS insert_ok,
            has_table_privilege('cc-app','cc.job_audit_files','SELECT') AS select_ok,
            has_table_privilege('cc-app','cc.job_audit_files','UPDATE') AS update_ok,
            has_table_privilege('cc-app','cc.job_audit_files','DELETE') AS delete_ok,
            has_table_privilege('cc-app','cc.job_batches','SELECT') AS batch_read`,
        );
        assert.equal(privileges.insert_ok, true);
        assert.equal(privileges.select_ok, true);
        assert.equal(privileges.update_ok, false);
        assert.equal(privileges.delete_ok, false);
        // Card B6a grants the batch read to the application role, so the detail loader and the
        // reads of section 10.3 see the batch rows. The write grants stay closed.
        assert.equal(privileges.batch_read, true);
      },
    );

    await check(
      'the effective settings are the newest revision or the section 2.4 defaults',
      async () => {
        assert.deepEqual(
          await result('SELECT cc.job_settings($1) AS result', [customer]),
          {
            batchConcurrency: 4,
            jobBatchSize: 500,
            googleBatchLimit: 250,
            quotaTimeLimitSeconds: 900,
            quotaMaxWaitSeconds: 60,
          },
        );
        assert.equal(
          (
            await result('SELECT cc.job_settings($1,$2) AS result', [
              customer,
              10,
            ])
          ).batchConcurrency,
          10,
        );
        const save = async (revision, value) => {
          const requestId = randomUUID();
          await admin(
            `INSERT INTO cc.job_settings_revisions(request_id,customer_id,revision,settings,
              actor_id,actor_version,correlation_id)
            VALUES($1,$2,$3,$4,$5,1,$6)`,
            [requestId, customer, revision, value, actor, randomUUID()],
          );
          settings.push(requestId);
        };
        await save(1, {
          batchConcurrency: 6,
          jobBatchSize: 100,
          googleBatchLimit: 50,
          quotaTimeLimitSeconds: 120,
          quotaMaxWaitSeconds: 5,
        });
        await save(2, {
          batchConcurrency: 8,
          jobBatchSize: 200,
          googleBatchLimit: 100,
          quotaTimeLimitSeconds: 600,
          quotaMaxWaitSeconds: 30,
        });
        assert.deepEqual(
          await result('SELECT cc.job_settings($1,$2) AS result', [
            customer,
            2,
          ]),
          {
            batchConcurrency: 8,
            jobBatchSize: 200,
            googleBatchLimit: 100,
            quotaTimeLimitSeconds: 600,
            quotaMaxWaitSeconds: 30,
          },
        );
        for (const bad of [
          {
            batchConcurrency: 0,
            jobBatchSize: 500,
            googleBatchLimit: 250,
            quotaTimeLimitSeconds: 900,
            quotaMaxWaitSeconds: 60,
          },
          {
            batchConcurrency: 4,
            jobBatchSize: 1001,
            googleBatchLimit: 250,
            quotaTimeLimitSeconds: 900,
            quotaMaxWaitSeconds: 60,
          },
          {
            batchConcurrency: 4,
            jobBatchSize: 500,
            googleBatchLimit: 251,
            quotaTimeLimitSeconds: 900,
            quotaMaxWaitSeconds: 60,
          },
          {
            batchConcurrency: 4,
            jobBatchSize: 500,
            googleBatchLimit: 250,
            quotaTimeLimitSeconds: 59,
            quotaMaxWaitSeconds: 60,
          },
          {
            batchConcurrency: 4,
            jobBatchSize: 500,
            googleBatchLimit: 250,
            quotaTimeLimitSeconds: 900,
            quotaMaxWaitSeconds: 301,
          },
          {
            batchConcurrency: 4,
            jobBatchSize: 500,
            googleBatchLimit: 250,
            quotaTimeLimitSeconds: 900,
            quotaMaxWaitSeconds: 60,
            extra: 1,
          },
          {
            batchConcurrency: 'abc',
            jobBatchSize: 500,
            googleBatchLimit: 250,
            quotaTimeLimitSeconds: 900,
            quotaMaxWaitSeconds: 60,
          },
          { batchConcurrency: 4, jobBatchSize: 500 },
        ])
          await assert.rejects(
            admin(
              `INSERT INTO cc.job_settings_revisions(request_id,customer_id,revision,settings,
                actor_id,actor_version,correlation_id)
              VALUES($1,$2,3,$3,$4,1,$5)`,
              [randomUUID(), customer, bad, actor, randomUUID()],
            ),
            (error) => error.code === '23514',
            `${JSON.stringify(bad)} must violate the settings check.`,
          );
      },
    );

    await check(
      'the first reservation pass gives each of two jobs of one kind half of x (J10)',
      async () => {
        const first = await makeJob({ batches: 4 });
        const second = await makeJob({ batches: 4 });
        const reserved = await reserve(4);
        assert.equal(reserved.length, 4);
        assert.equal(
          reserved.filter((entry) => entry.jobId === first).length,
          2,
        );
        assert.equal(
          reserved.filter((entry) => entry.jobId === second).length,
          2,
        );
        for (const entry of reserved) {
          const row = await batchRow(entry.jobId, entry.batch);
          assert.equal(row.status, 'starting');
          assert.equal(row.attempt_id, entry.attemptId);
          assert.equal(row.attempt_count, 1);
          const stamp = await adminRow(
            `SELECT (b.start_deadline_at>=clock_timestamp()+interval '119 seconds') AS ahead
              FROM cc.job_batches b WHERE b.job_id=$1 AND b.batch=$2`,
            [entry.jobId, entry.batch],
          );
          assert.equal(stamp.ahead, true);
        }
        assert.notEqual((await jobRow(first)).last_dispatched_at, null);
        // The confirmed-later job takes the next freed slot before an older job with more active batches.
        const held = reserved.find((entry) => entry.jobId === first);
        const claimed = await claim(first, held.batch, held.attemptId);
        assert.equal(claimed.outcome, 'claimed');
        const published = await publish(
          first,
          held.batch,
          held.attemptId,
          1,
          counts({ succeeded: 2 }),
          true,
        );
        assert.equal(published.outcome, 'published');
        const later = await makeJob({ batches: 2 });
        const next = await reserve(4);
        assert.equal(next.length, 1);
        assert.equal(next[0].jobId, later);
      },
    );

    await check(
      'a pass never reserves beyond x, never returns more than 64, and skips a cancelled job',
      async () => {
        const jobId = await makeJob({ batches: 5, itemCount: 1 });
        assert.equal((await reserve(2)).length, 2);
        assert.equal((await reserve(2)).length, 0);
        assert.equal(
          (
            await admin(
              'SELECT count(*)::integer AS n FROM cc.job_batches WHERE job_id=$1 AND status=$2',
              [jobId, 'starting'],
            )
          )[0].n,
          2,
        );
        for (const batch of [0, 1])
          await admin(
            "UPDATE cc.job_batches SET status='settled' WHERE job_id=$1 AND batch=$2",
            [jobId, batch],
          );
        // The job holds no pending batch now, so the 64-batch pass reserves only the wide job.
        await admin(
          "UPDATE cc.job_batches SET status='settled' WHERE job_id=$1 AND status='pending'",
          [jobId],
        );
        const wide = await makeJob({ batches: 70, itemCount: 1 });
        const cap = await reserve(64);
        assert.equal(cap.length, 64);
        assert.equal(
          cap.every((entry) => entry.jobId === wide),
          true,
        );
        assert.equal((await reserve(64)).length, 0);
        // A job with a cancel request is never reserved, even with a free slot.
        for (const entry of cap)
          await admin(
            "UPDATE cc.job_batches SET status='settled' WHERE job_id=$1 AND batch=$2",
            [entry.jobId, entry.batch],
          );
        const cancelled = await makeJob({ batches: 2, cancel: true });
        const after = await reserve(4);
        assert.equal(
          after.some((entry) => entry.jobId === cancelled),
          false,
        );
        assert.equal(
          (
            await admin(
              'SELECT count(*)::integer AS n FROM cc.job_batches WHERE job_id=$1 AND status=$2',
              [cancelled, 'starting'],
            )
          )[0].n,
          0,
        );
      },
    );

    await check(
      'a pass considers only jobs with a batch_count (section 4.2)',
      async () => {
        const oldPath = await makeJob({
          batches: 2,
          itemCount: 1,
          pipeline: false,
        });
        assert.equal((await jobRow(oldPath)).batch_count, null);
        const reserved = await reserve(4);
        assert.equal(
          reserved.some((entry) => entry.jobId === oldPath),
          false,
        );
        assert.equal((await batchRow(oldPath, 0)).status, 'pending');
      },
    );

    await check(
      'a cancellation committed during the header wait prevents a reservation',
      async () => {
        const jobId = await makeJob({ batches: 1, itemCount: 1 });
        const holder = await connect('postgres', 'cc-app');
        const waiter = await connect('cc-app', 'cc-app');
        let pending;
        try {
          await holder.query('BEGIN');
          await holder.query(
            `UPDATE cc.jobs SET cancel_requested_at=clock_timestamp(),cancel_requested_by=$2
              WHERE job_id=$1`,
            [jobId, actor],
          );
          const holderPid = await backendPid(holder);
          const waiterPid = await backendPid(waiter);
          pending = waiter
            .query('SELECT cc.reserve_job_batches($1,$2) AS result', [
              customer,
              1,
            ])
            .then((rows) => rows.rows[0].result);
          await waitBlocked(waiterPid, holderPid, 'the reservation');
          await holder.query('COMMIT');
          assert.deepEqual(await pending, []);
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          await pending?.catch(() => undefined);
          await close(holder);
          await close(waiter);
        }
        const batch = await batchRow(jobId, 0);
        assert.equal(batch.status, 'pending');
        assert.equal(batch.attempt_id, null);
        assert.equal(batch.attempt_count, 0);
        assert.equal(batch.start_deadline_at, null);
        assert.equal((await jobRow(jobId)).last_dispatched_at, null);
      },
    );

    await check(
      'the claim answers superseded, busy, done, and stopped (section 6.1)',
      async () => {
        const jobId = await makeJob({
          kind: 'device-update',
          batches: 1,
          itemCount: 4,
          batchSize: 4,
        });
        const reserved = (await reserve(4)).find(
          (entry) => entry.jobId === jobId,
        );
        assert.ok(reserved);
        assert.equal(
          (await claim(jobId, 0, randomUUID())).outcome,
          'superseded',
        );
        const startedAnswer = await claim(jobId, 0, reserved.attemptId);
        assert.equal(startedAnswer.outcome, 'claimed');
        assert.equal(
          startedAnswer.inputArtifactId,
          (await batchRow(jobId, 0)).input_artifact_id,
        );
        assert.equal(startedAnswer.resultArtifactId, null);
        assert.equal(startedAnswer.resultVersion, 0);
        assert.deepEqual(startedAnswer.settings, {
          batchConcurrency: 4,
          jobBatchSize: 500,
          googleBatchLimit: 250,
          quotaTimeLimitSeconds: 900,
          quotaMaxWaitSeconds: 60,
        });
        assert.equal((await claim(jobId, 0, randomUUID())).outcome, 'busy');
        const lease = await renew(jobId, 0, reserved.attemptId);
        assert.equal(lease.outcome, 'renewed');
        assert.equal(lease.cancelRequested, false);
        assert.equal(lease.stopReason, null);
        const published = await publish(
          jobId,
          0,
          reserved.attemptId,
          1,
          counts({ succeeded: 4 }),
          true,
        );
        assert.equal(published.outcome, 'published');
        assert.equal(published.batchStatus, 'settled');
        assert.equal(
          (await claim(jobId, 0, reserved.attemptId)).outcome,
          'done',
        );
        // A cancel request on a reserved batch without a version ends it as cancelled, with the fan-in.
        const cancelJob = await makeJob({
          kind: 'device-update',
          batches: 1,
          itemCount: 3,
          batchSize: 3,
        });
        const cancelStart = (await reserve(4)).find(
          (entry) => entry.jobId === cancelJob,
        );
        assert.ok(cancelStart);
        await admin(
          'UPDATE cc.jobs SET cancel_requested_at=clock_timestamp(),cancel_requested_by=$2 WHERE job_id=$1',
          [cancelJob, actor],
        );
        const stopped = await claim(cancelJob, 0, cancelStart.attemptId);
        assert.deepEqual(stopped, {
          outcome: 'stopped',
          cancelRequested: true,
          closeReason: 'cancelled',
        });
        const ended = await batchRow(cancelJob, 0);
        assert.equal(ended.status, 'cancelled');
        assert.equal(ended.cancelled, 3);
        assert.equal(ended.close_reason, 'cancelled');
        assert.equal(ended.attempt_id, null);
        assert.notEqual(ended.settled_at, null);
        const job = await jobRow(cancelJob);
        assert.equal(job.status, 'cancelled');
        assert.notEqual(job.finished_at, null);
        assert.equal(job.cancelled, 3);
        // A running batch with a version gets close_reason, and the closing write of section 6.5 ends it.
        const versioned = await started({
          kind: 'device-update',
          batches: 1,
          itemCount: 2,
        });
        const first = await publish(
          versioned.jobId,
          versioned.batch,
          versioned.attempt,
          1,
          counts({ succeeded: 1 }),
          false,
        );
        assert.equal(first.outcome, 'published');
        await admin(
          'UPDATE cc.jobs SET cancel_requested_at=clock_timestamp(),cancel_requested_by=$2 WHERE job_id=$1',
          [versioned.jobId, actor],
        );
        const fenced = await claim(
          versioned.jobId,
          versioned.batch,
          versioned.attempt,
        );
        assert.equal(fenced.outcome, 'stopped');
        const held = await batchRow(versioned.jobId, versioned.batch);
        assert.equal(held.status, 'running');
        assert.equal(held.close_reason, 'cancelled');
        assert.equal(held.attempt_id, null);
        assert.equal(held.result_version, 1);
        assert.equal(held.settled_at, null);
        // A stop without a version ends the batch skipped, and the job failed. The kind is a refresh job,
        // because the running update job above holds the one write slot of this customer.
        const stoppedJob = await makeJob({
          kind: 'inventory-refresh',
          batches: 1,
          itemCount: 2,
          failure: 'quota',
        });
        const stoppedStart = (await reserve(4)).find(
          (entry) => entry.jobId === stoppedJob,
        );
        assert.ok(stoppedStart);
        const skipped = await claim(stoppedJob, 0, stoppedStart.attemptId);
        assert.deepEqual(skipped, {
          outcome: 'stopped',
          cancelRequested: false,
          closeReason: 'quota',
        });
        const endedBatch = await batchRow(stoppedJob, 0);
        assert.equal(endedBatch.status, 'skipped');
        assert.equal(endedBatch.skipped, 2);
        assert.equal(endedBatch.close_reason, 'quota');
        const endedJob = await jobRow(stoppedJob);
        assert.equal(endedJob.status, 'failed');
        assert.notEqual(endedJob.finished_at, null);
      },
    );

    await check(
      'the claim revalidates the confirmer, its grants, and the connection before it claims',
      async () => {
        const cases = [
          [
            'a disabled confirmer',
            async (authority) =>
              admin(
                'UPDATE cc.application_principals SET enabled=false WHERE id=$1',
                [authority.id],
              ),
            'permission-changed',
          ],
          [
            'a removed devices:write grant',
            async (authority) =>
              admin(
                "DELETE FROM cc.application_grants WHERE principal_id=$1 AND action='devices:write'",
                [authority.id],
              ),
            'permission-changed',
          ],
          [
            'a stale job generation',
            async (authority, jobId) =>
              admin(
                'UPDATE cc.jobs SET generation=generation+1 WHERE job_id=$1',
                [jobId],
              ),
            'connection-changed',
          ],
          [
            'a disconnected connection',
            async () => admin('UPDATE cc.google_connection SET active=false'),
            'connection-changed',
          ],
        ];
        for (const [name, breakAuthority, expected] of cases) {
          const authority = await makeConfirmer('annotated-location');
          const jobId = await makeJob({
            kind: 'device-update',
            batches: 1,
            itemCount: 2,
            batchSize: 2,
            confirmer: authority,
          });
          const reserved = (await reserve(4)).find(
            (entry) => entry.jobId === jobId,
          );
          assert.ok(reserved, `${name}: the job is reserved.`);
          await breakAuthority(authority, jobId);
          let answer;
          try {
            answer = await claim(jobId, 0, reserved.attemptId);
          } finally {
            await admin('UPDATE cc.google_connection SET active=true');
          }
          assert.deepEqual(
            answer,
            {
              outcome: 'stopped',
              cancelRequested: false,
              closeReason: expected,
            },
            `${name} stops the claim.`,
          );
          const batch = await batchRow(jobId, 0);
          assert.equal(batch.status, 'skipped');
          assert.equal(batch.skipped, 2);
          assert.equal(batch.close_reason, expected);
          assert.equal(batch.attempt_id, null);
          assert.notEqual(batch.settled_at, null);
          const job = await jobRow(jobId);
          assert.equal(job.failure, expected);
          assert.equal(job.status, 'failed');
          assert.notEqual(job.finished_at, null);
        }
        // The valid control keeps its authority and claims.
        const authority = await makeConfirmer('annotated-location');
        const jobId = await makeJob({
          kind: 'device-update',
          batches: 1,
          itemCount: 2,
          batchSize: 2,
          confirmer: authority,
        });
        const reserved = (await reserve(4)).find(
          (entry) => entry.jobId === jobId,
        );
        assert.ok(reserved);
        const claimed = await claim(jobId, 0, reserved.attemptId);
        assert.equal(claimed.outcome, 'claimed');
        assert.equal(claimed.resultVersion, 0);
        assert.equal((await jobRow(jobId)).failure, null);
      },
    );

    await check(
      'the claim of the one import job revalidates every preview action',
      async () => {
        const authority = await makeImportConfirmer([
          'annotated-location',
          'deprovision',
        ]);
        const jobId = await makeJob({
          kind: 'device-import-apply',
          batches: 1,
          itemCount: 2,
          batchSize: 2,
          previewActions: ['annotated-location', 'deprovision'],
          confirmer: authority,
        });
        let reserved = (await reserve(4)).find(
          (entry) => entry.jobId === jobId,
        );
        assert.ok(reserved);
        // The Deprovision grant leaves: the whole job stops, field items included (addendum E5 and
        // G16).
        await admin(
          "DELETE FROM cc.application_grants WHERE principal_id=$1 AND action='devices:deprovision'",
          [authority.id],
        );
        assert.deepEqual(await claim(jobId, 0, reserved.attemptId), {
          outcome: 'stopped',
          cancelRequested: false,
          closeReason: 'permission-changed',
        });
        assert.equal((await jobRow(jobId)).failure, 'permission-changed');
        // A control with both grants claims its batch.
        const control = await makeImportConfirmer([
          'annotated-location',
          'deprovision',
        ]);
        const controlJob = await makeJob({
          kind: 'device-import-apply',
          batches: 1,
          itemCount: 2,
          batchSize: 2,
          previewActions: ['annotated-location', 'deprovision'],
          confirmer: control,
        });
        reserved = (await reserve(4)).find(
          (entry) => entry.jobId === controlJob,
        );
        assert.ok(reserved);
        assert.equal(
          (await claim(controlJob, 0, reserved.attemptId)).outcome,
          'claimed',
        );
      },
    );

    await check(
      'the claim revalidates the confirmer and the connection after its connection wait',
      async () => {
        // The claim locks the connection row before it revalidates. A credential read holds that row
        // FOR UPDATE, so each case starts the claim, waits on the held row, and commits its authority
        // change before the claim reads it (review R1 round 3).
        const stopCases = [
          {
            name: 'a disconnect',
            expected: 'connection-changed',
            breakAuthority: (holder) =>
              holder.query('UPDATE cc.google_connection SET active=false'),
          },
          {
            name: 'a disabled confirmer',
            expected: 'permission-changed',
            breakAuthority: (holder, authority) =>
              admin(
                'UPDATE cc.application_principals SET enabled=false WHERE id=$1',
                [authority.id],
              ),
          },
        ];
        for (const { name, expected, breakAuthority } of stopCases) {
          // The shared claim path serves all three device write kinds.
          for (const kind of [
            'device-update',
            'device-command',
            'device-status',
          ]) {
            const authority = await makeConfirmer(actionOf[kind]);
            const jobId = await makeJob({
              kind,
              batches: 1,
              itemCount: 2,
              batchSize: 2,
              confirmer: authority,
            });
            const reserved = (await reserve(4)).find(
              (entry) => entry.jobId === jobId,
            );
            assert.ok(reserved, `${name}/${kind}: the job is reserved.`);
            const holder = await connect('postgres', 'cc-app');
            const waiter = await connect('cc-app', 'cc-app');
            let pending;
            try {
              await holder.query('BEGIN');
              await holder.query(
                'SELECT 1 FROM cc.google_connection WHERE customer_id=$1 FOR UPDATE',
                [customer],
              );
              const holderPid = await backendPid(holder);
              const waiterPid = await backendPid(waiter);
              pending = waiter
                .query('SELECT cc.claim_job_batch($1,$2,$3,$4,$5) AS result', [
                  customer,
                  jobId,
                  0,
                  reserved.attemptId,
                  `execution-${randomUUID()}`,
                ])
                .then((rows) => rows.rows[0].result);
              await waitBlocked(
                waiterPid,
                holderPid,
                `${name}/${kind}: the claim connection wait`,
              );
              await breakAuthority(holder, authority);
              await holder.query('COMMIT');
              assert.deepEqual(
                await pending,
                {
                  outcome: 'stopped',
                  cancelRequested: false,
                  closeReason: expected,
                },
                `${name}/${kind}: the claim stops.`,
              );
            } finally {
              await holder.query('ROLLBACK').catch(() => undefined);
              await pending?.catch(() => undefined);
              await close(holder);
              await close(waiter);
              await admin('UPDATE cc.google_connection SET active=true');
              await admin(
                'UPDATE cc.application_principals SET enabled=true WHERE id=$1',
                [authority.id],
              );
            }
            const batch = await batchRow(jobId, 0);
            assert.equal(batch.status, 'skipped');
            assert.equal(batch.skipped, 2);
            assert.equal(batch.close_reason, expected);
            assert.equal(batch.attempt_id, null);
            assert.notEqual(batch.settled_at, null);
            const job = await jobRow(jobId);
            assert.equal(job.failure, expected);
            assert.equal(job.status, 'failed');
            assert.notEqual(job.finished_at, null);
          }
        }
        // The unchanged-authority control claims after the same wait.
        const authority = await makeConfirmer('annotated-location');
        const jobId = await makeJob({
          kind: 'device-update',
          batches: 1,
          itemCount: 2,
          batchSize: 2,
          confirmer: authority,
        });
        const reserved = (await reserve(4)).find(
          (entry) => entry.jobId === jobId,
        );
        assert.ok(reserved);
        const holder = await connect('postgres', 'cc-app');
        const waiter = await connect('cc-app', 'cc-app');
        let pending;
        try {
          await holder.query('BEGIN');
          await holder.query(
            'SELECT 1 FROM cc.google_connection WHERE customer_id=$1 FOR UPDATE',
            [customer],
          );
          const holderPid = await backendPid(holder);
          const waiterPid = await backendPid(waiter);
          pending = waiter
            .query('SELECT cc.claim_job_batch($1,$2,$3,$4,$5) AS result', [
              customer,
              jobId,
              0,
              reserved.attemptId,
              `execution-${randomUUID()}`,
            ])
            .then((rows) => rows.rows[0].result);
          await waitBlocked(waiterPid, holderPid, 'the control claim wait');
          await holder.query('COMMIT');
          const answer = await pending;
          assert.equal(answer.outcome, 'claimed');
          assert.equal(answer.batch, 0);
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          await pending?.catch(() => undefined);
          await close(holder);
          await close(waiter);
        }
        assert.equal((await jobRow(jobId)).failure, null);
        assert.equal((await batchRow(jobId, 0)).status, 'running');
      },
    );

    await check(
      'a stop records the job failure and ends every open batch of the job',
      async () => {
        const authority = await makeConfirmer('annotated-location');
        const jobId = await makeJob({
          kind: 'device-update',
          batches: 3,
          itemCount: 2,
          batchSize: 2,
          confirmer: authority,
        });
        const reserved = (await reserve(4)).filter(
          (entry) => entry.jobId === jobId,
        );
        assert.equal(reserved.length, 3);
        const byBatch = new Map(reserved.map((entry) => [entry.batch, entry]));
        // Batch 1 is a live runner with a result version.
        assert.equal(
          (await claim(jobId, 1, byBatch.get(1).attemptId)).outcome,
          'claimed',
        );
        assert.equal(
          (
            await publish(
              jobId,
              1,
              byBatch.get(1).attemptId,
              1,
              counts({ succeeded: 1 }),
              false,
            )
          ).outcome,
          'published',
        );
        const liveBefore = await batchRow(jobId, 1);
        // Batch 2 is a versioned batch that returned to pending (section 6.4).
        assert.equal(
          (await claim(jobId, 2, byBatch.get(2).attemptId)).outcome,
          'claimed',
        );
        assert.equal(
          (
            await publish(
              jobId,
              2,
              byBatch.get(2).attemptId,
              1,
              counts({ succeeded: 1 }),
              false,
            )
          ).outcome,
          'published',
        );
        await admin(
          `UPDATE cc.job_batches SET status='pending',attempt_id=NULL,lease_expires_at=NULL,
            claimed_at=NULL WHERE job_id=$1 AND batch=2`,
          [jobId],
        );
        // Batch 0 discovers that the confirmer lost its write grant.
        assert.equal(
          (await claim(jobId, 0, byBatch.get(0).attemptId)).outcome,
          'claimed',
        );
        await admin(
          "DELETE FROM cc.application_grants WHERE principal_id=$1 AND action='devices:write'",
          [authority.id],
        );
        const stopped = await claim(jobId, 0, byBatch.get(0).attemptId);
        assert.deepEqual(stopped, {
          outcome: 'stopped',
          cancelRequested: false,
          closeReason: 'permission-changed',
        });
        const ended = await batchRow(jobId, 0);
        assert.equal(ended.status, 'skipped');
        assert.equal(ended.skipped, 2);
        assert.equal(ended.close_reason, 'permission-changed');
        assert.equal(ended.attempt_id, null);
        assert.notEqual(ended.settled_at, null);
        // The live runner of batch 1 finalizes itself, so the stop leaves it untouched.
        assert.deepEqual(await batchRow(jobId, 1), liveBefore);
        // The versioned pending batch keeps its file for the closing write.
        const closing = await batchRow(jobId, 2);
        assert.equal(closing.status, 'pending');
        assert.equal(closing.result_version, 1);
        assert.equal(closing.close_reason, 'permission-changed');
        assert.equal(closing.attempt_id, null);
        const job = await jobRow(jobId);
        assert.equal(job.failure, 'permission-changed');
        assert.equal(job.status, 'running');
        assert.equal(job.finished_at, null);
        // A closing batch is never reserved again.
        const dispatches = (await reserve(4)).filter(
          (entry) => entry.jobId === jobId,
        );
        assert.equal(dispatches.length, 0);
        const stillClosing = await batchRow(jobId, 2);
        assert.equal(stillClosing.status, 'pending');
        assert.equal(stillClosing.attempt_count, 1);
        assert.notEqual((await jobRow(jobId)).last_dispatched_at, null);
        // Once the live runner loses its lease, the stop fences it for the closing write.
        await admin(
          `UPDATE cc.job_batches SET lease_expires_at=clock_timestamp()-interval '1 second'
            WHERE job_id=$1 AND batch=1`,
          [jobId],
        );
        const fenced = await claim(jobId, 1, byBatch.get(1).attemptId);
        assert.equal(fenced.outcome, 'stopped');
        const dead = await batchRow(jobId, 1);
        assert.equal(dead.status, 'running');
        assert.equal(dead.result_version, 1);
        assert.equal(dead.close_reason, 'permission-changed');
        assert.equal(dead.attempt_id, null);
        const after = await jobRow(jobId);
        assert.equal(after.status, 'running');
        assert.equal(after.finished_at, null);
        // A pre-recorded job failure ends an untouched pending sibling too.
        const failedJob = await makeJob({
          kind: 'inventory-refresh',
          batches: 2,
          itemCount: 2,
          failure: 'quota',
        });
        const firstPass = (await reserve(2)).find(
          (entry) => entry.jobId === failedJob,
        );
        assert.ok(firstPass);
        assert.equal(firstPass.batch, 0);
        assert.deepEqual(await claim(failedJob, 0, firstPass.attemptId), {
          outcome: 'stopped',
          cancelRequested: false,
          closeReason: 'quota',
        });
        const sibling = await batchRow(failedJob, 1);
        assert.equal(sibling.status, 'skipped');
        assert.equal(sibling.skipped, 2);
        assert.equal(sibling.close_reason, 'quota');
        assert.equal(sibling.attempt_id, null);
        const failedRow = await jobRow(failedJob);
        assert.equal(failedRow.status, 'failed');
        assert.equal(failedRow.failure, 'quota');
        assert.notEqual(failedRow.finished_at, null);
      },
    );

    await check(
      'a pass counts only the jobs of its own check, never a pipeline job an earlier module left',
      async () => {
        // The suite keeps one connection row, so a leftover of an earlier module stays visible to
        // the reservation. This is the shape that failed before the module cleared the shared
        // state: one running job with one pending batch and no active batch.
        const leftover = await makeJob({ batches: 1, itemCount: 1 });
        assert.equal((await jobRow(leftover)).status, 'running');
        await clearPipeline();
        const closed = await jobRow(leftover);
        assert.equal(closed.status, 'failed');
        assert.equal(closed.failure, 'interrupted');
        const closedBatch = await batchRow(leftover, 0);
        assert.equal(closedBatch.status, 'skipped');
        assert.equal(closedBatch.close_reason, 'interrupted');
        // The pass after the clear shares its slots between this check's two jobs alone.
        const first = await makeJob({ batches: 4 });
        const second = await makeJob({ batches: 4 });
        const reserved = await reserve(4);
        assert.equal(reserved.length, 4);
        assert.equal(
          reserved.some((entry) => entry.jobId === leftover),
          false,
        );
        assert.equal(
          reserved.filter((entry) => entry.jobId === first).length,
          2,
        );
        assert.equal(
          reserved.filter((entry) => entry.jobId === second).length,
          2,
        );
      },
    );

    await check(
      'the lease renewal answers the cancel request and the stop state, and fences a lost attempt',
      async () => {
        const { jobId, batch, attempt } = await started({
          kind: 'device-update',
          batches: 1,
          itemCount: 2,
        });
        const renewed = await renew(jobId, batch, attempt);
        assert.equal(renewed.outcome, 'renewed');
        assert.equal(renewed.cancelRequested, false);
        await admin(
          'UPDATE cc.jobs SET cancel_requested_at=clock_timestamp(),cancel_requested_by=$2 WHERE job_id=$1',
          [jobId, actor],
        );
        const cancelled = await renew(jobId, batch, attempt);
        assert.equal(cancelled.outcome, 'renewed');
        assert.equal(cancelled.cancelRequested, true);
        await admin(
          "UPDATE cc.job_batches SET stop_reason='quota' WHERE job_id=$1 AND batch=$2",
          [jobId, batch],
        );
        assert.equal((await renew(jobId, batch, attempt)).stopReason, 'quota');
        await admin(
          "UPDATE cc.job_batches SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE job_id=$1 AND batch=$2",
          [jobId, batch],
        );
        assert.equal((await renew(jobId, batch, attempt)).outcome, 'fenced');
        assert.equal(
          (await renew(jobId, batch, randomUUID())).outcome,
          'fenced',
        );
      },
    );

    await check(
      'a publish rejects a wrong attempt, an expired lease, and a wrong version, and changes nothing',
      async () => {
        const { jobId, batch, attempt } = await started({
          kind: 'device-update',
          batches: 1,
          itemCount: 4,
        });
        const before = await batchRow(jobId, batch);
        let reference = before;
        const revision = (await jobRow(jobId)).revision;
        const publications = await publicationCount(jobId);
        const unchanged = async () => {
          const after = await batchRow(jobId, batch);
          assert.deepEqual(after, reference);
          assert.equal((await jobRow(jobId)).revision, revision);
          assert.equal(await publicationCount(jobId), publications);
        };
        const wrongAttempt = await publish(
          jobId,
          batch,
          randomUUID(),
          1,
          counts({ succeeded: 1 }),
          false,
        );
        assert.deepEqual(wrongAttempt, {
          outcome: 'rejected',
          reason: 'superseded',
        });
        await unchanged();
        await admin(
          "UPDATE cc.job_batches SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE job_id=$1 AND batch=$2",
          [jobId, batch],
        );
        const expired = await publish(
          jobId,
          batch,
          attempt,
          1,
          counts({ succeeded: 1 }),
          false,
        );
        assert.deepEqual(expired, {
          outcome: 'rejected',
          reason: 'lease-expired',
        });
        await admin(
          "UPDATE cc.job_batches SET lease_expires_at=clock_timestamp()+interval '180 seconds' WHERE job_id=$1 AND batch=$2",
          [jobId, batch],
        );
        reference = await batchRow(jobId, batch);
        const wrongVersion = await publish(
          jobId,
          batch,
          attempt,
          2,
          counts({ succeeded: 1 }),
          false,
        );
        assert.deepEqual(wrongVersion, {
          outcome: 'rejected',
          reason: 'version-conflict',
        });
        await unchanged();
        const first = await publish(
          jobId,
          batch,
          attempt,
          1,
          counts({ succeeded: 1 }),
          false,
        );
        assert.equal(first.outcome, 'published');
        assert.equal(first.batchStatus, 'running');
        assert.equal((await batchRow(jobId, batch)).result_version, 1);
        assert.equal((await jobRow(jobId)).succeeded, 1);
        const second = await publish(
          jobId,
          batch,
          attempt,
          2,
          counts({ succeeded: 2 }),
          true,
        );
        assert.equal(second.outcome, 'published');
        assert.equal(second.batchStatus, 'settled');
        assert.equal((await jobRow(jobId)).succeeded, 2);
        // A version whose counters exceed the batch, or whose object misses a key, rejects with 22023.
        const extra = await started({
          kind: 'device-update',
          batches: 1,
          itemCount: 2,
        });
        await assert.rejects(
          publish(
            extra.jobId,
            extra.batch,
            extra.attempt,
            1,
            counts({ succeeded: 3 }),
            false,
          ),
          (error) => error.code === '22023',
        );
        await assert.rejects(
          publish(
            extra.jobId,
            extra.batch,
            extra.attempt,
            1,
            { succeeded: 1 },
            false,
          ),
          (error) => error.code === '22023',
        );
        // A running batch of a cancelled job publishes its final version (section 6.3).
        await admin(
          'UPDATE cc.jobs SET cancel_requested_at=clock_timestamp(),cancel_requested_by=$2 WHERE job_id=$1',
          [extra.jobId, actor],
        );
        const cancelled = await publish(
          extra.jobId,
          extra.batch,
          extra.attempt,
          1,
          counts({ succeeded: 2 }),
          true,
        );
        assert.equal(cancelled.outcome, 'published');
        assert.equal(cancelled.cancelRequested, true);
        assert.equal(cancelled.batchStatus, 'settled');
      },
    );

    await check(
      'a publish rechecks the live lease after the artifact and connection waits',
      async () => {
        const snapshot = async (jobId, batch) => ({
          batch: await batchRow(jobId, batch),
          job: await jobRow(jobId),
          publications: await publicationCount(jobId),
          audits: (
            await adminRow(
              'SELECT count(*)::integer AS n FROM cc.job_audit_files WHERE job_id=$1',
              [jobId],
            )
          ).n,
        });
        // Case 1 holds the result artifact row. Case 2 holds the connection row.
        for (const held of ['artifact', 'connection']) {
          const { jobId, batch, attempt } = await started({
            kind: 'inventory-refresh',
            batches: 1,
            itemCount: 2,
          });
          await admin(
            `UPDATE cc.job_batches SET lease_expires_at=clock_timestamp()+interval '2 seconds'
              WHERE job_id=$1 AND batch=$2`,
            [jobId, batch],
          );
          const resultArtifact = await makeArtifact();
          const before = await snapshot(jobId, batch);
          const holder = await connect('postgres', 'cc-app');
          const waiter = await connect('cc-app', 'cc-app');
          let pending;
          try {
            await holder.query('BEGIN');
            if (held === 'artifact')
              await holder.query(
                'SELECT 1 FROM cc.artifacts WHERE id=$1 FOR UPDATE',
                [resultArtifact],
              );
            else
              await holder.query(
                'SELECT 1 FROM cc.google_connection WHERE customer_id=$1 FOR UPDATE',
                [customer],
              );
            const holderPid = await backendPid(holder);
            const waiterPid = await backendPid(waiter);
            pending = publishOn(
              waiter,
              jobId,
              batch,
              attempt,
              1,
              counts({ succeeded: 2 }),
              false,
              null,
              resultArtifact,
            );
            await waitBlocked(waiterPid, holderPid, `the ${held} wait`);
            await holder.query('SELECT pg_sleep(2.5)');
            const expired = await adminRow(
              `SELECT (lease_expires_at<=clock_timestamp()) AS expired
                FROM cc.job_batches WHERE job_id=$1 AND batch=$2`,
              [jobId, batch],
            );
            assert.equal(expired.expired, true, `${held}: the lease expired.`);
            await holder.query('COMMIT');
            assert.deepEqual(
              await pending,
              { outcome: 'rejected', reason: 'lease-expired' },
              `${held}: the publish rejects.`,
            );
          } finally {
            await holder.query('ROLLBACK').catch(() => undefined);
            await pending?.catch(() => undefined);
            await close(holder);
            await close(waiter);
          }
          assert.deepEqual(await snapshot(jobId, batch), before);
        }
        // Case 3 is the poll path with its poll lease and the artifact wait.
        const jobId = await makeJob({
          kind: 'device-command',
          batches: 1,
          itemCount: 2,
          batchSize: 2,
        });
        const reserved = (await reserve(4)).find(
          (entry) => entry.jobId === jobId,
        );
        assert.ok(reserved);
        assert.equal(
          (await claim(jobId, 0, reserved.attemptId)).outcome,
          'claimed',
        );
        assert.equal(
          (
            await publish(
              jobId,
              0,
              reserved.attemptId,
              1,
              counts({ issued: 2 }),
              true,
              new Date(Date.now() + 15_000).toISOString(),
            )
          ).outcome,
          'published',
        );
        const pollAttempt = randomUUID();
        await admin(
          `UPDATE cc.job_batches SET poll_attempt=$3,
            poll_lease_expires_at=clock_timestamp()+interval '2 seconds'
            WHERE job_id=$1 AND batch=$2`,
          [jobId, 0, pollAttempt],
        );
        const resultArtifact = await makeArtifact();
        const before = await snapshot(jobId, 0);
        const holder = await connect('postgres', 'cc-app');
        const waiter = await connect('cc-app', 'cc-app');
        let pending;
        try {
          await holder.query('BEGIN');
          await holder.query(
            'SELECT 1 FROM cc.artifacts WHERE id=$1 FOR UPDATE',
            [resultArtifact],
          );
          const holderPid = await backendPid(holder);
          const waiterPid = await backendPid(waiter);
          pending = publishOn(
            waiter,
            jobId,
            0,
            pollAttempt,
            2,
            counts({ issued: 2 }),
            false,
            new Date(Date.now() + 30_000).toISOString(),
            resultArtifact,
          );
          await waitBlocked(waiterPid, holderPid, 'the poll artifact wait');
          await holder.query('SELECT pg_sleep(2.5)');
          const expired = await adminRow(
            `SELECT (poll_lease_expires_at<=clock_timestamp()) AS expired
              FROM cc.job_batches WHERE job_id=$1 AND batch=0`,
            [jobId],
          );
          assert.equal(expired.expired, true);
          await holder.query('COMMIT');
          assert.deepEqual(await pending, {
            outcome: 'rejected',
            reason: 'lease-expired',
          });
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          await pending?.catch(() => undefined);
          await close(holder);
          await close(waiter);
        }
        assert.deepEqual(await snapshot(jobId, 0), before);
      },
    );

    await check(
      'the EntityCache extension point of section 9 is called by every publish',
      async () => {
        // B5 replaces the body. The check proves the publish names and calls it.
        const definition = await adminRow(
          `SELECT pg_get_functiondef(p.oid) AS body FROM pg_proc p
            JOIN pg_namespace n ON n.oid=p.pronamespace
            WHERE n.nspname='cc' AND p.proname='apply_job_batch_version'`,
        );
        assert.ok(definition.body.includes('p_customer'));
        const publishBody = await adminRow(
          `SELECT pg_get_functiondef(p.oid) AS body FROM pg_proc p
            JOIN pg_namespace n ON n.oid=p.pronamespace
            WHERE n.nspname='cc' AND p.proname='publish_job_batch_version'`,
        );
        assert.ok(publishBody.body.includes('cc.apply_job_batch_version('));
        const { jobId, batch, attempt } = await started({
          kind: 'device-update',
          batches: 1,
          itemCount: 1,
        });
        const published = await publish(
          jobId,
          batch,
          attempt,
          1,
          counts({ succeeded: 1 }),
          true,
        );
        assert.equal(published.outcome, 'published');
      },
    );

    await check(
      'a final publish with an issued item leaves the batch awaiting its polls, and the job too',
      async () => {
        const jobId = await makeJob({
          kind: 'device-command',
          batches: 2,
          itemCount: 2,
          batchSize: 2,
        });
        const reserved = await reserve(4);
        const first = reserved.find(
          (entry) => entry.jobId === jobId && entry.batch === 0,
        );
        const second = reserved.find(
          (entry) => entry.jobId === jobId && entry.batch === 1,
        );
        assert.ok(first && second);
        assert.equal(
          (await claim(jobId, 0, first.attemptId)).outcome,
          'claimed',
        );
        assert.equal(
          (await claim(jobId, 1, second.attemptId)).outcome,
          'claimed',
        );
        const pollAt = new Date(Date.now() + 15_000).toISOString();
        const issued = await publish(
          jobId,
          0,
          first.attemptId,
          1,
          counts({ issued: 2 }),
          true,
          pollAt,
        );
        assert.equal(issued.outcome, 'published');
        assert.equal(issued.batchStatus, 'awaiting-devices');
        assert.equal((await jobRow(jobId)).status, 'running');
        const settled = await publish(
          jobId,
          1,
          second.attemptId,
          1,
          counts({ succeeded: 2 }),
          true,
        );
        assert.equal(settled.outcome, 'published');
        assert.equal(settled.batchStatus, 'settled');
        const job = await jobRow(jobId);
        assert.equal(job.status, 'awaiting-devices');
        assert.equal(job.finished_at, null);
        const waiting = await batchRow(jobId, 0);
        assert.equal(waiting.status, 'awaiting-devices');
        assert.equal(
          waiting.next_poll_at.toISOString(),
          new Date(pollAt).toISOString(),
        );
        // The poll publish checks the poll attempt and its lease (section 6.6 step 6).
        await admin(
          "UPDATE cc.job_batches SET poll_attempt=$3,poll_lease_expires_at=clock_timestamp()+interval '10 minutes' WHERE job_id=$1 AND batch=$2",
          [jobId, 0, randomUUID()],
        );
        const pollAttempt = (await batchRow(jobId, 0)).poll_attempt;
        const wrongPoll = await publish(
          jobId,
          0,
          randomUUID(),
          2,
          counts({ issued: 1 }),
          false,
          new Date(Date.now() + 15_000).toISOString(),
        );
        assert.deepEqual(wrongPoll, {
          outcome: 'rejected',
          reason: 'superseded',
        });
        const nextPoll = new Date(Date.now() + 30_000).toISOString();
        const polled = await publish(
          jobId,
          0,
          pollAttempt,
          2,
          counts({ issued: 1 }),
          false,
          nextPoll,
        );
        assert.equal(polled.outcome, 'published');
        assert.equal(polled.batchStatus, 'awaiting-devices');
        const pending = await batchRow(jobId, 0);
        assert.equal(pending.poll_attempt, null);
        assert.equal(pending.poll_lease_expires_at, null);
        assert.equal(
          pending.next_poll_at.toISOString(),
          new Date(nextPoll).toISOString(),
        );
        // The final poll settles the batch when no issued item remains (section 6.6 step 7).
        await admin(
          "UPDATE cc.job_batches SET poll_attempt=$3,poll_lease_expires_at=clock_timestamp()+interval '10 minutes' WHERE job_id=$1 AND batch=$2",
          [jobId, 0, randomUUID()],
        );
        const finalAttempt = (await batchRow(jobId, 0)).poll_attempt;
        const finalPoll = await publish(
          jobId,
          0,
          finalAttempt,
          3,
          counts({ succeeded: 2 }),
          true,
        );
        assert.equal(finalPoll.outcome, 'published');
        assert.equal(finalPoll.batchStatus, 'settled');
        const ended = await jobRow(jobId);
        assert.equal(ended.status, 'completed');
        assert.notEqual(ended.finished_at, null);
      },
    );

    await check(
      'the fan-in derives completed, completed-with-errors, failed, needs-review, and cancelled',
      async () => {
        const cases = [
          ['completed', [{ succeeded: 2 }, { succeeded: 2 }]],
          [
            'completed-with-errors',
            [{ succeeded: 2 }, { failed: 1, skipped: 1 }],
          ],
          ['failed', [{ failed: 2 }, { failed: 2 }]],
          ['needs-review', [{ succeeded: 2 }, { unknown: 2 }]],
          ['completed-with-errors', [{ succeeded: 2 }, { expired: 2 }]],
          ['failed', [{ expired: 4 }]],
          ['cancelled', [{ cancelled: 2 }, { unknown: 2 }]],
        ];
        for (const [expected, values] of cases) {
          const hasCancelled = values.some(
            (value) => (value.cancelled ?? 0) > 0,
          );
          const jobId = await makeJob({
            kind: 'device-update',
            status: 'running',
            batches: 0,
            targetCount: 1,
            cancel: hasCancelled,
          });
          let firstItem = 1;
          for (const [index, value] of values.entries()) {
            await settledBatch(jobId, index, firstItem, value);
            firstItem += Object.values(value).reduce(
              (sum, count) => sum + count,
              0,
            );
          }
          await admin('UPDATE cc.jobs SET target_count=$2 WHERE job_id=$1', [
            jobId,
            firstItem - 1,
          ]);
          const answer = await fanIn(jobId);
          assert.equal(
            answer.status,
            expected,
            `${JSON.stringify(values)} gives ${expected}.`,
          );
          const job = await jobRow(jobId);
          assert.equal(job.status, expected);
          assert.notEqual(job.finished_at, null);
          const sums = values.reduce(
            (total, value) => ({
              succeeded: total.succeeded + (value.succeeded ?? 0),
              failed: total.failed + (value.failed ?? 0),
              unknown: total.unknown + (value.unknown ?? 0),
              skipped: total.skipped + (value.skipped ?? 0),
              cancelled: total.cancelled + (value.cancelled ?? 0),
              expired: total.expired + (value.expired ?? 0),
            }),
            {
              succeeded: 0,
              failed: 0,
              unknown: 0,
              skipped: 0,
              cancelled: 0,
              expired: 0,
            },
          );
          for (const key of Object.keys(sums))
            assert.equal(
              job[key],
              sums[key],
              `The job ${key} is the sum of its batches.`,
            );
        }
      },
    );

    await check(
      'the application role can read and insert an audit row, and cannot update or delete it',
      async () => {
        const jobId = await makeJob({ batches: 1, itemCount: 1 });
        const artifactId = await makeArtifact();
        await admin(
          `INSERT INTO cc.job_audit_files(job_id,role,artifact_id)
            VALUES($1,'manifest',$2)`,
          [jobId, artifactId],
        );
        const client = await connect('cc-app', 'cc-app');
        try {
          const seen = await client.query(
            'SELECT count(*)::integer AS n FROM cc.job_audit_files WHERE job_id=$1',
            [jobId],
          );
          assert.equal(seen.rows[0].n, 1);
          await client.query(
            `INSERT INTO cc.job_audit_files(job_id,role,batch,result_version,artifact_id)
              VALUES($1,'batch-input',0,NULL,$2)`,
            [jobId, await makeArtifact()],
          );
          await assert.rejects(
            client.query(
              "UPDATE cc.job_audit_files SET role='batch-result' WHERE job_id=$1",
              [jobId],
            ),
            (error) => error.code === '42501',
          );
          await assert.rejects(
            client.query('DELETE FROM cc.job_audit_files WHERE job_id=$1', [
              jobId,
            ]),
            (error) => error.code === '42501',
          );
        } finally {
          await close(client);
        }
      },
    );

    await check(
      'a schema user without a function grant cannot call the privileged batch functions',
      async () => {
        const name = `cc-schema-${randomUUID().slice(0, 8)}`;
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
          await assert.rejects(
            outsider.query('SELECT cc.reserve_job_batches($1,$2)', [
              customer,
              4,
            ]),
            (error) => error.code === '42501',
            'The reservation call needs EXECUTE.',
          );
          await assert.rejects(
            outsider.query('SELECT cc.claim_job_batch($1,$2,$3,$4,$5)', [
              customer,
              randomUUID(),
              0,
              randomUUID(),
              'execution-probe',
            ]),
            (error) => error.code === '42501',
            'The claim would return the batch input.',
          );
          await assert.rejects(
            outsider.query('SELECT cc.renew_job_batch_lease($1,$2,$3,$4)', [
              customer,
              randomUUID(),
              0,
              randomUUID(),
            ]),
            (error) => error.code === '42501',
            'The renewal call needs EXECUTE.',
          );
          await assert.rejects(
            outsider.query(
              'SELECT cc.publish_job_batch_version($1,$2,$3,$4,$5,$6,$7,$8,$9)',
              [
                customer,
                randomUUID(),
                0,
                randomUUID(),
                1,
                'artifact-probe',
                {},
                true,
                null,
              ],
            ),
            (error) => error.code === '42501',
            'The publish call needs EXECUTE.',
          );
          for (const signature of [
            'job_settings(text,integer)',
            'reserve_job_batches(text,integer)',
            'renew_job_batch_lease(text,uuid,integer,uuid)',
            'fan_in_job_batches(uuid)',
            'refresh_job_batch_counters(uuid)',
            'apply_job_batch_version(text,uuid,integer,uuid,integer,text,boolean)',
          ]) {
            const answer = await adminSession.query(
              `SELECT has_function_privilege($1,'cc.${signature}','EXECUTE') AS granted`,
              [name],
            );
            assert.equal(
              answer.rows[0].granted,
              false,
              `${signature} must stay private.`,
            );
          }
        } finally {
          if (outsider !== undefined) await close(outsider);
          await adminSession
            .query(`DROP ROLE IF EXISTS "${name}"`)
            .catch(() => undefined);
          await close(adminSession);
        }
      },
    );
  } finally {
    for (const jobId of jobs)
      await migrator
        .query('DELETE FROM cc.jobs WHERE job_id=$1', [jobId])
        .catch(() => undefined);
    for (const id of previews)
      await migrator
        .query('DELETE FROM cc.device_update_previews WHERE preview_id=$1', [
          id,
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
    for (const id of settings)
      await migrator
        .query('DELETE FROM cc.job_settings_revisions WHERE request_id=$1', [
          id,
        ])
        .catch(() => undefined);
    for (const id of artifacts)
      await migrator
        .query('DELETE FROM cc.artifacts WHERE id=$1', [id])
        .catch(() => undefined);
    if (actor !== undefined)
      await migrator
        .query('DELETE FROM cc.application_principals WHERE id=$1', [actor])
        .catch(() => undefined);
    await migrator.query('UPDATE cc.google_connection SET active=$1', [
      wasActive,
    ]);
  }
  if (failures.length > 0)
    throw new Error(`Job batch checks failed: ${failures.join(' | ')}`);
  return results;
}
