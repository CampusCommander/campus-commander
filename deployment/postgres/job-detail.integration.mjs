import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { NotFoundException } from '@nestjs/common';

// The detail table checks of card B6a: the four loader functions of addendum section 10.2, the
// loader, the reads of section 10.3, the expiry pass, the grants, and the first-load budget of
// section 3. Every check reports its own name, like the other integration files. A check creates
// its own jobs and removes them, so the next check starts from an empty table.
export async function qualifyJobDetail({
  runtime,
  migrator,
  connect,
  close,
  password,
}) {
  const [connection] = (
    await migrator.query(
      'SELECT customer_id,generation,active FROM cc.google_connection',
    )
  ).rows;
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
  const result = (text, values = []) =>
    runtime.query(text, values).then((answer) => answer.rows[0].result);
  const count = async (text, values = []) =>
    Number((await adminRow(text, values)).count);
  const clean = async () => {
    for (const jobId of jobs.splice(0))
      await admin('DELETE FROM cc.jobs WHERE job_id=$1', [jobId]).catch(
        () => undefined,
      );
    for (const previewId of previews.splice(0))
      await admin('DELETE FROM cc.device_update_previews WHERE preview_id=$1', [
        previewId,
      ]).catch(() => undefined);
    for (const id of principals.splice(0)) {
      if (id === requester) continue;
      await admin('DELETE FROM cc.application_grants WHERE principal_id=$1', [
        id,
      ]).catch(() => undefined);
      await admin('DELETE FROM cc.application_principals WHERE id=$1', [
        id,
      ]).catch(() => undefined);
    }
    if (artifacts.size > 0) {
      await admin('DELETE FROM cc.artifacts WHERE id=ANY($1::text[])', [
        [...artifacts],
      ]).catch(() => undefined);
      artifacts.clear();
    }
  };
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
    await clean();
    process.stderr.write(`check ${results.at(-1)}\n`);
  };

  // The real artifact store writes the files and the `cc.artifacts` rows of the batch input and
  // result versions. One pool of four connections carries the load transactions, the job reads,
  // and the artifact reads, exactly as `DatabaseService` and `StorageService` share one pool in
  // the API. A read that borrows a second connection from this pool starves the other readers.
  const root = await mkdtemp(join(tmpdir(), 'cc-b6a-detail-artifacts-'));
  await chmod(root, 0o700);
  const { createArtifactStore } = await import(
    pathToFileURL(resolve(process.cwd(), 'deployment/storage/index.mjs')).href
  );
  const POOL_SIZE = 4;
  const POOL_WAIT_MS = 5_000;
  const poolClients = await Promise.all(
    Array.from({ length: POOL_SIZE }, () => connect('cc-app', 'cc-app')),
  );
  const freeClients = [...poolClients];
  const waitingClients = [];
  /** Take one pool connection. A caller that waits past the budget fails, as `pg` fails one. */
  const acquirePoolClient = () => {
    if (freeClients.length > 0) return Promise.resolve(freeClients.pop());
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        timer: setTimeout(() => {
          const index = waitingClients.indexOf(waiter);
          if (index >= 0) waitingClients.splice(index, 1);
          reject(new Error('The test pool exhausted its four connections.'));
        }, POOL_WAIT_MS),
      };
      waitingClients.push(waiter);
    });
  };
  const releasePoolClient = (client) => {
    const next = waitingClients.shift();
    if (next) {
      clearTimeout(next.timer);
      next.resolve(client);
    } else freeClients.push(client);
  };
  const pool = {
    async connect() {
      const client = await acquirePoolClient();
      return {
        query: (text, values) => client.query(text, values),
        release: async () => releasePoolClient(client),
      };
    },
    async query(text, values) {
      const client = await acquirePoolClient();
      try {
        return await client.query(text, values);
      } finally {
        releasePoolClient(client);
      }
    },
  };
  const artifactStore = await createArtifactStore({
    pool,
    root,
    backend: 'local',
  });
  /** Stage one JSON file and answer its artifact ID. */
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
  /** A storage that counts the artifact reads of one check and can act before the first read. */
  const countingStorage = (options = {}) => {
    const reads = [];
    return {
      reads,
      openReadWithin: async (client, artifactId) => {
        reads.push(artifactId);
        await options.beforeRead?.(artifactId);
        return artifactStore.openReadWithin(client, artifactId);
      },
    };
  };

  // The API modules read the files through the same store and write through the runtime role.
  const { Jobs } = await import(
    pathToFileURL(resolve(process.cwd(), 'api/src/app/jobs/jobs.ts')).href
  );
  const { JobDetailLoader } = await import(
    pathToFileURL(
      resolve(process.cwd(), 'api/src/app/jobs/job-detail-loader.ts'),
    ).href
  );
  const { JobDetailReads } = await import(
    pathToFileURL(
      resolve(process.cwd(), 'api/src/app/jobs/job-detail-reads.ts'),
    ).href
  );
  const jobsApi = new Jobs({ connection: runtime });
  const transaction = async (run) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // The application pool of the API sets the same budget (database.service.ts).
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
  const readsWith = (storage) =>
    new JobDetailReads({
      database: { connection: pool },
      loader: new JobDetailLoader({
        database: { connection: pool },
        transaction,
        storage,
      }),
    });

  const makePrincipal = async (grants = []) => {
    const id = randomUUID();
    principals.push(id);
    await admin(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled) VALUES($1,$2,$3,$3,true)',
      [id, 'job-detail', `${randomUUID()}@example.org`],
    );
    for (const [action, scope] of grants)
      await admin(
        'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
        [id, action, JSON.stringify(scope)],
      );
    return id;
  };
  const session = (id, grants = []) => ({
    identity: {
      id,
      displayName: 'Detail Reader',
      permissions: ['identity:read'],
      permissionVersion: 1,
      grants,
      preferences: { theme: 'system', navigationCollapsed: false },
    },
    expiresAt: '2026-12-02T13:00:00.000Z',
    csrfToken: 'a'.repeat(64),
  });
  const district = { kind: 'district', customerId: customer };

  /** One pipeline job with its preview and its batches. The counters are the caller's. */
  const makeJob = async ({
    kind = 'device-update',
    deviceCount = null,
    status = 'completed',
    startedAt = new Date('2026-12-01T12:00:00.000Z'),
    finishedAt = new Date('2026-12-01T12:10:00.000Z'),
    targetCount = 1,
    batchCount = 1,
    succeeded = targetCount,
    failed = 0,
    unknown = 0,
  } = {}) => {
    const importJob = kind === 'device-import-apply';
    const jobId = randomUUID();
    const previewId = importJob ? null : randomUUID();
    jobs.push(jobId);
    if (previewId !== null) previews.push(previewId);
    // The one import job takes the CHG prefix (IMP-2 addendum E1).
    const display = importJob
      ? "cc.job_display_id('CHG',nextval('cc.job_number_chg'))"
      : "cc.job_display_id('UPD',nextval('cc.job_number_upd'))";
    await admin(
      `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,requested_by,
        generation,target_count,correlation_id,batch_size,batch_count,succeeded,failed,unknown,
        changed_at,started_at,finished_at)
        VALUES($1,${display},$2,$3,'devices',
          $4,$5,$6,$7,$8,500,$9,$10,$11,$12,$13,$14,$15)`,
      [
        jobId,
        customer,
        kind,
        status,
        requester,
        connection.generation,
        targetCount,
        randomUUID(),
        batchCount,
        succeeded,
        failed,
        unknown,
        new Date('2026-12-01T12:00:00.000Z'),
        startedAt,
        finishedAt,
      ],
    );
    if (importJob) {
      // The detail row names no preview and counts the distinct devices of the plan.
      await admin(
        `INSERT INTO cc.device_update_jobs(job_id,preview_id,action,confirmed_by,
          confirmer_permission_version,delegated_subject,device_count)
          VALUES($1,NULL,'import-changes',$2,1,'admin@example.org',$3)`,
        [jobId, requester, deviceCount],
      );
    } else {
      await admin(
        `INSERT INTO cc.device_update_previews(preview_id,display_id,customer_id,created_by,
          permission_version,generation,action,action_version,selected,eligible,unchanged,excluded,
          manifest_digest,expires_at)
          VALUES($1,cc.job_display_id('PV',nextval('cc.preview_number_pv')),$2,$3,1,$4,
            'annotated-location',1,$5,$5,0,0,'digest',$6)`,
        [
          previewId,
          customer,
          requester,
          connection.generation,
          targetCount,
          new Date('2026-12-02T12:00:00.000Z'),
        ],
      );
      await admin(
        `INSERT INTO cc.device_update_jobs(job_id,preview_id,action,confirmed_by,
          confirmer_permission_version,delegated_subject)
          VALUES($1,$2,'annotated-location',$3,1,'admin@example.org')`,
        [jobId, previewId, requester],
      );
    }
    const displayId = (
      await adminRow('SELECT display_id FROM cc.jobs WHERE job_id=$1', [jobId])
    ).display_id;
    return { jobId, previewId, display: displayId };
  };

  const updateItem = (operationNumber, fields) => ({
    operationNumber,
    entityId: `device-${operationNumber}`,
    serialNumber: `SN-${operationNumber}`,
    orgUnitPath: '/Schools/A',
    fields,
  });
  const resultOf = (operationNumber, outcome, fields, overrides = {}) => ({
    operationNumber,
    outcome,
    reason: overrides.reason ?? null,
    googleStatus: overrides.googleStatus ?? 200,
    googleReason: overrides.googleReason ?? null,
    quotaRetries: 0,
    transientRetries: 0,
    observedAt: '2026-12-01T12:05:00.000Z',
    verifiedBy: 'write-response',
    fields,
    ...overrides,
  });
  /** Stage the input and result files of one batch and insert its row. */
  const makeBatch = async (
    jobId,
    batch,
    {
      items,
      results = null,
      status = 'settled',
      resultVersion = 1,
      closeReason = null,
    },
  ) => {
    const firstItem = items[0].operationNumber;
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
        result_artifact_id,result_version,status,close_reason,changed_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        jobId,
        batch,
        firstItem,
        items.length,
        input,
        version,
        version === null ? 0 : resultVersion,
        status,
        closeReason,
        new Date('2026-12-01T12:00:00.000Z'),
      ],
    );
    return { firstItem, input, version };
  };
  /** The detail rows of one job, in table order. */
  const detailRows = (jobId) =>
    admin(
      `SELECT operation_number,field_position,entity_id,field,baseline_value,requested_value,
        outcome,reason,observed_value,verified_by,updated_at
        FROM cc.job_detail_items WHERE job_id=$1
        ORDER BY operation_number,field_position`,
      [jobId],
    );
  const loadCount = (jobId) =>
    adminRow(
      'SELECT count(*)::int AS count FROM cc.job_detail_loads WHERE job_id=$1',
      [jobId],
    );
  /** One device-import header row, for the report checks. */
  const makeImport = async () => {
    const jobId = randomUUID();
    jobs.push(jobId);
    await admin(
      `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,requested_by,
        generation,target_count,correlation_id,changed_at)
        VALUES($1,cc.job_display_id('IMP',nextval('cc.job_number_imp')),$2,'device-import','rows',
          'running',$3,$4,2,$5,$6)`,
      [
        jobId,
        customer,
        requester,
        connection.generation,
        randomUUID(),
        new Date('2026-12-01T12:00:00.000Z'),
      ],
    );
    const display = (
      await adminRow('SELECT display_id FROM cc.jobs WHERE job_id=$1', [jobId])
    ).display_id;
    return { jobId, display };
  };

  const requester = await makePrincipal([['jobs:read', district]]);

  await check(
    'the first read of a four-batch job loads every row',
    async () => {
      const job = await makeJob({
        targetCount: 4,
        batchCount: 4,
        succeeded: 4,
      });
      // Batch 0 holds an update item with two changed fields and a command item.
      await makeBatch(job.jobId, 0, {
        items: [
          updateItem(1, [
            {
              field: 'annotatedLocation',
              baselineValue: '/A',
              requestedValue: '/B',
            },
            { field: 'notes', baselineValue: 'old', requestedValue: 'new' },
          ]),
          {
            ...updateItem(2, []),
            baselineValue: 'ENABLED',
            requestedValue: null,
          },
        ],
        results: [
          resultOf(1, 'succeeded', [
            { field: 'annotatedLocation', observedValue: '/B' },
            { field: 'notes', observedValue: 'new' },
          ]),
          resultOf(
            2,
            'succeeded',
            [{ field: 'annotatedLocation', observedValue: null }],
            {
              googleStatus: 200,
            },
          ),
        ],
      });
      for (const batch of [1, 2, 3])
        await makeBatch(job.jobId, batch, {
          items: [
            updateItem(batch * 500 + 1, [
              { field: 'notes', baselineValue: 'a', requestedValue: 'b' },
            ]),
          ],
          results: [
            resultOf(batch * 500 + 1, 'succeeded', [
              { field: 'notes', observedValue: 'b' },
            ]),
          ],
        });
      const reads = readsWith(countingStorage());
      await reads.detail(
        session(requester, [['jobs:read', district]]),
        customer,
        job.display,
      );
      const rows = await detailRows(job.jobId);
      // Two field rows at their contract positions, one command row at position 0, and one row
      // for each of the three other batches.
      assert.deepEqual(
        rows.map((row) => [
          row.operation_number,
          row.field_position,
          row.field,
          row.observed_value,
        ]),
        [
          [1, 1, 'annotatedLocation', '/B'],
          [1, 4, 'notes', 'new'],
          [2, 0, null, null],
          [501, 4, 'notes', 'b'],
          [1001, 4, 'notes', 'b'],
          [1501, 4, 'notes', 'b'],
        ],
      );
      // The command row keeps its item-level baseline, and its result holds no field value.
      assert.deepEqual(
        [rows[2].baseline_value, rows[2].outcome, rows[2].verified_by],
        ['ENABLED', 'succeeded', 'write-response'],
      );
      assert.equal((await loadCount(job.jobId)).count, 4);
    },
  );

  await check('a new result version reloads only its batch', async () => {
    const job = await makeJob({
      status: 'running',
      finishedAt: null,
      targetCount: 2,
      batchCount: 2,
      succeeded: 2,
    });
    const first = await makeBatch(job.jobId, 0, {
      items: [
        updateItem(1, [
          { field: 'notes', baselineValue: 'a', requestedValue: 'b' },
        ]),
      ],
      results: [
        resultOf(1, 'succeeded', [{ field: 'notes', observedValue: 'b' }]),
      ],
    });
    const second = await makeBatch(job.jobId, 1, {
      items: [
        updateItem(2, [
          { field: 'notes', baselineValue: 'a', requestedValue: 'b' },
        ]),
      ],
      results: [
        resultOf(2, 'succeeded', [{ field: 'notes', observedValue: 'b' }]),
      ],
    });
    const storage = countingStorage();
    const reads = readsWith(storage);
    const reader = session(requester, [['jobs:read', district]]);
    await reads.detail(reader, customer, job.display);
    assert.deepEqual(
      storage.reads.slice().sort(),
      [first.input, first.version, second.input, second.version].sort(),
    );
    storage.reads.length = 0;
    // The second read reads no file, because both load rows match the batch rows.
    await reads.detail(reader, customer, job.display);
    assert.deepEqual(storage.reads, []);
    // A new version of batch 1 reloads that batch alone.
    const next = await stage({
      schemaVersion: 1,
      jobId: job.jobId,
      batch: 1,
      attemptId: randomUUID(),
      version: 2,
      sending: [],
      items: [
        resultOf(2, 'failed', [{ field: 'notes', observedValue: null }], {
          googleStatus: 503,
          googleReason: 'Backend error',
          reason: 'provider-unavailable',
        }),
      ],
    });
    await admin(
      'UPDATE cc.job_batches SET result_artifact_id=$3,result_version=2 WHERE job_id=$1 AND batch=$2',
      [job.jobId, 1, next],
    );
    await reads.detail(reader, customer, job.display);
    assert.deepEqual(storage.reads, [second.input, next]);
    assert.deepEqual(
      (await detailRows(job.jobId)).map((row) => [
        row.operation_number,
        row.outcome,
      ]),
      [
        [1, 'succeeded'],
        [2, 'failed'],
      ],
    );
  });

  await check(
    'an item without an outcome reads pending and a closed batch reads its close outcome',
    async () => {
      const job = await makeJob({
        status: 'running',
        finishedAt: null,
        targetCount: 3,
        batchCount: 3,
        succeeded: 1,
      });
      // A running batch with a version that settled only its first item.
      await makeBatch(job.jobId, 0, {
        status: 'running',
        items: [
          updateItem(1, [
            { field: 'notes', baselineValue: 'a', requestedValue: 'b' },
          ]),
          updateItem(2, [
            { field: 'notes', baselineValue: 'a', requestedValue: 'b' },
          ]),
        ],
        results: [
          resultOf(1, 'succeeded', [{ field: 'notes', observedValue: 'b' }]),
        ],
      });
      await makeBatch(job.jobId, 1, {
        status: 'cancelled',
        results: null,
        closeReason: 'interrupted',
        items: [
          updateItem(3, [
            { field: 'notes', baselineValue: 'a', requestedValue: 'b' },
          ]),
        ],
      });
      await makeBatch(job.jobId, 2, {
        status: 'skipped',
        results: null,
        closeReason: 'interrupted',
        items: [
          updateItem(4, [
            { field: 'notes', baselineValue: 'a', requestedValue: 'b' },
          ]),
        ],
      });
      await readsWith(countingStorage()).detail(
        session(requester, [['jobs:read', district]]),
        customer,
        job.display,
      );
      assert.deepEqual(
        (await detailRows(job.jobId)).map((row) => [
          row.operation_number,
          row.outcome,
          row.reason,
          row.updated_at.toISOString(),
        ]),
        [
          [1, 'succeeded', null, '2026-12-01T12:05:00.000Z'],
          [2, 'pending', null, '2026-12-01T12:00:00.000Z'],
          [3, 'cancelled', 'interrupted', '2026-12-01T12:00:00.000Z'],
          [4, 'skipped', 'interrupted', '2026-12-01T12:00:00.000Z'],
        ],
      );
    },
  );

  await check('two reads at the same time load each batch once', async () => {
    const job = await makeJob({
      status: 'running',
      finishedAt: null,
      targetCount: 2,
      batchCount: 2,
      succeeded: 2,
    });
    await makeBatch(job.jobId, 0, {
      items: [
        updateItem(1, [
          { field: 'notes', baselineValue: 'a', requestedValue: 'b' },
        ]),
      ],
      results: [
        resultOf(1, 'succeeded', [{ field: 'notes', observedValue: 'b' }]),
      ],
    });
    await makeBatch(job.jobId, 1, {
      items: [
        updateItem(2, [
          { field: 'notes', baselineValue: 'a', requestedValue: 'b' },
        ]),
      ],
      results: [
        resultOf(2, 'succeeded', [{ field: 'notes', observedValue: 'b' }]),
      ],
    });
    const storage = countingStorage();
    const reads = readsWith(storage);
    const reader = session(requester, [['jobs:read', district]]);
    await Promise.all([
      reads.detail(reader, customer, job.display),
      reads.detail(reader, customer, job.display),
    ]);
    // Each input and each result file is read once, so the lock let one load do the work.
    assert.equal(storage.reads.length, 4);
    assert.equal((await loadCount(job.jobId)).count, 2);
    assert.equal(
      await count(
        'SELECT count(*)::int AS count FROM cc.job_detail_items WHERE job_id=$1',
        [job.jobId],
      ),
      2,
    );
  });

  await check(
    'detail answers the header of Jobs with the samples of the table',
    async () => {
      const job = await makeJob({
        status: 'running',
        finishedAt: null,
        targetCount: 7,
        batchCount: 1,
        succeeded: 1,
        failed: 4,
        unknown: 2,
      });
      const items = [];
      const results = [];
      for (let number = 1; number <= 7; number += 1) {
        items.push(
          updateItem(number, [
            { field: 'notes', baselineValue: 'a', requestedValue: 'b' },
          ]),
        );
        results.push(
          number <= 4
            ? resultOf(
                number,
                'failed',
                [{ field: 'notes', observedValue: null }],
                {
                  googleStatus: 403,
                  googleReason: 'Permission denied',
                  reason: 'google-permission-denied',
                  observedAt: `2026-12-01T12:0${number}:00.000Z`,
                },
              )
            : resultOf(
                number,
                'unknown',
                [{ field: 'notes', observedValue: null }],
                {
                  observedAt: `2026-12-01T12:0${number}:00.000Z`,
                },
              ),
        );
      }
      await makeBatch(job.jobId, 0, { items, results });
      const reader = session(requester, [['jobs:read', district]]);
      const reads = readsWith(countingStorage());
      const answer = await reads.detail(reader, customer, job.display);
      const today = await jobsApi.detail(reader, customer, job.display);
      // The header answer is the one of today's read. Only the latest activity moves.
      assert.deepEqual(
        { ...answer, latestActivity: null },
        { ...today, latestActivity: null },
      );
      // Three newest failed operations, then three unknown, with the counters of the header.
      assert.deepEqual(
        answer.latestActivity.failed.operations.map(
          (operation) => operation.operationId,
        ),
        [`${job.display}-4`, `${job.display}-3`, `${job.display}-2`],
      );
      assert.deepEqual(
        answer.latestActivity.unknown.operations.map(
          (operation) => operation.operationId,
        ),
        [`${job.display}-7`, `${job.display}-6`, `${job.display}-5`],
      );
      assert.equal(answer.latestActivity.failed.count, 4);
      assert.equal(answer.latestActivity.unknown.count, 2);
      assert.equal(
        answer.latestActivity.failed.operations[0].outcomeReason,
        'google-permission-denied',
      );
      // Today's read names no sample, because the old operations table holds none.
      assert.deepEqual(today.latestActivity.failed.operations, []);
    },
  );

  await check(
    'a failed status sample of an import job names its action, and a field sample names none',
    async () => {
      const job = await makeJob({
        kind: 'device-import-apply',
        deviceCount: 2,
        status: 'running',
        finishedAt: null,
        targetCount: 2,
        batchCount: 1,
        succeeded: 0,
        failed: 2,
      });
      const items = [
        updateItem(1, [
          { field: 'notes', baselineValue: 'a', requestedValue: 'b' },
        ]),
        {
          operationNumber: 2,
          entityId: 'device-2',
          serialNumber: 'SN-2',
          orgUnitPath: '/Schools/A',
          fields: [],
          baselineValue: 'DISABLED',
          requestedValue: 'ACTIVE',
          statusAction: 'reenable',
        },
      ];
      const results = [
        resultOf(1, 'failed', [{ field: 'notes', observedValue: null }], {
          googleStatus: 400,
          googleReason: 'The request is invalid.',
          reason: 'google-invalid-request',
          observedAt: '2026-12-01T12:01:00.000Z',
        }),
        resultOf(2, 'failed', [], {
          googleStatus: 400,
          googleReason: 'The request is invalid.',
          reason: 'google-invalid-request',
          observedAt: '2026-12-01T12:02:00.000Z',
        }),
      ];
      await makeBatch(job.jobId, 0, { items, results });
      const answer = await readsWith(countingStorage()).detail(
        session(requester, [['jobs:read', district]]),
        customer,
        job.display,
      );
      // The import job heading counts devices, and its progress counts items.
      assert.equal(answer.scope.deviceCount, 2);
      assert.equal(answer.progress.total, 2);
      const [newest, older] = answer.latestActivity.failed.operations;
      assert.equal(newest.operationId, `${job.display}-2`);
      assert.equal(newest.statusAction, 'reenable');
      assert.equal(older.operationId, `${job.display}-1`);
      assert.equal(older.statusAction, null);
    },
  );

  await check(
    'operations pages across the field rows of one operation',
    async () => {
      const job = await makeJob({
        status: 'running',
        finishedAt: null,
        targetCount: 2,
        batchCount: 1,
        succeeded: 1,
        failed: 1,
      });
      await makeBatch(job.jobId, 0, {
        items: [
          updateItem(1, [
            {
              field: 'annotatedLocation',
              baselineValue: '/A',
              requestedValue: '/B',
            },
            { field: 'notes', baselineValue: 'old', requestedValue: 'new' },
          ]),
          {
            ...updateItem(2, []),
            baselineValue: 'ENABLED',
            requestedValue: null,
          },
        ],
        results: [
          resultOf(1, 'succeeded', [
            { field: 'annotatedLocation', observedValue: '/B' },
            { field: 'notes', observedValue: 'new' },
          ]),
          resultOf(2, 'failed', [], {
            googleStatus: 400,
            googleReason: 'Invalid value',
            reason: 'invalid-response',
          }),
        ],
      });
      const reader = session(requester, [['jobs:read', district]]);
      const reads = readsWith(countingStorage());
      const first = await reads.operations(
        reader,
        customer,
        job.display,
        false,
        undefined,
        1,
      );
      assert.deepEqual(
        first.operations.map((operation) => operation.operationId),
        [`${job.display}-1-annotatedLocation`],
      );
      assert.equal(first.nextCursor, '1:1');
      const second = await reads.operations(
        reader,
        customer,
        job.display,
        false,
        first.nextCursor,
        1,
      );
      assert.equal(second.operations[0].operationId, `${job.display}-1-notes`);
      const third = await reads.operations(
        reader,
        customer,
        job.display,
        false,
        second.nextCursor,
        1,
      );
      assert.deepEqual(
        [
          third.operations[0].operationId,
          third.operations[0].field,
          third.nextCursor,
        ],
        [`${job.display}-2`, null, null],
      );
      // The attention flag keeps the failed operation, and the number list keeps one operation.
      const attention = await reads.operations(
        reader,
        customer,
        job.display,
        true,
        undefined,
        100,
      );
      assert.deepEqual(
        attention.operations.map(
          (operation) => operation.operationNumber ?? operation.operationId,
        ),
        [`${job.display}-2`],
      );
      const numbered = await reads.operations(
        reader,
        customer,
        job.display,
        false,
        undefined,
        100,
        [1],
      );
      assert.deepEqual(
        numbered.operations.map((operation) => operation.field),
        ['annotatedLocation', 'notes'],
      );
    },
  );

  await check(
    'a running pipeline job without a start waits for its claim',
    async () => {
      const job = await makeJob({
        status: 'running',
        startedAt: null,
        finishedAt: null,
        targetCount: 1,
        batchCount: 1,
        succeeded: 0,
      });
      await makeBatch(job.jobId, 0, {
        status: 'pending',
        items: [
          updateItem(1, [
            { field: 'notes', baselineValue: 'a', requestedValue: 'b' },
          ]),
        ],
        results: null,
      });
      const reader = session(requester, [['jobs:read', district]]);
      const reads = readsWith(countingStorage());
      const waiting = await reads.activity(reader, customer);
      const waitingRow = waiting.waiting.jobs.find(
        (row) => row.displayId === job.display,
      );
      assert.ok(waitingRow, 'The unclaimed job sits in Waiting.');
      // SO-2 A: every route names the shown status, and the stored status stays running.
      assert.equal(waitingRow.status, 'queued');
      assert.ok(
        !waiting.running.jobs.some((row) => row.displayId === job.display),
        'The unclaimed job sits in no Running list.',
      );
      const queuedList = await jobsApi.list(
        reader,
        customer,
        { status: ['queued'] },
        undefined,
        100,
      );
      assert.ok(
        queuedList.jobs.some((row) => row.displayId === job.display),
        'A list filter on queued selects the unclaimed job.',
      );
      assert.equal(queuedList.matching, queuedList.jobs.length);
      const unclaimedRunning = await jobsApi.list(
        reader,
        customer,
        { status: ['running'] },
        undefined,
        100,
      );
      assert.ok(
        !unclaimedRunning.jobs.some((row) => row.displayId === job.display),
        'A list filter on running omits the unclaimed job.',
      );
      assert.equal(unclaimedRunning.matching, unclaimedRunning.jobs.length);
      assert.equal(
        (await jobsApi.detail(reader, customer, job.display)).status,
        'queued',
      );
      assert.equal(
        (
          await adminRow('SELECT status FROM cc.jobs WHERE job_id=$1', [
            job.jobId,
          ])
        ).status,
        'running',
      );
      await admin(
        'UPDATE cc.jobs SET started_at=clock_timestamp() WHERE job_id=$1',
        [job.jobId],
      );
      const running = await reads.activity(reader, customer);
      const runningRow = running.running.jobs.find(
        (row) => row.displayId === job.display,
      );
      assert.ok(runningRow, 'The claimed job sits in Running.');
      assert.equal(runningRow.status, 'running');
      assert.ok(
        !running.waiting.jobs.some((row) => row.displayId === job.display),
        'The claimed job sits in no Waiting list.',
      );
      const claimedRunning = await jobsApi.list(
        reader,
        customer,
        { status: ['running'] },
        undefined,
        100,
      );
      assert.ok(
        claimedRunning.jobs.some((row) => row.displayId === job.display),
        'A list filter on running selects the claimed job.',
      );
      const claimedQueued = await jobsApi.list(
        reader,
        customer,
        { status: ['queued'] },
        undefined,
        100,
      );
      assert.ok(
        !claimedQueued.jobs.some((row) => row.displayId === job.display),
        'A list filter on queued omits the claimed job.',
      );
      assert.equal(
        (await jobsApi.detail(reader, customer, job.display)).status,
        'running',
      );
    },
  );

  await check(
    'expiry keeps a job read 29 minutes ago and removes one read 31 minutes ago',
    async () => {
      const keeps = await makeJob({
        targetCount: 1,
        batchCount: 1,
        succeeded: 1,
      });
      const expires = await makeJob({
        targetCount: 1,
        batchCount: 1,
        succeeded: 1,
      });
      for (const job of [keeps, expires])
        await makeBatch(job.jobId, 0, {
          items: [
            updateItem(1, [
              { field: 'notes', baselineValue: 'a', requestedValue: 'b' },
            ]),
          ],
          results: [
            resultOf(1, 'succeeded', [{ field: 'notes', observedValue: 'b' }]),
          ],
        });
      const reads = readsWith(countingStorage());
      const reader = session(requester, [['jobs:read', district]]);
      for (const job of [keeps, expires])
        await reads.detail(reader, customer, job.display);
      await admin(
        "UPDATE cc.job_detail_reads SET last_read_at=clock_timestamp()-interval '29 minutes' WHERE job_id=$1",
        [keeps.jobId],
      );
      await admin(
        "UPDATE cc.job_detail_reads SET last_read_at=clock_timestamp()-interval '31 minutes' WHERE job_id=$1",
        [expires.jobId],
      );
      await result('SELECT cc.expire_job_details() AS result');
      assert.equal(
        await count(
          'SELECT count(*)::int AS count FROM cc.job_detail_items WHERE job_id=$1',
          [keeps.jobId],
        ),
        1,
      );
      assert.equal(
        await count(
          'SELECT count(*)::int AS count FROM cc.job_detail_items WHERE job_id=$1',
          [expires.jobId],
        ),
        0,
      );
      assert.equal((await loadCount(expires.jobId)).count, 0);
      // The next read loads the expired job again.
      const storage = countingStorage();
      await readsWith(storage).detail(reader, customer, expires.display);
      assert.equal(
        await count(
          'SELECT count(*)::int AS count FROM cc.job_detail_items WHERE job_id=$1',
          [expires.jobId],
        ),
        1,
      );
      assert.equal(storage.reads.length, 2);
    },
  );

  await check(
    'the import report reads each linked change and never counts a not-run change as pending',
    async () => {
      const pipeline = await makeJob({
        targetCount: 1,
        batchCount: 1,
        succeeded: 0,
        failed: 1,
      });
      await makeBatch(pipeline.jobId, 0, {
        items: [
          updateItem(1, [
            { field: 'notes', baselineValue: 'old', requestedValue: 'new' },
          ]),
        ],
        results: [
          resultOf(1, 'failed', [{ field: 'notes', observedValue: null }], {
            googleStatus: 503,
            googleReason: 'Backend error',
            reason: 'provider-unavailable',
          }),
        ],
      });
      const imported = await makeImport();
      await admin(
        `INSERT INTO cc.device_import_changes(job_id,ordinal,source_row,device_id,change_type,
          field,mode,current_value,new_value,linked_job_id,operation_number)
          VALUES($1,0,1,'device-1','field','notes','replace','old','new',$2,1)`,
        [imported.jobId, pipeline.jobId],
      );
      await admin(
        `INSERT INTO cc.device_import_changes(job_id,ordinal,source_row,device_id,change_type,
          status_action,current_value,new_value,not_run_reason)
          VALUES($1,1,2,'device-2','status','disable','ENABLED','DISABLED','removed')`,
        [imported.jobId],
      );
      const reader = session(requester, [['jobs:read', district]]);
      const report = await readsWith(countingStorage()).importReport(
        reader,
        customer,
        imported.display,
        0,
      );
      // The linked change reads its failed outcome from the table of the pipeline job.
      assert.deepEqual(
        report.changes.lines.map((line) => [
          line.row,
          line.outcome,
          line.jobDisplayId,
          line.operationNumber,
        ]),
        [
          [1, 'failed', pipeline.display, 1],
          [2, null, null, null],
        ],
      );
      assert.equal(report.changes.lines[1].notRun.reason, 'removed');
      assert.deepEqual(
        report.failed.lines.map((line) => line.row),
        [1],
      );
      assert.equal(report.changes.total, 2);
      assert.equal(report.failed.total, 1);
      // The unlinked change counts as not run alone. Pending counts only linked changes.
      assert.deepEqual(report.executionCounts, {
        succeeded: 0,
        failed: 1,
        unknown: 0,
        skipped: 0,
        expired: 0,
        cancelled: 0,
        pending: 0,
        notRun: 1,
      });
    },
  );

  await check(
    'detail answers one header snapshot when the header moves during the load',
    async () => {
      const job = await makeJob({
        status: 'running',
        finishedAt: null,
        targetCount: 1,
        batchCount: 1,
        succeeded: 0,
        failed: 0,
        unknown: 0,
      });
      await makeBatch(job.jobId, 0, {
        items: [
          updateItem(1, [
            { field: 'notes', baselineValue: 'a', requestedValue: 'b' },
          ]),
        ],
        results: [
          resultOf(1, 'failed', [{ field: 'notes', observedValue: null }], {
            googleStatus: 503,
            googleReason: 'Backend error',
            reason: 'provider-unavailable',
          }),
        ],
      });
      await admin('TRUNCATE cc.job_detail_items, cc.job_detail_loads');
      // The header moves after the visibility read and before the loader finishes. The response
      // must carry the header that `Jobs.detail` reads after the load, with matching samples.
      const movedAt = new Date('2026-12-01T12:20:00.000Z');
      let moved = false;
      const storage = countingStorage({
        beforeRead: async () => {
          if (moved) return;
          moved = true;
          await admin(
            'UPDATE cc.jobs SET failed=1,unknown=0,changed_at=$2 WHERE job_id=$1',
            [job.jobId, movedAt],
          );
        },
      });
      const reader = session(requester, [['jobs:read', district]]);
      const answer = await readsWith(storage).detail(
        reader,
        customer,
        job.display,
      );
      assert.equal(answer.progress.failed, 1);
      assert.equal(answer.latestActivity.failed.count, 1);
      assert.equal(answer.latestActivity.unknown.count, 0);
      assert.equal(answer.latestActivity.at, movedAt.toISOString());
      assert.deepEqual(
        answer.latestActivity.failed.operations.map(
          (operation) => operation.operationId,
        ),
        [`${job.display}-1`],
      );
    },
  );

  await check(
    'four cold detail reads share one production pool without starving it',
    async () => {
      const BATCHES = 4;
      const PER_BATCH = 200;
      const job = await makeJob({
        targetCount: BATCHES * PER_BATCH,
        batchCount: BATCHES,
        succeeded: BATCHES * PER_BATCH,
      });
      for (let batch = 0; batch < BATCHES; batch += 1) {
        const first = batch * PER_BATCH + 1;
        const items = [];
        const results = [];
        for (let offset = 0; offset < PER_BATCH; offset += 1) {
          const number = first + offset;
          items.push(
            updateItem(number, [
              { field: 'notes', baselineValue: 'a', requestedValue: 'b' },
            ]),
          );
          results.push(
            resultOf(number, 'succeeded', [
              { field: 'notes', observedValue: 'b' },
            ]),
          );
        }
        await makeBatch(job.jobId, batch, { items, results });
      }
      await admin('TRUNCATE cc.job_detail_items, cc.job_detail_loads');
      const storage = countingStorage();
      const reads = readsWith(storage);
      const reader = session(requester, [['jobs:read', district]]);
      // Four cold reads hold the four connections of the pool at the same time. A loader that
      // borrowed a second connection would wait on that pool and exhaust the budget.
      const answers = await Promise.all(
        Array.from({ length: POOL_SIZE }, () =>
          reads.detail(reader, customer, job.display),
        ),
      );
      for (const answer of answers) {
        assert.equal(answer.progress.total, BATCHES * PER_BATCH);
        assert.equal(answer.progress.succeeded, BATCHES * PER_BATCH);
      }
      assert.equal(
        await count(
          'SELECT count(*)::int AS count FROM cc.job_detail_items WHERE job_id=$1',
          [job.jobId],
        ),
        BATCHES * PER_BATCH,
      );
      assert.equal((await loadCount(job.jobId)).count, BATCHES);
      // One load read each input and result file. The other three waited on the job lock and
      // found no changed batch, so they read no file and borrowed no connection.
      assert.equal(storage.reads.length, BATCHES * 2);
    },
  );

  await check(
    'expiry rechecks a refreshed job after it takes the job lock',
    async () => {
      const seed = async () => {
        const job = await makeJob({
          targetCount: 1,
          batchCount: 1,
          succeeded: 1,
        });
        await makeBatch(job.jobId, 0, {
          items: [
            updateItem(1, [
              { field: 'notes', baselineValue: 'a', requestedValue: 'b' },
            ]),
          ],
          results: [
            resultOf(1, 'succeeded', [{ field: 'notes', observedValue: 'b' }]),
          ],
        });
        return job;
      };
      const one = await seed();
      const two = await seed();
      const reader = session(requester, [['jobs:read', district]]);
      const reads = readsWith(countingStorage());
      for (const job of [one, two])
        await reads.detail(reader, customer, job.display);
      for (const job of [one, two])
        await admin(
          "UPDATE cc.job_detail_reads SET last_read_at=clock_timestamp()-interval '31 minutes' WHERE job_id=$1",
          [job.jobId],
        );
      // The pass visits the rows in job_id order. Hold the first job's item row so the pass
      // stops there, refresh the other job, then release the pass.
      const order = await admin(
        'SELECT job_id FROM cc.job_detail_reads WHERE job_id=ANY($1::uuid[]) ORDER BY job_id',
        [[one.jobId, two.jobId]],
      );
      assert.equal(order.length, 2);
      const firstId = order[0].job_id;
      const second = firstId === one.jobId ? two : one;
      const blocker = await connect('cc-migrator', 'cc-app');
      const blockerPid = (await blocker.query('SELECT pg_backend_pid() AS pid'))
        .rows[0].pid;
      let expiry;
      try {
        await blocker.query('BEGIN');
        await blocker.query(
          'SELECT 1 FROM cc.job_detail_items WHERE job_id=$1 FOR UPDATE',
          [firstId],
        );
        expiry = result('SELECT cc.expire_job_details() AS result');
        let blocked = false;
        for (let attempt = 0; attempt < 200; attempt += 1) {
          // The expiry session waits on the blocker's transaction. pg_blocking_pids names it,
          // because another role cannot read the query text of the expiry session.
          const waiting = await count(
            'SELECT count(*)::int AS count FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',
            [blockerPid],
          );
          if (waiting > 0) {
            blocked = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        assert.ok(blocked, 'The expiry pass reached the held job row.');
        // A warm read of the other job moves its read time while the pass is blocked.
        await readsWith(countingStorage()).detail(
          reader,
          customer,
          second.display,
        );
        assert.equal(
          await count(
            "SELECT count(*)::int AS count FROM cc.job_detail_reads WHERE job_id=$1 AND last_read_at>clock_timestamp()-interval '30 minutes'",
            [second.jobId],
          ),
          1,
        );
        await blocker.query('COMMIT');
        assert.equal(await expiry, 1);
      } finally {
        await blocker.query('ROLLBACK').catch(() => undefined);
        await expiry?.catch(() => undefined);
        await close(blocker);
      }
      // The refreshed job keeps every row. The other job expires.
      assert.equal(
        await count(
          'SELECT count(*)::int AS count FROM cc.job_detail_items WHERE job_id=$1',
          [second.jobId],
        ),
        1,
      );
      assert.equal((await loadCount(second.jobId)).count, 1);
      assert.equal(
        await count(
          'SELECT count(*)::int AS count FROM cc.job_detail_items WHERE job_id=$1',
          [firstId],
        ),
        0,
      );
      assert.equal((await loadCount(firstId)).count, 0);
    },
  );

  await check(
    'expiry skips a job whose advisory lock another transaction holds',
    async () => {
      const job = await makeJob({
        targetCount: 1,
        batchCount: 1,
        succeeded: 1,
      });
      await makeBatch(job.jobId, 0, {
        items: [
          updateItem(1, [
            { field: 'notes', baselineValue: 'a', requestedValue: 'b' },
          ]),
        ],
        results: [
          resultOf(1, 'succeeded', [{ field: 'notes', observedValue: 'b' }]),
        ],
      });
      const reader = session(requester, [['jobs:read', district]]);
      await readsWith(countingStorage()).detail(reader, customer, job.display);
      await admin(
        "UPDATE cc.job_detail_reads SET last_read_at=clock_timestamp()-interval '31 minutes' WHERE job_id=$1",
        [job.jobId],
      );
      const holder = await connect('cc-migrator', 'cc-app');
      try {
        await holder.query('BEGIN');
        await holder.query(
          "SELECT pg_advisory_xact_lock(hashtextextended('cc.job-detail:'||$1::text,0))",
          [job.jobId],
        );
        assert.equal(
          await result('SELECT cc.expire_job_details() AS result'),
          0,
        );
        assert.equal(
          await count(
            'SELECT count(*)::int AS count FROM cc.job_detail_items WHERE job_id=$1',
            [job.jobId],
          ),
          1,
        );
        assert.equal((await loadCount(job.jobId)).count, 1);
        await holder.query('COMMIT');
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined);
        await close(holder);
      }
    },
  );

  await check(
    'a caller outside the job visibility reads 404 and loads nothing',
    async () => {
      const job = await makeJob({
        targetCount: 1,
        batchCount: 1,
        succeeded: 1,
      });
      await makeBatch(job.jobId, 0, {
        items: [
          updateItem(1, [
            { field: 'notes', baselineValue: 'a', requestedValue: 'b' },
          ]),
        ],
        results: [
          resultOf(1, 'succeeded', [{ field: 'notes', observedValue: 'b' }]),
        ],
      });
      const outsider = await makePrincipal([]);
      const reads = readsWith(countingStorage());
      const refused = session(outsider, []);
      await assert.rejects(
        () => reads.detail(refused, customer, job.display),
        (error) => error instanceof NotFoundException,
      );
      await assert.rejects(
        () => reads.operations(refused, customer, job.display),
        (error) => error instanceof NotFoundException,
      );
      assert.equal((await loadCount(job.jobId)).count, 0);
    },
  );

  await check(
    'the batch writer refuses a row outside its batch, a bad position, and a bad outcome',
    async () => {
      const job = await makeJob({
        targetCount: 1,
        batchCount: 1,
        succeeded: 0,
      });
      await makeBatch(job.jobId, 0, {
        status: 'running',
        items: [
          updateItem(1, [
            { field: 'notes', baselineValue: 'a', requestedValue: 'b' },
          ]),
        ],
        results: null,
      });
      const good = {
        operationNumber: 1,
        fieldPosition: 4,
        entityId: 'device-1',
        serialNumber: 'SN-1',
        orgUnitPath: '/Schools/A',
        field: 'notes',
        baselineValue: 'a',
        requestedValue: 'b',
        outcome: 'succeeded',
        updatedAt: '2026-12-01T12:00:00.000Z',
      };
      const attempt = (row) =>
        runtime.query(
          'SELECT cc.replace_job_detail_batch($1,$2,$3,$4,$5::jsonb) AS result',
          [job.jobId, 0, 0, 'running', JSON.stringify([row])],
        );
      for (const row of [
        { ...good, operationNumber: 2 },
        { ...good, fieldPosition: 6 },
        { ...good, outcome: 'dispatched' },
        { ...good, fieldPosition: 0 },
        { ...good, updatedAt: 'not-a-time' },
      ])
        await assert.rejects(
          () => attempt(row),
          (error) => error.code === '22023',
        );
      // A refused batch writes no item row and no load row.
      assert.equal(
        await count(
          'SELECT count(*)::int AS count FROM cc.job_detail_items WHERE job_id=$1',
          [job.jobId],
        ),
        0,
      );
      assert.equal((await loadCount(job.jobId)).count, 0);
      // The accepted row writes both.
      await attempt(good);
      assert.equal(
        await count(
          'SELECT count(*)::int AS count FROM cc.job_detail_items WHERE job_id=$1',
          [job.jobId],
        ),
        1,
      );
      assert.equal((await loadCount(job.jobId)).count, 1);
    },
  );

  await check(
    'the batch writer deletes its rows through the operation range index',
    async () => {
      // A first load inserts every row before the next batch deletes. A delete that scans the whole
      // job makes the load quadratic in the batch count, so the writer must use the primary key
      // (job_id,operation_number,field_position) as a range of the batch.
      const BATCHES_IN_FIXTURE = 40;
      const BATCH_ROWS = 500;
      const job = await makeJob({
        targetCount: BATCHES_IN_FIXTURE * BATCH_ROWS,
        batchCount: BATCHES_IN_FIXTURE,
        succeeded: BATCHES_IN_FIXTURE * BATCH_ROWS,
      });
      // The writer reads only cc.job_batches, so one staged artifact serves every batch row.
      const artifact = await stage({
        schemaVersion: 1,
        jobId: job.jobId,
        batch: 0,
        items: [
          updateItem(1, [
            { field: 'notes', baselineValue: 'a', requestedValue: 'b' },
          ]),
        ],
      });
      await admin(
        `INSERT INTO cc.job_batches(job_id,batch,first_item,item_count,input_artifact_id,
          result_artifact_id,result_version,status,succeeded,settled_at,changed_at)
          SELECT $1,b,b*$2+1,$2,$3,$3,1,'settled',$2,clock_timestamp(),clock_timestamp()
          FROM generate_series(0,$4) AS b`,
        [job.jobId, BATCH_ROWS, artifact, BATCHES_IN_FIXTURE - 1],
      );
      const rowsFor = (batch) =>
        Array.from({ length: BATCH_ROWS }, (_, offset) => {
          const number = batch * BATCH_ROWS + offset + 1;
          return {
            operationNumber: number,
            fieldPosition: 4,
            entityId: `device-${number}`,
            serialNumber: `SN-${number}`,
            orgUnitPath: '/Schools/A',
            field: 'notes',
            baselineValue: 'a',
            requestedValue: 'b',
            outcome: 'succeeded',
            reason: null,
            googleStatus: 200,
            googleReason: null,
            observedValue: 'b',
            observedAt: '2026-12-01T12:00:00.000Z',
            updatedAt: '2026-12-01T12:00:00.000Z',
            commandId: null,
            commandState: null,
            commandExpiresAt: null,
            verifiedBy: 'write-response',
            commandExecutedAt: null,
          };
        });
      for (let batch = 0; batch < BATCHES_IN_FIXTURE; batch += 1)
        await result(
          'SELECT cc.replace_job_detail_batch($1,$2,1,$3,$4::jsonb) AS result',
          [job.jobId, batch, 'settled', JSON.stringify(rowsFor(batch))],
        );
      // The delete that the writer runs, bound to the last batch of the fixture.
      const source = (
        await adminRow(
          `SELECT p.prosrc FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
            WHERE n.nspname='cc' AND p.proname='replace_job_detail_batch'`,
        )
      ).prosrc;
      const statement = source.match(
        /DELETE FROM cc\.job_detail_items[^;]*;/,
      )?.[0];
      assert.ok(statement, 'The writer holds one delete statement.');
      const last = BATCHES_IN_FIXTURE - 1;
      const bound = statement
        .replaceAll('p_job', `'${job.jobId}'::uuid`)
        .replaceAll('p_batch', String(last))
        .replaceAll('batch_row.first_item', String(last * BATCH_ROWS + 1))
        .replaceAll('batch_row.item_count', String(BATCH_ROWS));
      await admin('BEGIN');
      let plan;
      try {
        // A sequential scan would hide a predicate that the index cannot answer.
        await admin('SET LOCAL enable_seqscan=off');
        plan = (await adminRow(`EXPLAIN (ANALYZE, FORMAT JSON) ${bound}`))[
          'QUERY PLAN'
        ];
      } finally {
        await admin('ROLLBACK');
      }
      const nodes = [];
      const walk = (node) => {
        if (!node) return;
        nodes.push(node);
        for (const child of node['Plans'] ?? []) walk(child);
      };
      walk(plan[0].Plan);
      const scan = nodes.find(
        (node) =>
          node['Relation Name'] === 'job_detail_items' &&
          node['Node Type'] !== 'ModifyTable',
      );
      assert.ok(scan, 'The delete reads the detail table.');
      assert.equal(
        scan['Rows Removed by Filter'] ?? 0,
        0,
        'The delete scans no row outside the batch.',
      );
      assert.equal(scan['Actual Rows'], BATCH_ROWS);
      assert.ok(
        nodes.some((node) =>
          String(node['Index Cond'] ?? '').includes('operation_number'),
        ),
        'The operation range is an index condition.',
      );
    },
  );

  await check(
    'a deleted job takes its detail rows, load rows, and read row with it',
    async () => {
      // The detail table holds no foreign key to cc.jobs (card B6a), so this delete proves the
      // trigger that carries the cascade.
      const job = await makeJob({
        targetCount: 2,
        batchCount: 2,
        succeeded: 2,
      });
      await makeBatch(job.jobId, 0, {
        items: [
          updateItem(1, [
            { field: 'notes', baselineValue: 'a', requestedValue: 'b' },
          ]),
        ],
        results: [
          resultOf(1, 'succeeded', [{ field: 'notes', observedValue: 'b' }]),
        ],
      });
      await makeBatch(job.jobId, 1, {
        items: [
          updateItem(2, [
            { field: 'notes', baselineValue: 'a', requestedValue: 'b' },
          ]),
        ],
        results: [
          resultOf(2, 'succeeded', [{ field: 'notes', observedValue: 'b' }]),
        ],
      });
      await new JobDetailLoader({
        database: { connection: pool },
        transaction,
        storage: artifactStore,
      }).load(customer, job.jobId);
      assert.equal((await detailRows(job.jobId)).length, 2);
      assert.equal((await loadCount(job.jobId)).count, 2);
      assert.equal(
        await count(
          'SELECT count(*)::int AS count FROM cc.job_detail_reads WHERE job_id=$1',
          [job.jobId],
        ),
        1,
      );
      await admin('DELETE FROM cc.jobs WHERE job_id=$1', [job.jobId]);
      assert.equal((await detailRows(job.jobId)).length, 0);
      assert.equal((await loadCount(job.jobId)).count, 0);
      assert.equal(
        await count(
          'SELECT count(*)::int AS count FROM cc.job_detail_reads WHERE job_id=$1',
          [job.jobId],
        ),
        0,
      );
    },
  );

  await check(
    'a failed load ends a paused sibling read before the client returns to the pool',
    async () => {
      const job = await makeJob({
        status: 'running',
        finishedAt: null,
        targetCount: 2,
        batchCount: 2,
        succeeded: 0,
      });
      const batch0 = await makeBatch(job.jobId, 0, {
        items: [
          updateItem(1, [
            { field: 'notes', baselineValue: 'a', requestedValue: 'b' },
          ]),
        ],
        results: [
          resultOf(1, 'succeeded', [{ field: 'notes', observedValue: 'b' }]),
        ],
      });
      const batch1 = await makeBatch(job.jobId, 1, {
        items: [
          updateItem(2, [
            { field: 'notes', baselineValue: 'a', requestedValue: 'b' },
          ]),
        ],
        results: [
          resultOf(2, 'succeeded', [{ field: 'notes', observedValue: 'b' }]),
        ],
      });
      // The first load commits the rows and the load rows of both batches.
      await new JobDetailLoader({
        database: { connection: pool },
        transaction,
        storage: countingStorage(),
      }).load(customer, job.jobId);
      assert.equal((await detailRows(job.jobId)).length, 2);
      assert.equal((await loadCount(job.jobId)).count, 2);

      // Batch 0 keeps its version but takes another job's input file. Both batches move their
      // status, so `cc.begin_job_detail_load` answers both: batch 0 fails and batch 1 stalls.
      const foreign = await stage({
        schemaVersion: 1,
        jobId: randomUUID(),
        batch: 0,
        items: [
          updateItem(1, [
            { field: 'notes', baselineValue: 'a', requestedValue: 'b' },
          ]),
        ],
      });
      await admin(
        `UPDATE cc.job_batches SET input_artifact_id=$3,status='running',
          changed_at=clock_timestamp() WHERE job_id=$1 AND batch=$2`,
        [job.jobId, 0, foreign],
      );
      assert.notEqual(foreign, batch0.input);
      await admin(
        `UPDATE cc.job_batches SET status='running',changed_at=clock_timestamp()
          WHERE job_id=$1 AND batch=$2`,
        [job.jobId, 1],
      );
      // Batch 1 holds its input file open, as a slow artifact read does.
      const paused = new PassThrough();
      paused.on('error', () => undefined);
      paused.write(
        Buffer.from(
          JSON.stringify({
            schemaVersion: 1,
            jobId: job.jobId,
            batch: 1,
            items: [
              updateItem(2, [
                { field: 'notes', baselineValue: 'a', requestedValue: 'b' },
              ]),
            ],
          }),
          'utf8',
        ),
      );
      const reads = [];
      let pausedPid = null;
      const storage = {
        reads,
        async openReadWithin(client, artifactId) {
          reads.push(artifactId);
          if (artifactId === batch1.input) {
            pausedPid = (await client.query('SELECT pg_backend_pid() AS pid'))
              .rows[0].pid;
            return paused;
          }
          return artifactStore.openReadWithin(client, artifactId);
        },
      };
      const loader = new JobDetailLoader({
        database: { connection: pool },
        transaction,
        storage,
      });
      await assert.rejects(
        () => loader.load(customer, job.jobId),
        /does not match the batch/,
      );
      // The loader ended the paused read before its transaction returned, so the client left the
      // load with no read still able to query it.
      assert.equal(paused.destroyed, true);
      const readsAtFailure = reads.length;
      assert.ok(readsAtFailure >= 3);

      // Take the released client, as the next request would. Resume the paused file and check that
      // no artifact query runs through the client that the reborrowed transaction now owns.
      const reborrow = await pool.connect();
      try {
        assert.equal(
          (await reborrow.query('SELECT pg_backend_pid() AS pid')).rows[0].pid,
          pausedPid,
        );
        await reborrow.query('BEGIN');
        paused.end();
        await new Promise((done) => setTimeout(done, 100));
        assert.equal(reads.length, readsAtFailure);
        assert.equal((await reborrow.query('SELECT 1 AS one')).rows[0].one, 1);
        await reborrow.query('COMMIT');
      } catch (error) {
        // A late query would hold the artifact row, so the cleanup must not wait on it.
        await reborrow.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        await reborrow.release();
      }
      // The failed load rolled back: the rows and the load rows of the first load stay.
      assert.equal((await detailRows(job.jobId)).length, 2);
      assert.equal((await loadCount(job.jobId)).count, 2);
      const statuses = await admin(
        'SELECT status FROM cc.job_detail_loads WHERE job_id=$1 ORDER BY batch',
        [job.jobId],
      );
      assert.deepEqual(
        statuses.map((row) => row.status),
        ['settled', 'settled'],
      );
    },
  );

  await check(
    'the application role reads the tables and calls the functions, and another role is refused',
    async () => {
      const persistence = await admin(
        `SELECT relname,relpersistence FROM pg_class
          WHERE relnamespace='cc'::regnamespace
            AND relname IN ('job_detail_items','job_detail_loads','job_detail_reads')`,
      );
      assert.deepEqual(
        persistence
          .sort((left, right) => left.relname.localeCompare(right.relname))
          .map((row) => row.relpersistence),
        ['u', 'u', 'u'],
      );
      const grants = await admin(
        `SELECT table_name,privilege_type FROM information_schema.role_table_grants
          WHERE grantee='cc-app' AND table_name IN ('job_detail_items','job_detail_loads','job_detail_reads')
          ORDER BY table_name,privilege_type`,
      );
      assert.deepEqual(
        [...new Set(grants.map((row) => row.privilege_type))],
        ['SELECT'],
      );
      assert.equal(grants.length, 3);
      for (const signature of [
        'cc.begin_job_detail_load(text,uuid)',
        'cc.replace_job_detail_batch(uuid,integer,integer,text,jsonb)',
        'cc.finish_job_detail_load(uuid)',
        'cc.expire_job_details()',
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
      // The delete trigger answers a job delete, so no role holds EXECUTE on it.
      assert.equal(
        (
          await adminRow('SELECT has_function_privilege($1,$2,$3) AS granted', [
            'cc-app',
            'cc.delete_job_detail_rows()',
            'EXECUTE',
          ])
        ).granted,
        false,
        'The delete trigger is executable by no application role.',
      );
      // Another role holds no grant on the tables and no EXECUTE on the functions.
      const role = `cc-detail-probe-${randomUUID().slice(0, 8)}`;
      const superuser = await connect('postgres', 'cc-app');
      try {
        await superuser.query(
          `CREATE ROLE "${role}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`,
        );
        await superuser.query(
          `GRANT CONNECT ON DATABASE "cc-app" TO "${role}"`,
        );
        await superuser.query(`GRANT USAGE ON SCHEMA cc TO "${role}"`);
        assert.equal(
          (
            await adminRow(
              'SELECT has_function_privilege($1,$2,$3) AS granted',
              [role, 'cc.begin_job_detail_load(text,uuid)', 'EXECUTE'],
            )
          ).granted,
          false,
        );
        const outsider = await connect(role, 'cc-app');
        try {
          for (const [text, values] of [
            [
              'SELECT * FROM cc.begin_job_detail_load($1,$2)',
              [customer, randomUUID()],
            ],
            ['SELECT cc.finish_job_detail_load($1)', [randomUUID()]],
            ['SELECT cc.expire_job_details()', []],
            ['SELECT cc.delete_job_detail_rows()', []],
            ['SELECT count(*) FROM cc.job_detail_items', []],
          ]) {
            await assert.rejects(
              () => outsider.query(text, values),
              (error) => error.code === '42501',
            );
          }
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

  await check(
    'the first read of 100,000 items stays under the three second budget',
    async () => {
      const ITEMS = 100_000;
      const BATCH = 500;
      const BATCHES = ITEMS / BATCH;
      const job = await makeJob({
        targetCount: ITEMS,
        batchCount: BATCHES,
        succeeded: ITEMS,
      });
      const oneField = [];
      const fourFields = [];
      for (let batch = 0; batch < BATCHES; batch += 1) {
        const first = batch * BATCH + 1;
        const items = [];
        const results = [];
        const wide = [];
        for (let offset = 0; offset < BATCH; offset += 1) {
          const number = first + offset;
          items.push(
            updateItem(number, [
              { field: 'notes', baselineValue: 'old', requestedValue: 'new' },
            ]),
          );
          results.push(
            resultOf(number, 'succeeded', [
              { field: 'notes', observedValue: 'new' },
            ]),
          );
          wide.push(
            updateItem(number, [
              {
                field: 'annotatedLocation',
                baselineValue: '/A',
                requestedValue: '/B',
              },
              {
                field: 'annotatedAssetId',
                baselineValue: 'a',
                requestedValue: 'b',
              },
              {
                field: 'annotatedUser',
                baselineValue: 'c',
                requestedValue: 'd',
              },
              { field: 'notes', baselineValue: 'old', requestedValue: 'new' },
            ]),
          );
        }
        oneField.push(
          await stage({ schemaVersion: 1, jobId: job.jobId, batch, items }),
        );
        fourFields.push(
          await stage({
            schemaVersion: 1,
            jobId: job.jobId,
            batch,
            items: wide,
          }),
        );
        const version = await stage({
          schemaVersion: 1,
          jobId: job.jobId,
          batch,
          attemptId: randomUUID(),
          version: 1,
          sending: [],
          items: results,
        });
        await admin(
          `INSERT INTO cc.job_batches(job_id,batch,first_item,item_count,input_artifact_id,
          result_artifact_id,result_version,status,succeeded,settled_at,changed_at)
          VALUES($1,$2,$3,$4,$5,$6,1,'settled',$4,$7,$7)`,
          [
            job.jobId,
            batch,
            first,
            BATCH,
            oneField[batch],
            version,
            new Date('2026-12-01T12:00:00.000Z'),
          ],
        );
      }
      const reader = session(requester, [['jobs:read', district]]);
      const clear = async () => {
        // The acceptance reads each run from an empty table, so the table holds no row and no dead
        // tuple of an earlier run. A delete leaves the storage of the rows behind.
        await admin('TRUNCATE cc.job_detail_items, cc.job_detail_loads');
      };
      // One run prints the time of each load stage.
      await clear();
      const staged = await new JobDetailLoader({
        database: { connection: pool },
        transaction,
        storage: artifactStore,
      }).load(customer, job.jobId);
      process.stderr.write(
        `job detail stages begin=${staged.timings.beginMs.toFixed(1)} read=${staged.timings.readMs.toFixed(1)} write=${staged.timings.writeMs.toFixed(1)} finish=${staged.timings.finishMs.toFixed(1)} total=${staged.timings.totalMs.toFixed(1)}\n`,
      );
      const timings = [];
      for (let run = 0; run < 20; run += 1) {
        await clear();
        const reads = readsWith(artifactStore);
        const started = performance.now();
        const answer = await reads.detail(reader, customer, job.display);
        const elapsed = performance.now() - started;
        timings.push(elapsed);
        // The run order shows a slow tail that the sorted list hides.
        process.stderr.write(
          `job detail run ${run + 1} ${elapsed.toFixed(1)}ms at ${new Date().toISOString()}\n`,
        );
        assert.equal(answer.progress.total, ITEMS);
        assert.equal(
          await count(
            'SELECT count(*)::int AS count FROM cc.job_detail_items WHERE job_id=$1',
            [job.jobId],
          ),
          ITEMS,
        );
      }
      const runOrder = [...timings];
      timings.sort((left, right) => left - right);
      const stats = await adminRow(
        `SELECT autovacuum_count, autoanalyze_count, last_autovacuum, last_autoanalyze
          FROM pg_stat_user_tables WHERE schemaname='cc' AND relname='job_detail_items'`,
      );
      process.stderr.write(
        `job detail runs in run order ${runOrder.map((value) => value.toFixed(0)).join(',')}\n`,
      );
      process.stderr.write(
        `job detail runs sorted ${timings.map((value) => value.toFixed(0)).join(',')} autovacuum=${stats.autovacuum_count} autoanalyze=${stats.autoanalyze_count} last_autovacuum=${stats.last_autovacuum?.toISOString?.() ?? stats.last_autovacuum} last_autoanalyze=${stats.last_autoanalyze?.toISOString?.() ?? stats.last_autoanalyze}\n`,
      );
      const p50 = timings[Math.ceil(0.5 * timings.length) - 1];
      const p95 = timings[Math.ceil(0.95 * timings.length) - 1];
      process.stderr.write(
        `job detail first load 100000 items p50=${p50.toFixed(1)}ms p95=${p95.toFixed(1)}ms\n`,
      );
      assert.ok(
        p95 <= 3_000,
        `The first read of 100,000 items answered p50=${p50.toFixed(1)}ms p95=${p95.toFixed(1)}ms, above the 3,000 ms budget.`,
      );
      // Section 10.3 keeps the plan it had with the full attention index (card B6a). Each statement
      // is the read of `job-detail-reads.ts`, with the job of this fixture. One failed row gives
      // the attention index an entry to answer. The comparison builds the full index inside a
      // transaction that rolls back, so the two plans differ only by the index predicate.
      await admin(
        "UPDATE cc.job_detail_items SET outcome='failed',reason='policy' WHERE job_id=$1 AND operation_number=1",
        [job.jobId],
      );
      const scansOf = (plan) => {
        const nodes = [];
        const walk = (node) => {
          if (!node) return;
          nodes.push(node);
          for (const child of node['Plans'] ?? []) walk(child);
        };
        walk(plan.Plan);
        return nodes.filter(
          (node) => node['Relation Name'] === 'job_detail_items',
        );
      };
      const page = `SELECT d.operation_number,d.field_position,d.entity_id,d.serial_number,
        d.outcome,d.updated_at,u.action
        FROM cc.job_detail_items d
        JOIN cc.jobs j ON j.job_id=d.job_id
        LEFT JOIN cc.device_update_jobs u ON u.job_id=d.job_id
        WHERE j.customer_id=$3 AND j.display_id=$4 AND cc.job_visible($1,$2,$3,j.requested_by)
          AND ($5::boolean IS NOT TRUE OR d.outcome IN ('failed','unknown','expired'))
          AND ($6::int[] IS NULL OR d.operation_number=ANY($6::int[]))
          AND ($7::int IS NULL OR (d.operation_number,d.field_position)>($7::int,$8::int))
        ORDER BY d.operation_number,d.field_position LIMIT $9`;
      const samples = `SELECT s.operation_number,s.updated_at
        FROM (SELECT DISTINCT ON (i.operation_number) i.operation_number,i.field_position,
            i.updated_at FROM cc.job_detail_items i
          WHERE i.job_id=$1 AND i.outcome=$2
          ORDER BY i.operation_number,i.field_position) s
        ORDER BY s.updated_at DESC,s.operation_number ASC LIMIT 3`;
      const pagePlans = {
        'operations page': [
          page,
          [requester, 1, customer, job.display, false, null, null, null, 101],
        ],
        'operations page attention': [
          page,
          [requester, 1, customer, job.display, true, null, null, null, 1001],
        ],
        'latest activity samples': [samples, [job.jobId, 'failed']],
        'import report line': [
          `SELECT i.outcome FROM cc.job_detail_items i
            WHERE i.job_id=$1 AND i.operation_number=$2
            ORDER BY i.field_position LIMIT 1`,
          [job.jobId, 1],
        ],
      };
      const plansOf = async (fullIndex) => {
        await admin('BEGIN');
        try {
          if (fullIndex) {
            await admin('DROP INDEX cc.job_detail_items_attention');
            await admin(
              `CREATE INDEX job_detail_items_attention ON cc.job_detail_items(job_id,outcome,
                updated_at DESC,operation_number,field_position)`,
            );
          }
          await admin('ANALYZE cc.job_detail_items');
          const plans = {};
          for (const [name, [text, values]] of Object.entries(pagePlans))
            plans[name] = (
              await admin(`EXPLAIN (ANALYZE, FORMAT JSON) ${text}`, values)
            )[0]['QUERY PLAN'][0];
          return plans;
        } finally {
          await admin('ROLLBACK');
        }
      };
      const access = (plan) =>
        scansOf(plan).map((node) =>
          node['Node Type'] === 'Seq Scan'
            ? 'seq'
            : `index:${node['Index Name'] ?? ''}`,
        );
      const partialPlans = await plansOf(false);
      const fullPlans = await plansOf(true);
      for (const name of Object.keys(pagePlans)) {
        const scans = scansOf(partialPlans[name]);
        assert.ok(scans.length > 0, `${name} reads the detail table.`);
        assert.deepEqual(
          access(partialPlans[name]),
          access(fullPlans[name]),
          `${name} keeps the plan it had with the full attention index.`,
        );
        if (
          name === 'operations page attention' ||
          name === 'latest activity samples'
        ) {
          assert.ok(
            scans.some(
              (node) => node['Index Name'] === 'job_detail_items_attention',
            ),
            `${name} reads the attention index.`,
          );
          for (const node of scans)
            assert.notEqual(
              node['Node Type'],
              'Seq Scan',
              `${name} keeps an index plan at 100,000 items.`,
            );
        }
      }
      // One run of four changed fields per item, for the record. It asserts no budget.
      for (let batch = 0; batch < BATCHES; batch += 1)
        await admin(
          'UPDATE cc.job_batches SET input_artifact_id=$3 WHERE job_id=$1 AND batch=$2',
          [job.jobId, batch, fourFields[batch]],
        );
      await clear();
      const wideStarted = performance.now();
      await readsWith(artifactStore).detail(reader, customer, job.display);
      process.stderr.write(
        `job detail first load 100000 items with four fields total=${(performance.now() - wideStarted).toFixed(1)}ms\n`,
      );
      assert.equal(
        await count(
          'SELECT count(*)::int AS count FROM cc.job_detail_items WHERE job_id=$1',
          [job.jobId],
        ),
        ITEMS * 4,
      );
    },
  );

  await artifactStore.close().catch(() => undefined);
  for (const client of poolClients) await close(client).catch(() => undefined);
  await rm(root, { recursive: true, force: true }).catch(() => undefined);
  if (wasActive !== true)
    await migrator
      .query('UPDATE cc.google_connection SET active=$1', [wasActive])
      .catch(() => undefined);
  if (failures.length > 0)
    throw new Error(`The job detail checks failed: ${failures.join('; ')}`);
  return results;
}
