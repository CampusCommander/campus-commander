import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  jobDetailSchema,
  jobOperationSchema,
} from '@campus/application-contracts';
import { clearJobs } from './job-cleanup.mjs';

// The route switch over the production controller and a real PostgreSQL. Each check inserts its
// own typeless job and calls the production `JobsController`. A typeless job holds no execution
// reads, so every read answers through `Jobs`; its cancel answers `job-not-found`. No check
// calls Google.

const workspace = resolve(import.meta.dirname, '../..');
const load = (path) => import(pathToFileURL(resolve(workspace, path)).href);

export async function qualifyJobRouteSwitch({ runtime, migrator }) {
  const connection = (
    await migrator.query(
      'SELECT customer_id,generation,active FROM cc.google_connection',
    )
  ).rows[0];
  const customer = connection.customer_id;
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
  const count = async (text, values = []) =>
    Number((await adminRow(text, values)).count);
  const check = async (name, body) => {
    try {
      await body();
      results.push(`${name}: pass`);
    } catch (error) {
      failures.push(name);
      const detail =
        error.getResponse?.() ?? error.cause?.message ?? error.message;
      results.push(
        `${name}: FAIL ${typeof detail === 'string' ? detail : JSON.stringify(detail)}${error.cause?.message ? ` (${error.cause.message})` : ''}`,
      );
    }
    process.stderr.write(`check ${results.at(-1)}\n`);
  };

  const [
    { Jobs },
    { JobDetailReads },
    { JobRouteSwitch },
    { JobsController },
    { JobsService },
  ] = await Promise.all([
    load('api/src/app/jobs/jobs.ts'),
    load('api/src/app/jobs/job-detail-reads.ts'),
    load('api/src/app/jobs/job-route-switch.ts'),
    load('api/src/app/jobs/jobs.controller.ts'),
    load('api/src/app/jobs/jobs.service.ts'),
  ]);
  const database = { connection: runtime };
  const jobsApi = new Jobs(database);
  const reads = new JobDetailReads({ database });
  const routeSwitch = new JobRouteSwitch({ jobs: jobsApi, reads });
  const jobsService = new JobsService(database);
  const controller = new JobsController(
    jobsService,
    {
      authorize: async () => undefined,
      authorizeCoverage: async () => 'district',
    },
    routeSwitch,
  );

  const principal = async (grants = []) => {
    const id = randomUUID();
    principals.push(id);
    await admin(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled) VALUES($1,$2,$3,$3,true)',
      [id, 'job-route-switch', `${randomUUID()}@example.org`],
    );
    for (const [action, scope] of grants)
      await admin(
        'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
        [id, action, JSON.stringify(scope)],
      );
    return id;
  };
  const reader = await principal([
    ['jobs:read', { kind: 'district', customerId: customer }],
  ]);
  const session = {
    identity: {
      id: reader,
      displayName: 'Ada Lovelace',
      permissions: ['identity:read'],
      permissionVersion: 1,
      grants: [
        {
          action: 'jobs:read',
          scope: { kind: 'district', customerId: customer },
        },
      ],
      assetCoverage: [{ action: 'jobs:read', coverage: 'district' }],
      scopeRevision: 1,
      preferences: {},
    },
    csrfToken: 'a'.repeat(64),
    expiresAt: '2026-12-02T12:00:00.000Z',
  };
  const request = { session, correlationId: randomUUID() };

  const clean = async () => {
    for (const jobId of jobs.splice(0).reverse())
      await clearJobs(admin, 'job_id=$1', [jobId]).catch(() => undefined);
  };

  /** One typeless job. `batchCount` sets the old pipeline marker column. */
  const makeJob = async ({
    kind = 'inventory-refresh',
    displayPrefix = 'REF',
    sequence = 'cc.job_number_ref',
    batchCount = 2,
    status = 'running',
  } = {}) => {
    const jobId = randomUUID();
    jobs.push(jobId);
    const scopeKind = 'devices';
    const display = (
      await adminRow(`SELECT cc.job_display_id($1,nextval($2)) AS display_id`, [
        displayPrefix,
        sequence,
      ])
    ).display_id;
    await admin(
      `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,requested_by,
        generation,target_count,correlation_id,batch_size,batch_count,changed_at,started_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,2,$9,250,$10,clock_timestamp(),
          CASE WHEN $6='running' THEN clock_timestamp() END)`,
      [
        jobId,
        display,
        customer,
        kind,
        scopeKind,
        status,
        reader,
        connection.generation,
        randomUUID(),
        batchCount,
      ],
    );
    return { jobId, display };
  };
  const loads = (jobId) =>
    count(
      'SELECT count(*)::int AS count FROM cc.job_detail_loads WHERE job_id=$1',
      [jobId],
    );

  try {
    await check(
      'the detail route of a typeless job with an old batch count reads through Jobs',
      async () => {
        await clean();
        const job = await makeJob({ batchCount: 2 });

        const answer = await controller.detail(request, job.display, {});

        jobDetailSchema.parse(answer);
        assert.equal(answer.displayId, job.display);
        assert.equal(answer.status, 'running');
        assert.equal(await loads(job.jobId), 0);
      },
    );

    await check(
      'a typeless job reads its stored status and answers the empty operations page',
      async () => {
        await clean();
        const job = await makeJob({ batchCount: null });

        const detail = await controller.detail(request, job.display, {});
        jobDetailSchema.parse(detail);
        assert.equal(detail.status, 'running');

        const page = await controller.operations(request, job.display, {});
        assert.deepEqual(page, { operations: [], nextCursor: null });
        assert.equal(await loads(job.jobId), 0);
      },
    );

    await check(
      'the operations route of a typeless job with an old batch count answers the empty page',
      async () => {
        await clean();
        const job = await makeJob({ batchCount: 3 });

        const page = await controller.operations(request, job.display, {
          limit: '1',
        });
        jobOperationSchema.array().parse(page.operations);
        assert.deepEqual(page, { operations: [], nextCursor: null });
        assert.equal(await loads(job.jobId), 0);
      },
    );

    await check(
      'the cancel route answers job-not-found for a typeless category job and leaves it unchanged',
      async () => {
        await clean();
        const job = await makeJob({
          kind: 'user-schema-change',
          displayPrefix: 'CHG',
          sequence: 'cc.job_number_chg',
          batchCount: 2,
          status: 'accepted',
        });

        await assert.rejects(
          () => controller.cancel(request, job.display, {}),
          (error) => {
            assert.equal(error.getStatus(), 404);
            assert.equal(error.getResponse().reason, 'job-not-found');
            return true;
          },
        );
        assert.equal(
          await count(
            'SELECT count(*)::int AS count FROM cc.jobs WHERE job_id=$1 AND cancel_requested_at IS NOT NULL',
            [job.jobId],
          ),
          0,
        );
      },
    );

    await check(
      'the reconcile route refuses a typeless job with operation-not-found',
      async () => {
        await clean();
        const job = await makeJob({ kind: 'device-update', batchCount: 2 });
        await assert.rejects(
          () => controller.reconcile(request, job.display, '1'),
          (error) => {
            assert.equal(error.getStatus(), 404);
            assert.equal(error.getResponse().reason, 'operation-not-found');
            return true;
          },
        );
        assert.equal(await loads(job.jobId), 0);
      },
    );
  } finally {
    await clean();
    if (wasActive !== true)
      await migrator
        .query('UPDATE cc.google_connection SET active=$1', [wasActive])
        .catch(() => undefined);
    for (const id of principals.splice(0)) {
      await admin('DELETE FROM cc.application_grants WHERE principal_id=$1', [
        id,
      ]).catch(() => undefined);
      await admin('DELETE FROM cc.application_principals WHERE id=$1', [
        id,
      ]).catch(() => undefined);
    }
  }
  return results;
}
