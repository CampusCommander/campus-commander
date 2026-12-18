import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// The retained device write checks of card B9a: the write slot covers only the user kinds, and a
// running device job takes no write slot. The old planner confirmation halves of card B9a are gone
// with the batch pipeline; the preview confirmation covers the confirmation checks. Every check
// runs against the integration PostgreSQL instance through the runtime role. No check calls Google.
export async function qualifyDeviceWriteSwitch({ runtime, migrator }) {
  const connection = (
    await migrator.query(
      'SELECT customer_id,generation,active FROM cc.google_connection',
    )
  ).rows[0];
  const customer = connection.customer_id;
  const generation = connection.generation;
  const wasActive = connection.active;
  if (wasActive !== true)
    await migrator.query('UPDATE cc.google_connection SET active=true');
  const results = [];
  const failures = [];
  const jobs = [];
  const userPreviews = [];
  const principals = [];
  const admin = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows);
  const adminRow = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows[0]);
  const result = (text, values = []) =>
    runtime.query(text, values).then((answer) => answer.rows[0].result);
  const check = async (name, body) => {
    const marks = {
      jobs: jobs.length,
      userPreviews: userPreviews.length,
      principals: principals.length,
    };
    try {
      await body();
      results.push(`${name}: pass`);
    } catch (error) {
      failures.push(name);
      results.push(`${name}: FAIL ${error.message}`);
    }
    for (const jobId of jobs.splice(marks.jobs))
      await migrator
        .query('DELETE FROM cc.jobs WHERE job_id=$1', [jobId])
        .catch(() => undefined);
    for (const previewId of userPreviews.splice(marks.userPreviews))
      await migrator
        .query('DELETE FROM cc.user_attribute_previews WHERE preview_id=$1', [
          previewId,
        ])
        .catch(() => undefined);
    for (const id of principals.splice(marks.principals)) {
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
    process.stderr.write(`check ${results.at(-1)}\n`);
  };

  const prefix = {
    'device-update': ['UPD', 'cc.job_number_upd'],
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
  const makePrincipal = async ({ grants = [] } = {}) => {
    const id = randomUUID();
    await admin(
      `INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled)
        VALUES($1,'device-write-switch',$2,$2,true)`,
      [id, `${randomUUID()}@example.org`],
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

  /** One job header. */
  const makeJobHeader = async ({
    kind = 'device-update',
    status = 'running',
    scopeKind = 'devices',
    targetCount = 1,
    requestedBy,
    batchCount = null,
    batchSize = null,
  }) => {
    const jobId = randomUUID();
    const displayId = await nextDisplay(kind);
    await admin(
      `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,requested_by,
        generation,target_count,correlation_id,batch_size,batch_count)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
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
      ],
    );
    jobs.push(jobId);
    return { jobId, displayId };
  };
  /** One user-attribute-update job with its edit-list preview and detail row. */
  const makeUserJob = async ({
    status = 'accepted',
    requestedBy = null,
  } = {}) => {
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
      `SELECT status,target_count,batch_count,batch_size FROM cc.jobs WHERE job_id=$1`,
      [jobId],
    );
  const receipt = (jobId) =>
    adminRow('SELECT cc.device_update_receipt($1) AS result', [jobId]).then(
      (row) => row.result,
    );
  const count = async (text, values = []) => (await adminRow(text, values)).n;

  try {
    await check(
      'the write slot covers the user kinds only, so two running device jobs run together',
      async () => {
        const actor = await makePrincipal({ grants: [district('jobs:read')] });
        const first = await makeJobHeader({
          requestedBy: actor.id,
          batchCount: 2,
        });
        const second = await makeJobHeader({
          requestedBy: actor.id,
          batchCount: 2,
        });
        const running = await count(
          `SELECT count(*)::integer AS n FROM cc.jobs
            WHERE customer_id=$1 AND kind='device-update' AND status='running'`,
          [customer],
        );
        assert.ok(running >= 2, 'two device jobs hold running at once');
        assert.equal((await jobRow(first.jobId)).status, 'running');
        assert.equal((await jobRow(second.jobId)).status, 'running');
        const index = await adminRow(
          `SELECT indexdef FROM pg_indexes WHERE schemaname='cc' AND
            indexname='jobs_one_running'`,
        );
        assert.match(index.indexdef, /user-schema-change/);
        assert.match(index.indexdef, /user-attribute-update/);
        assert.doesNotMatch(index.indexdef, /batch_count|device-/);
      },
    );

    await check(
      'a running device job leaves a queued user job free to take admission',
      async () => {
        const actor = await makePrincipal({ grants: [district('jobs:read')] });
        const job = await makeJobHeader({
          requestedBy: actor.id,
          batchCount: 2,
        });
        const admittedJob = await makeUserJob({
          status: 'accepted',
          requestedBy: actor.id,
        });
        await admin(
          `UPDATE cc.jobs SET target_count=1,created_at=clock_timestamp()-interval '100 years'
            WHERE job_id=$1`,
          [admittedJob.jobId],
        );
        const admitted = await result(
          'SELECT cc.admit_device_update_job($1) AS result',
          [customer],
        );
        assert.equal(admitted?.jobId, admittedJob.jobId);
        assert.equal((await jobRow(admittedJob.jobId)).status, 'running');
        // The device job took no admission state and holds no write slot.
        assert.equal((await jobRow(job.jobId)).status, 'running');
      },
    );

    await check(
      'the receipt counts the target count of a device job',
      async () => {
        const actor = await makePrincipal({ grants: [district('jobs:read')] });
        const job = await makeJobHeader({
          requestedBy: actor.id,
          targetCount: 7,
          batchCount: 2,
        });
        const answer = await receipt(job.jobId);
        assert.equal(answer.status, 'accepted');
        assert.equal(answer.deviceCount, 7);
        assert.equal(answer.updateCount, 7);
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
