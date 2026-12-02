import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  jobDetailSchema,
  jobOperationSchema,
} from '@campus/application-contracts';

// The route switch of card B9b over the production controller and a real PostgreSQL. Each check
// inserts its own pipeline job through the batches writer, stages its batch files through the
// artifact store, and calls the production `JobsController`. The orchestration double records the
// read-back flow. No check calls Google.

const workspace = resolve(import.meta.dirname, '../..');
const load = (path) => import(pathToFileURL(resolve(workspace, path)).href);

export async function qualifyJobRouteSwitch({
  runtime,
  migrator,
  connect,
  close,
}) {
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
  const previews = [];
  const artifacts = new Set();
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

  // One pool of four connections carries the load transactions and the artifact reads, as the API
  // shares one pool between `DatabaseService` and `StorageService`.
  const root = await mkdtemp(join(tmpdir(), 'cc-b9b-route-artifacts-'));
  await chmod(root, 0o700);
  const { createArtifactStore } = await load('deployment/storage/index.mjs');
  const POOL_SIZE = 4;
  const poolClients = await Promise.all(
    Array.from({ length: POOL_SIZE }, () => connect('cc-app', 'cc-app')),
  );
  const freeClients = [...poolClients];
  const waiting = [];
  const acquire = () => {
    if (freeClients.length > 0) return Promise.resolve(freeClients.pop());
    return new Promise((accept) => waiting.push(accept));
  };
  const release = (client) => {
    const next = waiting.shift();
    if (next) next(client);
    else freeClients.push(client);
  };
  const pool = {
    async connect() {
      const client = await acquire();
      return {
        query: (text, values) => client.query(text, values),
        release: async () => release(client),
      };
    },
    async query(text, values) {
      const client = await acquire();
      try {
        return await client.query(text, values);
      } finally {
        release(client);
      }
    },
  };
  const artifactStore = await createArtifactStore({
    pool,
    root,
    backend: 'local',
  });
  const stage = async (body, maxBytes = 16 * 1024 * 1024) => {
    const client = await connect('cc-app', 'cc-app');
    try {
      await client.query('BEGIN');
      const descriptor = await artifactStore.stageStreamWithin(
        client,
        { schemaVersion: 1, maxBytes },
        (async function* write() {
          yield Buffer.from(JSON.stringify(body), 'utf8');
        })(),
      );
      await client.query('COMMIT');
      artifacts.add(descriptor.artifactId);
      return descriptor.artifactId;
    } finally {
      await close(client);
    }
  };
  const transaction = async (run) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL statement_timeout=5000');
      const answer = await run(client);
      await client.query('COMMIT');
      return answer;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      await client.release();
    }
  };

  const [
    { Jobs },
    { JobDetailLoader },
    { JobDetailReads },
    { JobBatchCancel },
    { JobBatchReconcile },
    { JobRouteSwitch },
    { JobsController },
    { JobsService },
    { ApplicationExceptionFilter, securityHeaders },
  ] = await Promise.all([
    load('api/src/app/jobs/jobs.ts'),
    load('api/src/app/jobs/job-detail-loader.ts'),
    load('api/src/app/jobs/job-detail-reads.ts'),
    load('api/src/app/jobs/job-batch-cancel.ts'),
    load('api/src/app/jobs/job-batch-reconcile.ts'),
    load('api/src/app/jobs/job-route-switch.ts'),
    load('api/src/app/jobs/jobs.controller.ts'),
    load('api/src/app/jobs/jobs.service.ts'),
    load('api/src/app/security.ts'),
  ]);
  const jobsApi = new Jobs({ connection: runtime });
  const loader = new JobDetailLoader({
    database: { connection: pool },
    transaction,
    storage: artifactStore,
  });
  const reads = new JobDetailReads({ database: { connection: pool }, loader });
  const batchCancel = new JobBatchCancel({
    database: { connection: runtime },
    jobs: jobsApi,
  });
  const flows = [];
  const orchestration = {
    startDeviceUpdateReconcile: async (input) => {
      flows.push(input);
      return `flow-${flows.length}`;
    },
  };
  const batchReconcile = new JobBatchReconcile({
    database: { connection: runtime },
    jobs: jobsApi,
    loader,
    orchestration,
  });
  const routeSwitch = new JobRouteSwitch({
    jobs: jobsApi,
    reads,
    batchCancel,
    batchReconcile,
  });
  const jobsService = new JobsService({ connection: runtime });
  const controller = new JobsController(
    jobsService,
    { authorize: async () => undefined },
    orchestration,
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
    },
    csrfToken: 'a'.repeat(64),
    expiresAt: '2026-12-02T12:00:00.000Z',
  };
  const request = { session, correlationId: randomUUID() };

  const clean = async () => {
    // The import links its write job, and the paired link CHECK forbids clearing one side alone. Delete
    // the later job first, so its change rows cascade before the linked job goes.
    for (const jobId of jobs.splice(0).reverse())
      await admin('DELETE FROM cc.jobs WHERE job_id=$1', [jobId]).catch(
        () => undefined,
      );
    for (const previewId of previews.splice(0))
      await admin('DELETE FROM cc.device_update_previews WHERE preview_id=$1', [
        previewId,
      ]).catch(() => undefined);
    if (artifacts.size > 0) {
      await admin('DELETE FROM cc.artifacts WHERE id=ANY($1::text[])', [
        [...artifacts],
      ]).catch(() => undefined);
      artifacts.clear();
    }
    flows.length = 0;
  };

  /**
   * One job, with its preview and write row. `batchCount` sets the header column of the pipeline
   * marker; the write detail row always holds a positive count (017 requires one).
   */
  const makeJob = async ({
    status = 'running',
    batchCount = 1,
    targetCount = 2,
    succeeded = 0,
    failed = 0,
    unknown = 0,
    kind = 'device-update',
    displayPrefix = 'UPD',
    sequence = 'cc.job_number_upd',
  } = {}) => {
    const jobId = randomUUID();
    jobs.push(jobId);
    const scopeKind = kind === 'device-import' ? 'rows' : 'devices';
    const display = (
      await adminRow(`SELECT cc.job_display_id($1,nextval($2)) AS display_id`, [
        displayPrefix,
        sequence,
      ])
    ).display_id;
    await admin(
      `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,requested_by,
        generation,target_count,correlation_id,batch_size,batch_count,succeeded,failed,unknown,
        changed_at,started_at,finished_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,250,$11,$12,$13,$14,
          '2026-12-01T12:00:00.000Z',$15,$16)`,
      [
        jobId,
        display,
        customer,
        kind,
        scopeKind,
        status,
        reader,
        connection.generation,
        targetCount,
        randomUUID(),
        batchCount,
        succeeded,
        failed,
        unknown,
        new Date('2026-12-01T12:00:00.000Z'),
        status === 'running' ? null : new Date('2026-12-01T12:10:00.000Z'),
      ],
    );
    if (kind === 'device-update') {
      const previewId = randomUUID();
      previews.push(previewId);
      await admin(
        `INSERT INTO cc.device_update_previews(preview_id,display_id,customer_id,created_by,
          permission_version,generation,action,action_version,selected,eligible,unchanged,excluded,
          manifest_digest,expires_at)
          VALUES($1,cc.job_display_id('PV',nextval('cc.preview_number_pv')),$2,$3,1,$4,
            'annotated-location',1,$5,$5,0,0,'digest',$6)`,
        [
          previewId,
          customer,
          reader,
          connection.generation,
          targetCount,
          new Date('2026-12-02T12:00:00.000Z'),
        ],
      );
      await admin(
        `INSERT INTO cc.device_update_jobs(job_id,preview_id,action,confirmed_by,
          confirmer_permission_version,delegated_subject,batch_size,batch_count)
          VALUES($1,$2,'annotated-location',$3,1,'admin@example.org',250,$4)`,
        [jobId, previewId, reader, batchCount ?? 1],
      );
    }
    return { jobId, display };
  };

  const item = (
    operationNumber,
    field = 'notes',
    requestedValue = 'Front desk',
  ) => ({
    operationNumber,
    entityId: `device-${operationNumber}`,
    serialNumber: `SN-${operationNumber}`,
    orgUnitPath: '/Schools/A',
    fields: [{ field, baselineValue: null, requestedValue }],
  });
  const resultOf = (operationNumber, outcome, overrides = {}) => ({
    operationNumber,
    outcome,
    reason: overrides.reason ?? null,
    googleStatus: overrides.googleStatus ?? 200,
    googleReason: overrides.googleReason ?? null,
    quotaRetries: 0,
    transientRetries: 0,
    observedAt: '2026-12-01T12:05:00.000Z',
    verifiedBy: 'write-response',
    fields: [
      { field: 'notes', observedValue: overrides.observedValue ?? null },
    ],
  });
  /** Stage one batch's files and insert its row. */
  const makeBatch = async (
    jobId,
    batch,
    { items, results = null, status = 'settled', resultVersion = 1 },
  ) => {
    const input = await stage({
      schemaVersion: 1,
      jobId,
      batch,
      items,
    });
    const version =
      results === null
        ? null
        : await stage({
            schemaVersion: 1,
            jobId,
            batch,
            attemptId: randomUUID(),
            version: resultVersion,
            sending: [],
            items: results,
          });
    await admin(
      `INSERT INTO cc.job_batches(job_id,batch,first_item,item_count,input_artifact_id,
        result_artifact_id,result_version,status,changed_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        jobId,
        batch,
        items[0].operationNumber,
        items.length,
        input,
        version,
        version === null ? 0 : resultVersion,
        status,
        new Date('2026-12-01T12:02:00.000Z'),
      ],
    );
    return { input, version };
  };
  const loads = (jobId) =>
    count(
      'SELECT count(*)::int AS count FROM cc.job_detail_loads WHERE job_id=$1',
      [jobId],
    );

  try {
    await check(
      'the detail route of a pipeline job answers the detail table of the load',
      async () => {
        await clean();
        const job = await makeJob({ failed: 1, succeeded: 1 });
        await makeBatch(job.jobId, 0, {
          items: [item(1), item(2)],
          results: [
            resultOf(1, 'failed', {
              googleStatus: 500,
              googleReason: 'Backend Error',
            }),
            resultOf(2, 'succeeded', { observedValue: 'Front desk' }),
          ],
        });

        const answer = await controller.detail(request, job.display, {});

        jobDetailSchema.parse(answer);
        assert.equal(answer.displayId, job.display);
        assert.equal(answer.latestActivity.failed.count, 1);
        assert.equal(answer.latestActivity.failed.operations.length, 1);
        assert.equal(
          answer.latestActivity.failed.operations[0].operationId,
          `${job.display}-1`,
        );
        assert.equal(answer.latestActivity.unknown.count, 0);
        assert.equal(await loads(job.jobId), 1);
      },
    );

    await check(
      'a job without batch_count is a refresh job: the detail reads no operation row and answers null waits',
      async () => {
        await clean();
        const job = await makeJob({
          kind: 'inventory-refresh',
          displayPrefix: 'REF',
          sequence: 'cc.job_number_ref',
          status: 'running',
          batchCount: null,
          succeeded: 0,
          failed: 1,
          targetCount: 1,
        });
        await admin(
          `UPDATE cc.jobs SET changed_at='2026-12-01T12:05:00.000Z' WHERE job_id=$1`,
          [job.jobId],
        );

        const detail = await controller.detail(request, job.display, {});

        jobDetailSchema.parse(detail);
        assert.equal(detail.latestActivity.failed.count, 1);
        assert.deepEqual(detail.latestActivity.failed.operations, []);
        assert.deepEqual(detail.latestActivity.unknown.operations, []);
        // The contract keeps both wait fields, and the old wait is gone (card B10a item 3).
        assert.equal(detail.waitsForDisplayId, null);
        assert.equal(detail.waitingDisplayIds, null);
        assert.equal(await loads(job.jobId), 0);

        // The operations route answers the empty page for the same job (item 4).
        const page = await controller.operations(request, job.display, {});
        assert.deepEqual(page, { operations: [], nextCursor: null });
        assert.equal(await loads(job.jobId), 0);
      },
    );

    await check(
      'the operations route pages the detail table by operation and field',
      async () => {
        await clean();
        const job = await makeJob({ succeeded: 2, targetCount: 2 });
        await makeBatch(job.jobId, 0, {
          items: [item(1), item(2)],
          results: [resultOf(1, 'succeeded'), resultOf(2, 'succeeded')],
        });

        const first = await controller.operations(request, job.display, {
          limit: '1',
        });
        assert.deepEqual(
          first.operations.map((operation) => operation.operationId),
          [`${job.display}-1-notes`],
        );
        assert.ok(first.nextCursor);
        jobOperationSchema.parse(first.operations[0]);

        const second = await controller.operations(request, job.display, {
          cursor: first.nextCursor,
          limit: '1',
        });
        assert.deepEqual(
          second.operations.map((operation) => operation.operationId),
          [`${job.display}-2-notes`],
        );
        assert.equal(second.nextCursor, null);
        assert.equal(await loads(job.jobId), 1);
      },
    );

    await check(
      'the cancel route uses the batch cancel and a repeated request answers the job again',
      async () => {
        await clean();
        const job = await makeJob({ succeeded: 0, failed: 0, targetCount: 2 });
        await makeBatch(job.jobId, 0, {
          items: [item(1), item(2)],
          status: 'pending',
          results: null,
        });

        const first = await controller.cancel(request, job.display, {});
        assert.equal(first.status, 'cancelled');
        assert.equal(first.displayId, job.display);
        const second = await controller.cancel(request, job.display, {});
        assert.equal(second.status, 'cancelled');
        assert.equal(
          await count(
            'SELECT count(*)::int AS count FROM cc.jobs WHERE job_id=$1 AND cancel_requested_at IS NOT NULL',
            [job.jobId],
          ),
          1,
        );
      },
    );

    await check(
      'the reconcile route claims the batch through the orchestration double',
      async () => {
        await clean();
        const job = await makeJob({ unknown: 1, targetCount: 1 });
        await makeBatch(job.jobId, 0, {
          items: [item(1)],
          results: [resultOf(1, 'unknown', { googleStatus: 503 })],
        });

        const answer = await controller.reconcile(request, job.display, '1');

        jobOperationSchema.parse(answer);
        assert.equal(answer.operationId, `${job.display}-1-notes`);
        assert.equal(answer.outcome, 'unknown');
        assert.equal(flows.length, 1);
        assert.equal(flows[0].jobId, job.jobId);
        assert.equal(flows[0].operationNumber, 1);
        assert.equal(flows[0].batch, 0);
        assert.ok(flows[0].verifyAttempt);
        assert.equal(await loads(job.jobId), 1);
      },
    );

    await check(
      'an import counts its changes from the detail rows of the linked pipeline job',
      async () => {
        await clean();
        const job = await makeJob({ succeeded: 1, targetCount: 1 });
        await makeBatch(job.jobId, 0, {
          items: [item(1)],
          results: [resultOf(1, 'succeeded')],
        });
        const importJob = await makeJob({
          kind: 'device-import',
          status: 'completed',
          batchCount: null,
          displayPrefix: 'IMP',
          sequence: 'cc.job_number_imp',
        });
        await admin(
          `INSERT INTO cc.device_import_changes(job_id,ordinal,source_row,device_id,change_type,
            field,mode,current_value,new_value,linked_job_id,operation_number)
            VALUES($1,0,2,'device-1','field','notes','replace',null,'Front desk',$2,1)`,
          [importJob.jobId, job.jobId],
        );

        const counts = await reads.importCounts(
          session,
          customer,
          importJob.display,
        );

        assert.deepEqual(counts, {
          succeeded: 1,
          failed: 0,
          unknown: 0,
          skipped: 0,
          expired: 0,
          cancelled: 0,
          pending: 0,
          notRun: 0,
        });
        assert.equal(await loads(job.jobId), 1);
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
