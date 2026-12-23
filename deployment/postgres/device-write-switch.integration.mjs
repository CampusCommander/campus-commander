import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { clearJobs } from './job-cleanup.mjs';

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
      await clearJobs(migrator, 'job_id=$1', [jobId]).catch(() => undefined);
    for (const id of principals.splice(marks.principals)) {
      await migrator
        .query(
          'DELETE FROM cc.application_access_changes WHERE actor_id=$1 OR principal_id=$1',
          [id],
        )
        .catch(() => undefined);
      await migrator
        .query('DELETE FROM cc.application_grants WHERE principal_id=$1', [id])
        .catch(() => undefined);
      // Audit card 3: security events stay, and so does a principal they name (eng-lead ruling
      // P4).
      await migrator
        .query(
          `DELETE FROM cc.application_principals p
            WHERE p.id=$1 AND NOT EXISTS (
              SELECT 1 FROM cc.security_events e
                WHERE e.actor_id=p.id OR e.target_id=p.id)`,
          [id],
        )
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
  const platformGrant = (action) => [action, { kind: 'platform' }];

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
        const actor = await makePrincipal({
          grants: [platformGrant('jobs:read')],
        });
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
      'the receipt counts the target count of a device job',
      async () => {
        const actor = await makePrincipal({
          grants: [platformGrant('jobs:read')],
        });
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
