import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  batchResultsPath,
  createJobFileStore,
  jobConfigPath,
  resultsPath,
} from '@campus/job-files';
import {
  jobDetailSchema,
  jobOperationIdSchema,
  jobOperationSchema,
} from '@campus/application-contracts';
import { clearJobs } from './job-cleanup.mjs';

/**
 * The item load of a new-model job (job execution design sections 9, 10, and 14 slice 10b, rule
 * J17). The batch files stay the record: this suite loads them into the temporary J17 table through
 * the two new functions, then reads the rows as the runtime role.
 *
 * Guards of the card, each with one check:
 * G2  a terminal execution loads results.json, and each outcome takes its code
 * G3  the operation number is the jobConfig position across a batch boundary, and a two-field item
 *     answers two rows at their contract positions
 * G6  a repeat read of one state reads no file, and one changed batch reads alone
 * G7  a second execution of one job replaces every row of the first
 * G10 the cursor, the page size, the extra row, the attention filter, and the numbers filter
 * G13 the runtime role executes both functions and holds no privilege on the load table
 * G14 the replace function refuses every bound with 22023 and writes nothing
 * G15 the expiry pass removes the items, both load tables, and the read row
 * G16 two loads of one job at the same time load each batch once
 */
export async function qualifyJobExecutionDetail({
  runtime,
  migrator,
  connect,
  close,
  issuer,
}) {
  const workspace = resolve(import.meta.dirname, '../..');
  const loadModule = (path) =>
    import(pathToFileURL(resolve(workspace, path)).href);
  const [connection] = (
    await migrator.query(
      'SELECT customer_id,active,generation FROM cc.google_connection',
    )
  ).rows;
  const customer = connection.customer_id;
  const wasActive = connection.active;
  if (wasActive !== true)
    await migrator.query('UPDATE cc.google_connection SET active=true');
  const results = [];
  const failures = [];
  const jobs = [];
  const principals = [];
  const roots = [];
  const devices = new Set();
  const maxBytes = 64 * 1024 * 1024;
  const steps = ['updateApiData', 'verifyApiData'];
  const admin = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows);
  const adminRow = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows[0]);
  const runtimeRow = (text, values = []) =>
    runtime.query(text, values).then((answer) => answer.rows[0]);
  const call = (text, values = []) =>
    runtimeRow(text, values).then((row) => row.result);
  const count = async (text, values = []) =>
    Number((await adminRow(text, values)).count);
  const rejectCode = (promise, code) =>
    assert.rejects(promise, (error) => {
      assert.equal(
        error.code,
        code,
        `expected SQLSTATE ${code}, got ${error.code}: ${error.message}`,
      );
      return true;
    });
  const check = async (name, body) => {
    try {
      await body();
      results.push(`${name}: pass`);
    } catch (error) {
      failures.push(name);
      results.push(
        `${name}: FAIL ${error.code ? `${error.code} ` : ''}${error.message}`,
      );
    }
    await clean();
    process.stderr.write(`check ${results.at(-1)}\n`);
  };

  const makePrincipal = async (label) => {
    const id = randomUUID();
    await admin(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
      [
        id,
        issuer ?? 'https://jobs-execution-detail.example.test',
        id,
        `Detail ${label}`,
      ],
    );
    principals.push(id);
    return id;
  };
  const actor = await makePrincipal('actor');
  const actorVersion = Number(
    (
      await adminRow(
        'SELECT permission_version FROM cc.application_principals WHERE id=$1',
        [actor],
      )
    ).permission_version,
  );
  const session = { identity: { id: actor, permissionVersion: actorVersion } };

  // The five devices of the suite, plus one config item that names no device row (Ruling 5).
  for (let index = 1; index <= 5; index += 1) {
    const deviceId = `device-${index}`;
    await admin(
      `INSERT INTO cc.devices(customer_id,device_id,serial_number,org_unit_path,last_entity_sync)
       VALUES($1,$2,$3,$4,clock_timestamp()) ON CONFLICT DO NOTHING`,
      [customer, deviceId, `SN-000${index}`, '/Schools/A'],
    );
    devices.add(deviceId);
  }
  // A move and rename after the confirm: the loaded item rows must keep the recorded values.
  await admin(
    `UPDATE cc.devices SET serial_number='SN-CURRENT', org_unit_path='/Schools/Current'
      WHERE customer_id=$1 AND device_id=ANY($2::text[])`,
    [customer, [...devices]],
  );

  let display = 910;
  const workflowOf = (type) =>
    type === 'deviceStatus'
      ? 'device_status'
      : type === 'deviceCommand'
        ? 'device_command'
        : 'device_update';
  const makeJob = async ({
    type = 'deviceUpdate',
    action = 'annotated-location',
    kind = 'device-update',
    target = 5,
    batchSize = 2,
    requester = actor,
  } = {}) => {
    const jobId = randomUUID();
    display += 1;
    const prefix =
      type === 'deviceStatus'
        ? 'STS'
        : type === 'deviceCommand'
          ? 'CMD'
          : 'UPD';
    const displayId = `${prefix}-${display}`;
    await admin(
      `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,requested_by,
        generation,target_count,batch_size,type,workflow,config_path,action,correlation_id)
       VALUES($1,$2,$3,$4,'devices','accepted',$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        jobId,
        displayId,
        customer,
        kind,
        requester,
        connection.generation,
        target,
        batchSize,
        type,
        workflowOf(type),
        `${jobId}/jobConfig.json`,
        action,
        randomUUID(),
      ],
    );
    jobs.push(jobId);
    return { jobId, displayId };
  };

  /** One execution row. A terminal row carries its finish time and its counts. */
  const makeExecution = async (
    jobId,
    {
      number = 1,
      status = 'running',
      success = 0,
      failure = 0,
      skipped = 0,
    } = {},
  ) => {
    const executionId = randomUUID();
    const terminal = [
      'completed',
      'completed-with-errors',
      'failed',
      'needs-review',
      'cancelled',
    ].includes(status);
    await admin(
      `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,
        status,folder_path,started_at,finished_at,success_count,failure_count,skipped_count,
        run_subject)
       VALUES($1,$2,$3,'start',$4,$5,$6,clock_timestamp(),
         CASE WHEN $7 THEN clock_timestamp() END,$8,$9,$10,(SELECT requested_by FROM cc.jobs WHERE job_id=$2))`,
      [
        executionId,
        jobId,
        number,
        randomUUID(),
        status,
        `${jobId}/${executionId}`,
        terminal,
        success,
        failure,
        skipped,
      ],
    );
    return executionId;
  };
  const makeStep = (executionId, step, position, batchCount) =>
    admin(
      `INSERT INTO cc.job_execution_steps(execution_id,step_name,position,status,batch_count,
        batches_done,started_at)
       VALUES($1,$2,$3,'running',$4,0,clock_timestamp())`,
      [executionId, step, position, batchCount],
    );
  const makeBatch = (executionId, step, batch, attempt, itemCount) =>
    admin(
      `INSERT INTO cc.job_execution_batches(execution_id,step_name,batch,status,attempt,
        item_count,started_at)
       VALUES($1,$2,$3,'running',$4,$5,clock_timestamp())`,
      [executionId, step, batch, attempt, itemCount],
    );

  /** One load transaction on the runtime role, as `DatabaseService.transaction` runs one. */
  const transaction = async (run) => {
    const client = await connect('cc-app', 'cc-app');
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL statement_timeout=5000');
      const answer = await run({
        query: (text, values) => client.query(text, values),
      });
      await client.query('COMMIT');
      return answer;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      await close(client);
    }
  };

  const snapshotTransaction = async (run) => {
    const client = await connect('cc-app', 'cc-app');
    try {
      await client.query('BEGIN');
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      const answer = await run({
        query: (text, values) => client.query(text, values),
      });
      await client.query('COMMIT');
      return answer;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      await close(client);
    }
  };

  const [Loader, Reads] = await Promise.all([
    loadModule('api/src/app/jobs/job-execution-items.ts'),
    loadModule('api/src/app/jobs/job-execution-item-reads.ts'),
  ]);

  /** One temporary job root with its store and a loader over it. */
  const makeRoot = async () => {
    const root = await mkdtemp(join(tmpdir(), 'cc-10b-detail-'));
    await chmod(root, 0o700);
    roots.push(root);
    const store = await createJobFileStore({ location: root });
    return { root, store };
  };
  const makeLoader = ({ store, root, reads }) =>
    new Loader.JobExecutionItemLoader({
      transaction,
      location: root,
      store: async () => store,
      ...(reads === undefined ? {} : { reads }),
    });

  /** A base detail answer, as the slice 10a read builds it. The J17 readers replace the counts. */
  const baseDetail = (displayId, action, total) =>
    jobDetailSchema.parse({
      jobId: jobs.at(-1),
      displayId,
      revision: 4,
      action,
      status: 'completed-with-errors',
      entityType: 'device',
      scope: { kind: 'devices', deviceCount: total },
      requestedBy: { id: actor, displayName: 'Detail actor' },
      createdAt: clockText(),
      startedAt: clockText(),
      finishedAt: clockText(),
      progress: {
        total,
        succeeded: 0,
        failed: 0,
        unknown: 0,
        skipped: 0,
        expired: 0,
        cancelled: 0,
        pending: total,
      },
      phase: null,
      exportSummary: null,
      importSummary: null,
      failure: null,
      cancelRequest: null,
      confirmedBy: null,
      previewDisplayId: null,
      changes: null,
      commandType: null,
      statusAction: null,
      deprovisionReason: null,
      targetOrgUnitPaths: null,
      canCancel: false,
      exportFile: null,
      importSource: null,
      plan: null,
      importDisplayId: null,
      planJobs: null,
      executionCounts: null,
      correlationId: randomUUID(),
      latestActivity: {
        at: clockText(),
        failed: { count: 0, operations: [] },
        unknown: { count: 0, operations: [] },
      },
    });
  function clockText() {
    return new Date().toISOString();
  }
  const makeReads = ({ loader, base, refresh, hooks = {} }) => {
    const refreshPort =
      refresh === undefined
        ? {
            request: async () => {
              throw new Error('This check reads only.');
            },
          }
        : typeof refresh === 'function'
          ? { request: refresh }
          : refresh;
    let firstLoad = true;
    let firstDetail = true;
    const wrappedLoader = hooks.afterLoad
      ? {
          load: async (...args) => {
            const answer = await loader.load(...args);
            if (firstLoad) {
              firstLoad = false;
              await hooks.afterLoad();
            }
            return answer;
          },
        }
      : loader;
    return new Reads.JobExecutionItemReads({
      database: {
        connection: { query: (text, values) => runtime.query(text, values) },
      },
      jobs: {
        detail: async (...args) => {
          if (hooks.beforeDetail && firstDetail) {
            firstDetail = false;
            await hooks.beforeDetail();
          }
          return typeof base === 'function' ? base(...args) : base;
        },
      },
      loader: wrappedLoader,
      refresh: refreshPort,
      transaction: snapshotTransaction,
    });
  };

  const updateConfig = (jobId, overrides = {}) => ({
    type: 'deviceUpdate',
    createdBy: actor,
    createdOn: clockText(),
    options: {},
    data: {
      devices: [
        {
          'device-1': { annotatedLocation: { before: '/A', requested: '/B' } },
        },
        { 'device-2': { notes: { before: 'old', requested: 'new' } } },
        {
          'device-3': {
            notes: { before: 'p', requested: 'q' },
            annotatedLocation: { before: '/A', requested: '/C' },
          },
        },
        {
          'device-4': { annotatedLocation: { before: '/A', requested: '/D' } },
        },
        {
          'device-5': { annotatedLocation: { before: '/A', requested: '/E' } },
        },
        {
          'device-missing': {
            annotatedLocation: { before: '/A', requested: '/F' },
          },
        },
      ],
      recorded: {
        ...Object.fromEntries(
          [1, 2, 3, 4, 5].map((index) => [
            `device-${index}`,
            { serialNumber: `SN-000${index}`, orgUnitPath: '/Schools/A' },
          ]),
        ),
      },
    },
    jobId,
    customerId: customer,
    batchSize: 2,
    correlationId: randomUUID(),
    ...overrides,
  });

  async function clean() {
    for (const jobId of jobs.splice(0))
      await clearJobs(admin, 'job_id=$1', [jobId]).catch(() => undefined);
    for (const root of roots.splice(0))
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }

  try {
    // -----------------------------------------------------------------------------------------
    // G13: the grants and the customer fence.
    // -----------------------------------------------------------------------------------------
    await check(
      'G13: the runtime role executes both new functions and holds no privilege on the load table',
      async () => {
        assert.equal(
          (
            await adminRow(
              `SELECT count(*)::int AS count FROM pg_proc
                WHERE pronamespace='cc'::regnamespace
                  AND proname='replace_execution_detail_batch'`,
            )
          ).count,
          1,
          'replace_execution_detail_batch has one signature after every migration',
        );
        for (const signature of [
          'cc.begin_execution_detail_load(text,uuid,text[])',
          'cc.replace_execution_detail_batch(uuid,uuid,integer,text,jsonb)',
        ]) {
          assert.equal(
            (
              await adminRow(
                'SELECT has_function_privilege($1,$2,$3) AS granted',
                ['cc-app', signature, 'EXECUTE'],
              )
            ).granted,
            true,
            `${signature} is executable by the runtime role`,
          );
          const acl = await adminRow(
            `SELECT COALESCE(bool_or(a.grantee=0),false) AS public_grant
              FROM pg_proc p LEFT JOIN aclexplode(p.proacl) a ON true
              WHERE p.oid=to_regprocedure($1)`,
            [signature],
          );
          assert.equal(acl.public_grant, false, `${signature} grants PUBLIC`);
        }
        // The one new table stays private. The loader reaches it through the functions only.
        for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'DELETE'])
          assert.equal(
            (
              await adminRow(
                'SELECT has_table_privilege($1,$2,$3) AS granted',
                ['cc-app', 'cc.job_execution_detail_loads', privilege],
              )
            ).granted,
            false,
            `the runtime role holds ${privilege} on the load table`,
          );
        await rejectCode(
          runtime.query('SELECT count(*) FROM cc.job_execution_detail_loads'),
          '42501',
        );
        const acl = await adminRow(
          `SELECT COALESCE(bool_or(a.grantee=0),false) AS public_grant
            FROM pg_class c LEFT JOIN aclexplode(c.relacl) a ON true
            WHERE c.oid='cc.job_execution_detail_loads'::regclass`,
        );
        assert.equal(acl.public_grant, false, 'the load table grants PUBLIC');

        // A job of another customer is refused with 42501, and a null argument with 22023.
        const { jobId } = await makeJob();
        await rejectCode(
          runtime.query(
            'SELECT * FROM cc.begin_execution_detail_load($1,$2,$3::text[])',
            ['C0othercustomer', jobId, steps],
          ),
          '42501',
        );
        await rejectCode(
          runtime.query(
            'SELECT * FROM cc.begin_execution_detail_load(NULL,NULL,NULL)',
          ),
          '22023',
        );
      },
    );

    // -----------------------------------------------------------------------------------------
    // G14: the bounds of the replace function.
    // -----------------------------------------------------------------------------------------
    await check(
      'G14: the replace function refuses an old execution, an outer batch, a row outside the batch, and more than 5,000 rows with 22023',
      async () => {
        const { jobId } = await makeJob();
        const executionId = await makeExecution(jobId);
        await makeStep(executionId, 'updateApiData', 0, 3);
        const begin = (
          await runtime.query(
            'SELECT * FROM cc.begin_execution_detail_load($1,$2,$3::text[])',
            [customer, jobId, steps],
          )
        ).rows;
        assert.equal(begin.length, 3);
        const row = (operationNumber) =>
          JSON.stringify([
            {
              operationNumber,
              fieldPosition: 1,
              entityId: 'device-1',
              serialNumber: 'SN-ROW-1',
              orgUnitPath: '/Schools/Row',
              field: 'annotatedLocation',
              baselineValue: '/A',
              requestedValue: '/B',
              outcome: 'succeeded',
              reason: null,
              googleStatus: null,
              googleReason: null,
              observedValue: '/B',
              observedAt: null,
              updatedAt: new Date().toISOString(),
              commandId: null,
              commandState: null,
              commandExpiresAt: null,
              verifiedBy: 'read-back',
              commandExecutedAt: null,
            },
          ]);
        const replace = (execution, batch, rows) =>
          runtime.query(
            'SELECT cc.replace_execution_detail_batch($1,$2,$3,$4,$5::jsonb) AS result',
            [jobId, execution, batch, begin[0].state, rows],
          );
        // Another execution is not the latest one.
        await rejectCode(replace(randomUUID(), 0, row(1)), '22023');
        // Batch 3 lies outside the count of 3.
        await rejectCode(replace(executionId, 3, row(1)), '22023');
        // A row outside the operation range of batch 0.
        await rejectCode(replace(executionId, 0, row(99)), '22023');
        // More than 5,000 rows.
        await rejectCode(
          replace(
            executionId,
            0,
            JSON.stringify(
              Array.from({ length: 5_001 }, () => JSON.parse(row(1))[0]),
            ),
          ),
          '22023',
        );
        // Nothing of a refusal reached the table.
        assert.equal(
          await count(
            'SELECT count(*) AS count FROM cc.job_detail_items WHERE job_id=$1',
            [jobId],
          ),
          0,
        );
        assert.equal(
          await count(
            'SELECT count(*) AS count FROM cc.job_execution_detail_loads WHERE job_id=$1',
            [jobId],
          ),
          0,
        );
        // The valid call writes the rows and the load row.
        await replace(executionId, 0, row(1));
        assert.equal(
          await count(
            'SELECT count(*) AS count FROM cc.job_detail_items WHERE job_id=$1',
            [jobId],
          ),
          1,
        );
        assert.equal(
          await count(
            'SELECT count(*) AS count FROM cc.job_execution_detail_loads WHERE job_id=$1 AND batch=0',
            [jobId],
          ),
          1,
        );
        const written = await adminRow(
          `SELECT serial_number,org_unit_path FROM cc.job_detail_items
              WHERE job_id=$1 AND operation_number=1`,
          [jobId],
        );
        assert.deepEqual(written, {
          serial_number: 'SN-ROW-1',
          org_unit_path: '/Schools/Row',
        });
      },
    );

    // -----------------------------------------------------------------------------------------
    // G7: a second execution replaces every row of the first.
    // -----------------------------------------------------------------------------------------
    await check(
      'G7: a second execution of one job replaces every row of the first',
      async () => {
        const { jobId } = await makeJob();
        const first = await makeExecution(jobId, { number: 1 });
        await makeStep(first, 'updateApiData', 0, 3);
        const beginFirst = (
          await runtime.query(
            'SELECT * FROM cc.begin_execution_detail_load($1,$2,$3::text[])',
            [customer, jobId, steps],
          )
        ).rows;
        assert.equal(beginFirst.length, 3);
        assert.deepEqual(
          beginFirst.map((row) => row.batch),
          [0, 1, 2],
        );
        const rowsOf = (operations) =>
          JSON.stringify(
            operations.map((operationNumber) => ({
              operationNumber,
              fieldPosition: 1,
              entityId: `device-${operationNumber}`,
              field: 'annotatedLocation',
              baselineValue: '/A',
              requestedValue: '/B',
              outcome: 'succeeded',
              reason: null,
              googleStatus: null,
              googleReason: null,
              observedValue: '/B',
              observedAt: null,
              updatedAt: new Date().toISOString(),
              commandId: null,
              commandState: null,
              commandExpiresAt: null,
              verifiedBy: 'read-back',
              commandExecutedAt: null,
            })),
          );
        await runtime.query(
          'SELECT cc.replace_execution_detail_batch($1,$2,$3,$4,$5::jsonb) AS result',
          [jobId, first, 0, 'final', rowsOf([1, 2])],
        );
        assert.equal(
          await count(
            'SELECT count(*) AS count FROM cc.job_detail_items WHERE job_id=$1',
            [jobId],
          ),
          2,
        );
        const second = await makeExecution(jobId, { number: 2 });
        const beginSecond = (
          await runtime.query(
            'SELECT * FROM cc.begin_execution_detail_load($1,$2,$3::text[])',
            [customer, jobId, steps],
          )
        ).rows;
        // A newer execution clears the rows and the load rows of the older one before it answers.
        assert.equal(beginSecond.length, 3);
        for (const row of beginSecond) assert.equal(row.execution_id, second);
        assert.equal(
          await count(
            'SELECT count(*) AS count FROM cc.job_detail_items WHERE job_id=$1',
            [jobId],
          ),
          0,
        );
        assert.equal(
          await count(
            'SELECT count(*) AS count FROM cc.job_execution_detail_loads WHERE job_id=$1 AND execution_id<>$2',
            [jobId, second],
          ),
          0,
        );
      },
    );

    // -----------------------------------------------------------------------------------------
    // G6: the state key reads a repeat state from no file and one changed batch alone.
    // -----------------------------------------------------------------------------------------
    await check(
      'G6: a repeat read of one state reads no file, and one changed batch reads alone',
      async () => {
        const { jobId, displayId } = await makeJob();
        const executionId = await makeExecution(jobId);
        await makeStep(executionId, 'updateApiData', 0, 3);
        for (const batch of [0, 1, 2])
          await makeBatch(
            executionId,
            'updateApiData',
            batch,
            3,
            batch === 2 ? 1 : 2,
          );
        const { root, store } = await makeRoot();
        await store.writeJson(
          jobConfigPath(jobId),
          updateConfig(jobId),
          maxBytes,
        );
        for (const batch of [0, 1, 2]) {
          const items = batch === 2 ? [5] : [batch * 2 + 1, batch * 2 + 2];
          await store.writeJson(
            batchResultsPath(jobId, executionId, 'updateApiData', batch),
            {
              success: items.map((operation) => ({
                [`device-${operation}`]:
                  operation === 2
                    ? { notes: 'q', observedAt: clockText() }
                    : operation === 3
                      ? {
                          notes: 'q',
                          annotatedLocation: '/B',
                          observedAt: clockText(),
                        }
                      : { annotatedLocation: '/B', observedAt: clockText() },
              })),
              failure: [],
            },
            maxBytes,
          );
        }
        const reads = [];
        const spy = {
          async readJson(path, cap) {
            reads.push(path);
            return store.readJson(path, cap);
          },
        };
        const loader = makeLoader({ store: spy, root });
        const job = {
          job_id: jobId,
          type: 'deviceUpdate',
          action: 'annotated-location',
        };
        const first = await loader.load(customer, job);
        assert.equal(first.batches, 3);
        // Item 3 holds two fields, so the five loaded items answer six rows.
        assert.equal(first.rows, 6);
        // One jobConfig read, then the verify probe and the update file of each changed batch.
        assert.deepEqual(reads, [
          jobConfigPath(jobId),
          batchResultsPath(jobId, executionId, 'verifyApiData', 0),
          batchResultsPath(jobId, executionId, 'updateApiData', 0),
          batchResultsPath(jobId, executionId, 'verifyApiData', 1),
          batchResultsPath(jobId, executionId, 'updateApiData', 1),
          batchResultsPath(jobId, executionId, 'verifyApiData', 2),
          batchResultsPath(jobId, executionId, 'updateApiData', 2),
        ]);
        const second = await loader.load(customer, job);
        assert.equal(second.batches, 0);
        assert.equal(reads.length, 7);
        // One changed batch reloads alone.
        await admin(
          `UPDATE cc.job_execution_batches SET attempt=4
            WHERE execution_id=$1 AND step_name='updateApiData' AND batch=1`,
          [executionId],
        );
        const third = await loader.load(customer, job);
        assert.equal(third.batches, 1);
        assert.deepEqual(reads.slice(7), [
          jobConfigPath(jobId),
          batchResultsPath(jobId, executionId, 'verifyApiData', 1),
          batchResultsPath(jobId, executionId, 'updateApiData', 1),
        ]);
        const state = (
          await adminRow(
            'SELECT state FROM cc.job_execution_detail_loads WHERE job_id=$1 AND batch=1',
            [jobId],
          )
        ).state;
        assert.equal(
          state,
          'running|updateApiData=4:running,verifyApiData=-:-',
        );
        // The operations read answers the loaded rows of the job of this test.
        const base = baseDetail(displayId, 'update-device-annotations', 5);
        const readsApi = makeReads({ loader, base });
        const page = await readsApi.operations(session, customer, displayId);
        assert.equal(page.operations.length, 6);
      },
    );

    // -----------------------------------------------------------------------------------------
    // R1: same-attempt batch completion invalidates a warm cache.
    // -----------------------------------------------------------------------------------------
    await check(
      'R1: finishing a running batch on the same attempt reloads only that batch',
      async () => {
        const { jobId } = await makeJob({ target: 2, batchSize: 1 });
        const executionId = await makeExecution(jobId, { number: 1 });
        await makeStep(executionId, 'updateApiData', 0, 2);
        await makeStep(executionId, 'verifyApiData', 1, 2);
        for (const step of ['updateApiData', 'verifyApiData'])
          for (const batch of [0, 1])
            await makeBatch(executionId, step, batch, 0, 1);
        const { root, store } = await makeRoot();
        await store.writeJson(
          jobConfigPath(jobId),
          updateConfig(jobId),
          maxBytes,
        );
        const reads = [];
        const spy = {
          async readJson(path, cap) {
            reads.push(path);
            return store.readJson(path, cap);
          },
        };
        const loader = makeLoader({ store: spy, root });
        const job = {
          job_id: jobId,
          type: 'deviceUpdate',
          action: 'annotated-location',
        };
        const first = await loader.load(customer, job);
        assert.equal(first.batches, 2);
        assert.deepEqual(
          (
            await admin(
              'SELECT DISTINCT outcome FROM cc.job_detail_items WHERE job_id=$1',
              [jobId],
            )
          ).map((row) => row.outcome),
          ['pending'],
        );
        const statesBefore = await admin(
          'SELECT batch,state FROM cc.job_execution_detail_loads WHERE job_id=$1 ORDER BY batch',
          [jobId],
        );
        assert.deepEqual(
          statesBefore.map((row) => row.state),
          [
            'running|updateApiData=0:running,verifyApiData=0:running',
            'running|updateApiData=0:running,verifyApiData=0:running',
          ],
        );
        await store.writeJson(
          batchResultsPath(jobId, executionId, 'verifyApiData', 0),
          {
            success: [
              {
                'device-1': {
                  annotatedLocation: '/B',
                  observedAt: clockText(),
                },
              },
            ],
            failure: [],
          },
          maxBytes,
        );
        const finish = await runtimeRow(
          `SELECT cc.finish_job_execution_batch($1,$2,'verifyApiData',0,0,'succeeded',1,0) AS result`,
          [customer, executionId],
        );
        assert.equal(finish.result.outcome, 'succeeded');
        const changed = await adminRow(
          `SELECT attempt,status FROM cc.job_execution_batches
            WHERE execution_id=$1 AND step_name='verifyApiData' AND batch=0`,
          [executionId],
        );
        assert.deepEqual([changed.attempt, changed.status], [0, 'succeeded']);
        reads.length = 0;
        const second = await loader.load(customer, job);
        assert.equal(second.batches, 1);
        assert.deepEqual(reads, [
          jobConfigPath(jobId),
          batchResultsPath(jobId, executionId, 'verifyApiData', 0),
        ]);
        assert.deepEqual(
          (
            await admin(
              `SELECT operation_number,outcome,observed_value FROM cc.job_detail_items
                WHERE job_id=$1 ORDER BY operation_number`,
              [jobId],
            )
          ).map((row) => [
            row.operation_number,
            row.outcome,
            row.observed_value,
          ]),
          [
            [1, 'succeeded', '/B'],
            [2, 'pending', null],
          ],
        );
        const statesAfter = await admin(
          'SELECT batch,state FROM cc.job_execution_detail_loads WHERE job_id=$1 ORDER BY batch',
          [jobId],
        );
        assert.equal(
          statesAfter[0].state,
          'running|updateApiData=0:running,verifyApiData=0:succeeded',
        );
        assert.equal(
          statesAfter[1].state,
          statesBefore[1].state,
          'the unchanged sibling keeps its load state',
        );
        reads.length = 0;
        const third = await loader.load(customer, job);
        assert.equal(third.batches, 0);
        assert.deepEqual(
          reads,
          [],
          'a repeat read with no change reads no file',
        );
      },
    );

    // -----------------------------------------------------------------------------------------
    // R2: malformed applied values refuse the load and roll back the cache.
    // -----------------------------------------------------------------------------------------
    await check(
      'R2: a non-string applied value in an update or status success refuses 503 and writes no row',
      async () => {
        for (const type of ['deviceUpdate', 'deviceStatus']) {
          const action =
            type === 'deviceStatus' ? 'disable' : 'annotated-location';
          const { jobId, displayId } = await makeJob({
            type,
            action,
            target: 1,
            batchSize: 1,
          });
          const executionId = await makeExecution(jobId, {
            number: 1,
            status: 'completed',
            success: 1,
          });
          await makeStep(executionId, 'updateApiData', 0, 1);
          const { root, store } = await makeRoot();
          const config =
            type === 'deviceStatus'
              ? {
                  ...updateConfig(jobId),
                  type: 'deviceStatus',
                  data: {
                    devices: [{ 'device-1': { status: { before: 'ACTIVE' } } }],
                  },
                  batchSize: 1,
                }
              : {
                  ...updateConfig(jobId),
                  data: {
                    devices: [
                      {
                        'device-1': {
                          notes: { before: 'old', requested: 'new' },
                        },
                      },
                    ],
                  },
                  batchSize: 1,
                };
          await store.writeJson(jobConfigPath(jobId), config, maxBytes);
          const field = type === 'deviceStatus' ? 'status' : 'notes';
          await store.writeJson(
            resultsPath(jobId, executionId),
            {
              jobId,
              executionId,
              status: 'completed',
              startedAt: clockText(),
              finishedAt: clockText(),
              success: [{ 'device-1': { [field]: 7 } }],
              failure: [],
            },
            maxBytes,
          );
          const readsApi = makeReads({
            loader: makeLoader({ store, root }),
            base: baseDetail(
              displayId,
              type === 'deviceStatus'
                ? 'disable-devices'
                : 'update-device-annotations',
              1,
            ),
          });
          await assert.rejects(
            readsApi.operations(session, customer, displayId),
            (error) =>
              error.getStatus() === 503 &&
              error.getResponse()['reason'] === 'job-store-unavailable',
          );
          assert.equal(
            await count(
              'SELECT count(*) AS count FROM cc.job_detail_items WHERE job_id=$1',
              [jobId],
            ),
            0,
          );
          assert.equal(
            await count(
              'SELECT count(*) AS count FROM cc.job_execution_detail_loads WHERE job_id=$1',
              [jobId],
            ),
            0,
          );
        }
      },
    );

    await check(
      'R2: valid string and nullable applied values load, and a malformed later batch keeps the previous cache state',
      async () => {
        const { jobId, displayId } = await makeJob({
          target: 2,
          batchSize: 1,
        });
        const executionId = await makeExecution(jobId, {
          number: 1,
          status: 'completed',
          success: 2,
        });
        await makeStep(executionId, 'updateApiData', 0, 2);
        const { root, store } = await makeRoot();
        const config = {
          ...updateConfig(jobId),
          data: {
            devices: [
              { 'device-1': { notes: { before: 'old', requested: 'new' } } },
              { 'device-2': { notes: { before: 'x', requested: null } } },
            ],
          },
          batchSize: 1,
        };
        await store.writeJson(jobConfigPath(jobId), config, maxBytes);
        await store.writeJson(
          resultsPath(jobId, executionId),
          {
            jobId,
            executionId,
            status: 'completed',
            startedAt: clockText(),
            finishedAt: clockText(),
            success: [
              { 'device-1': { notes: 'new', observedAt: clockText() } },
              { 'device-2': { notes: null, observedAt: clockText() } },
            ],
            failure: [],
          },
          maxBytes,
        );
        const loader = makeLoader({ store, root });
        const job = {
          job_id: jobId,
          type: 'deviceUpdate',
          action: 'annotated-location',
        };
        const first = await loader.load(customer, job);
        assert.equal(first.rows, 2);
        const itemsBefore = await admin(
          `SELECT operation_number,outcome,observed_value FROM cc.job_detail_items
            WHERE job_id=$1 ORDER BY operation_number`,
          [jobId],
        );
        assert.deepEqual(
          itemsBefore.map((row) => [
            row.operation_number,
            row.outcome,
            row.observed_value,
          ]),
          [
            [1, 'succeeded', 'new'],
            [2, 'succeeded', null],
          ],
        );
        const loadsBefore = await admin(
          'SELECT batch,state FROM cc.job_execution_detail_loads WHERE job_id=$1 ORDER BY batch',
          [jobId],
        );
        // A later execution loads a valid first batch, then refuses a malformed second batch.
        const laterExecution = await makeExecution(jobId, { number: 2 });
        await makeStep(laterExecution, 'updateApiData', 0, 2);
        for (const batch of [0, 1])
          await makeBatch(laterExecution, 'updateApiData', batch, 0, 1);
        await store.writeJson(
          batchResultsPath(jobId, laterExecution, 'updateApiData', 0),
          {
            success: [
              { 'device-1': { notes: 'later', observedAt: clockText() } },
            ],
            failure: [],
          },
          maxBytes,
        );
        await store.writeJson(
          batchResultsPath(jobId, laterExecution, 'updateApiData', 1),
          {
            success: [{ 'device-2': { notes: 7, observedAt: clockText() } }],
            failure: [],
          },
          maxBytes,
        );
        await assert.rejects(
          loader.load(customer, job),
          (error) =>
            error.getStatus() === 503 &&
            error.getResponse()['reason'] === 'job-store-unavailable',
        );
        assert.deepEqual(
          await admin(
            `SELECT operation_number,outcome,observed_value FROM cc.job_detail_items
              WHERE job_id=$1 ORDER BY operation_number`,
            [jobId],
          ),
          itemsBefore,
        );
        assert.deepEqual(
          await admin(
            'SELECT batch,state FROM cc.job_execution_detail_loads WHERE job_id=$1 ORDER BY batch',
            [jobId],
          ),
          loadsBefore,
        );
        // A valid status success still answers its observed status.
        const statusJob = await makeJob({
          type: 'deviceStatus',
          action: 'disable',
          target: 1,
          batchSize: 1,
        });
        const statusExecution = await makeExecution(statusJob.jobId, {
          number: 1,
          status: 'completed',
          success: 1,
        });
        await makeStep(statusExecution, 'updateApiData', 0, 1);
        const statusRoot = await makeRoot();
        await statusRoot.store.writeJson(
          jobConfigPath(statusJob.jobId),
          {
            ...updateConfig(statusJob.jobId),
            type: 'deviceStatus',
            data: {
              devices: [{ 'device-1': { status: { before: 'ACTIVE' } } }],
            },
            batchSize: 1,
          },
          maxBytes,
        );
        await statusRoot.store.writeJson(
          resultsPath(statusJob.jobId, statusExecution),
          {
            jobId: statusJob.jobId,
            executionId: statusExecution,
            status: 'completed',
            startedAt: clockText(),
            finishedAt: clockText(),
            success: [
              { 'device-1': { status: 'DISABLED', observedAt: clockText() } },
            ],
            failure: [],
          },
          maxBytes,
        );
        await makeLoader({
          store: statusRoot.store,
          root: statusRoot.root,
        }).load(customer, {
          job_id: statusJob.jobId,
          type: 'deviceStatus',
          action: 'disable',
        });
        assert.equal(
          (
            await adminRow(
              'SELECT observed_value FROM cc.job_detail_items WHERE job_id=$1 AND operation_number=1',
              [statusJob.jobId],
            )
          ).observed_value,
          'DISABLED',
        );
        assert.ok(displayId.includes('UPD-'));
      },
    );

    // -----------------------------------------------------------------------------------------
    // R3: producer-valid reason strings are bounded only on the response.
    // -----------------------------------------------------------------------------------------
    await check(
      'R3: long reason and Google reason stay raw in J17 and bounded on operations and detail',
      async () => {
        const { jobId, displayId } = await makeJob({
          target: 1,
          batchSize: 1,
        });
        const executionId = await makeExecution(jobId, {
          number: 1,
          status: 'failed',
          failure: 1,
        });
        await makeStep(executionId, 'updateApiData', 0, 1);
        const { root, store } = await makeRoot();
        await store.writeJson(
          jobConfigPath(jobId),
          updateConfig(jobId),
          maxBytes,
        );
        const reason = 'r'.repeat(1024);
        const googleReason = 'g'.repeat(1024);
        await store.writeJson(
          resultsPath(jobId, executionId),
          {
            jobId,
            executionId,
            status: 'failed',
            startedAt: clockText(),
            finishedAt: clockText(),
            success: [],
            failure: [
              {
                'device-1': {
                  error: reason,
                  googleStatus: 400,
                  googleReason,
                },
              },
            ],
          },
          maxBytes,
        );
        const readsApi = makeReads({
          loader: makeLoader({ store, root }),
          base: baseDetail(displayId, 'update-device-annotations', 1),
        });
        const page = await readsApi.operations(session, customer, displayId);
        assert.equal(page.operations[0].outcome, 'failed');
        assert.equal(page.operations[0].outcomeReason.length, 64);
        assert.equal(page.operations[0].googleReason.length, 256);
        const raw = await adminRow(
          `SELECT reason,google_reason FROM cc.job_detail_items
            WHERE job_id=$1 AND operation_number=1`,
          [jobId],
        );
        assert.equal(raw.reason, reason);
        assert.equal(raw.google_reason, googleReason);
        const detail = await readsApi.detail(session, customer, displayId);
        assert.equal(
          detail.latestActivity.failed.operations[0].outcomeReason.length,
          64,
        );
        assert.equal(
          detail.latestActivity.failed.operations[0].googleReason.length,
          256,
        );
      },
    );

    await check(
      'R3: a long Google reason stays inside the Reconcile wire shape',
      async () => {
        const { jobId, displayId } = await makeJob({
          target: 1,
          batchSize: 1,
        });
        const executionId = await makeExecution(jobId, {
          number: 1,
          status: 'failed',
          failure: 1,
        });
        await makeStep(executionId, 'updateApiData', 0, 1);
        const { root, store } = await makeRoot();
        await store.writeJson(
          jobConfigPath(jobId),
          updateConfig(jobId),
          maxBytes,
        );
        await store.writeJson(
          resultsPath(jobId, executionId),
          {
            jobId,
            executionId,
            status: 'failed',
            startedAt: clockText(),
            finishedAt: clockText(),
            success: [],
            failure: [
              {
                'device-1': {
                  error: 'unknown',
                  googleStatus: 503,
                  googleReason: 'g'.repeat(1024),
                },
              },
            ],
          },
          maxBytes,
        );
        const refreshes = [];
        const readsApi = makeReads({
          loader: makeLoader({ store, root }),
          base: baseDetail(displayId, 'update-device-annotations', 1),
          refresh: async (...args) => {
            refreshes.push(args);
            return null;
          },
        });
        const operation = await readsApi.reconcile(
          session,
          customer,
          displayId,
          1,
          randomUUID(),
          async () => undefined,
        );
        assert.equal(operation.outcome, 'unknown');
        assert.equal(operation.googleReason.length, 256);
        assert.equal(jobOperationSchema.safeParse(operation).success, true);
        assert.equal(refreshes.length, 1);
      },
    );

    // -----------------------------------------------------------------------------------------
    // R4: a new execution after the load retries instead of mixing executions.
    // -----------------------------------------------------------------------------------------
    const unknownJob = async () => {
      const fixture = await makeJob({ target: 1, batchSize: 1 });
      const executionId = await makeExecution(fixture.jobId, {
        number: 1,
        status: 'failed',
        failure: 1,
      });
      await makeStep(executionId, 'updateApiData', 0, 1);
      const { root, store } = await makeRoot();
      await store.writeJson(
        jobConfigPath(fixture.jobId),
        updateConfig(fixture.jobId),
        maxBytes,
      );
      await store.writeJson(
        resultsPath(fixture.jobId, executionId),
        {
          jobId: fixture.jobId,
          executionId,
          status: 'failed',
          startedAt: clockText(),
          finishedAt: clockText(),
          success: [],
          failure: [{ 'device-1': { error: 'unknown' } }],
        },
        maxBytes,
      );
      return { ...fixture, executionId, root, store };
    };

    await check(
      'R4: detail retries a new execution between load and the header read',
      async () => {
        const fixture = await unknownJob();
        const base = jobDetailSchema.parse({
          ...baseDetail(fixture.displayId, 'update-device-annotations', 1),
          status: 'queued',
        });
        const hooks = {
          beforeDetail: async () => {
            await makeExecution(fixture.jobId, { number: 2, status: 'queued' });
          },
        };
        const readsApi = makeReads({
          loader: makeLoader({ store: fixture.store, root: fixture.root }),
          base,
          hooks,
        });
        const detail = await readsApi.detail(
          session,
          customer,
          fixture.displayId,
        );
        assert.equal(detail.status, 'queued');
        assert.equal(detail.progress.unknown, 0);
        assert.equal(detail.progress.pending, 1);
        const loads = await admin(
          'SELECT DISTINCT execution_id FROM cc.job_execution_detail_loads WHERE job_id=$1',
          [fixture.jobId],
        );
        assert.equal(loads.length, 1);
        assert.notEqual(loads[0].execution_id, fixture.executionId);
      },
    );

    await check(
      'R4: operations retries a new execution after the loader returns',
      async () => {
        const fixture = await unknownJob();
        let newer;
        const hooks = {
          afterLoad: async () => {
            newer = await makeExecution(fixture.jobId, {
              number: 2,
              status: 'queued',
            });
          },
        };
        const readsApi = makeReads({
          loader: makeLoader({ store: fixture.store, root: fixture.root }),
          base: baseDetail(fixture.displayId, 'update-device-annotations', 1),
          hooks,
        });
        const page = await readsApi.operations(
          session,
          customer,
          fixture.displayId,
        );
        assert.deepEqual(
          page.operations.map((operation) => operation.outcome),
          ['pending'],
        );
        const loads = await admin(
          'SELECT DISTINCT execution_id FROM cc.job_execution_detail_loads WHERE job_id=$1',
          [fixture.jobId],
        );
        assert.deepEqual(
          loads.map((row) => row.execution_id),
          [newer],
        );
      },
    );

    await check(
      'R4: Reconcile retries a new execution and refuses the settled newer row without a sync',
      async () => {
        const fixture = await unknownJob();
        const refreshes = [];
        const hooks = {
          afterLoad: async () => {
            await makeExecution(fixture.jobId, { number: 2, status: 'queued' });
          },
        };
        const readsApi = makeReads({
          loader: makeLoader({ store: fixture.store, root: fixture.root }),
          base: baseDetail(fixture.displayId, 'update-device-annotations', 1),
          refresh: async (...args) => {
            refreshes.push(args);
            return null;
          },
          hooks,
        });
        await assert.rejects(
          readsApi.reconcile(
            session,
            customer,
            fixture.displayId,
            1,
            randomUUID(),
            async () => undefined,
          ),
          (error) =>
            error.getStatus() === 409 &&
            error.getResponse()['reason'] === 'operation-settled',
        );
        assert.equal(refreshes.length, 0);
        const loads = await admin(
          'SELECT DISTINCT execution_id FROM cc.job_execution_detail_loads WHERE job_id=$1',
          [fixture.jobId],
        );
        assert.notEqual(loads[0].execution_id, fixture.executionId);
      },
    );

    // -----------------------------------------------------------------------------------------
    // G2 and G3: the terminal results file, the numbering, and the row values.
    // -----------------------------------------------------------------------------------------
    await check(
      'G2 and G3: a terminal execution loads results.json with the contract rows across a batch boundary',
      async () => {
        const { jobId, displayId } = await makeJob({ target: 6 });
        const executionId = await makeExecution(jobId, {
          status: 'completed-with-errors',
          success: 3,
          failure: 3,
        });
        await makeStep(executionId, 'updateApiData', 0, 3);
        const { root, store } = await makeRoot();
        await store.writeJson(
          jobConfigPath(jobId),
          updateConfig(jobId),
          maxBytes,
        );
        await store.writeJson(
          resultsPath(jobId, executionId),
          {
            jobId,
            executionId,
            status: 'completed-with-errors',
            startedAt: clockText(),
            finishedAt: clockText(),
            success: [
              {
                'device-1': {
                  annotatedLocation: '/B',
                  observedAt: clockText(),
                  verifiedBy: 'read-back',
                },
              },
              { 'device-2': { notes: 'new', observedAt: clockText() } },
              {
                'device-3': {
                  annotatedLocation: '/C',
                  notes: 'q',
                  observedAt: clockText(),
                },
              },
            ],
            failure: [
              { 'device-4': { error: 'unknown' } },
              { 'device-5': { error: 'expired' } },
              {
                'device-missing': {
                  error: 'device-not-found',
                  googleStatus: 404,
                  googleReason: 'notFound',
                },
              },
            ],
          },
          maxBytes,
        );
        const loader = makeLoader({ store, root });
        const job = {
          job_id: jobId,
          type: 'deviceUpdate',
          action: 'annotated-location',
        };
        const answer = await loader.load(customer, job);
        assert.equal(answer.batches, 3);
        // Item 3 holds two fields, so the execution answers seven rows.
        assert.equal(answer.rows, 7);
        const rows = (
          await runtime.query(
            `SELECT operation_number,field_position,batch,field,outcome,reason,google_status,
              google_reason,observed_value,serial_number,org_unit_path,verified_by
              FROM cc.job_detail_items WHERE job_id=$1
              ORDER BY operation_number,field_position`,
            [jobId],
          )
        ).rows;
        assert.deepEqual(
          rows.map((row) => [
            row.operation_number,
            row.field_position,
            row.batch,
            row.field,
            row.outcome,
          ]),
          [
            [1, 1, 0, 'annotatedLocation', 'succeeded'],
            [2, 4, 0, 'notes', 'succeeded'],
            [3, 1, 1, 'annotatedLocation', 'succeeded'],
            [3, 4, 1, 'notes', 'succeeded'],
            [4, 1, 1, 'annotatedLocation', 'unknown'],
            [5, 1, 2, 'annotatedLocation', 'expired'],
            [6, 1, 2, 'annotatedLocation', 'failed'],
          ],
        );
        // The recorded values supply the serial number and the OrgUnit path, not the moved row.
        assert.equal(rows[0].serial_number, 'SN-0001');
        assert.equal(rows[0].org_unit_path, '/Schools/A');
        assert.equal(rows[0].observed_value, '/B');
        assert.equal(rows[0].verified_by, 'read-back');
        assert.equal(rows[4].reason, 'unknown');
        assert.equal(rows[5].reason, 'expired');
        assert.equal(rows[6].reason, 'device-not-found');
        assert.equal(rows[6].google_status, 404);
        assert.equal(rows[6].google_reason, 'notFound');
        // A device that holds no row answers the empty serial number and the root path.
        assert.equal(rows[6].serial_number, '');
        assert.equal(rows[6].org_unit_path, '/');

        // The operation IDs of the contract hold the jobConfig position and the field.
        for (const row of rows) {
          const operationId =
            row.field === null
              ? `${displayId}-${row.operation_number}`
              : `${displayId}-${row.operation_number}-${row.field}`;
          assert.ok(
            jobOperationIdSchema.safeParse(operationId).success,
            `${operationId} parses`,
          );
        }

        // The operations page answers the same rows, and its cursor pages them.
        const base = baseDetail(displayId, 'update-device-annotations', 6);
        const readsApi = makeReads({ loader, base });
        const first = await readsApi.operations(
          session,
          customer,
          displayId,
          false,
          undefined,
          2,
        );
        assert.deepEqual(
          first.operations.map((row) => row.operationId),
          [`${displayId}-1-annotatedLocation`, `${displayId}-2-notes`],
        );
        const paged = [...first.operations];
        let cursor = first.nextCursor;
        while (cursor !== null) {
          const page = await readsApi.operations(
            session,
            customer,
            displayId,
            false,
            cursor,
            2,
          );
          paged.push(...page.operations);
          cursor = page.nextCursor;
          assert.ok(paged.length <= 20, 'the cursor pages once per row');
        }
        assert.deepEqual(
          paged.map((row) => row.operationId),
          [
            `${displayId}-1-annotatedLocation`,
            `${displayId}-2-notes`,
            `${displayId}-3-annotatedLocation`,
            `${displayId}-3-notes`,
            `${displayId}-4-annotatedLocation`,
            `${displayId}-5-annotatedLocation`,
            `${displayId}-6-annotatedLocation`,
          ],
        );
        // The attention filter keeps the failed, unknown, and expired outcomes.
        const attention = await readsApi.operations(
          session,
          customer,
          displayId,
          true,
        );
        assert.deepEqual(
          attention.operations.map((row) => row.outcome),
          ['unknown', 'expired', 'failed'],
        );
        // The numbers filter keeps one operation and all of its field rows.
        const numbered = await readsApi.operations(
          session,
          customer,
          displayId,
          false,
          undefined,
          100,
          [3],
        );
        assert.deepEqual(
          numbered.operations.map((row) => row.field),
          ['annotatedLocation', 'notes'],
        );
        // The detail holds the J17 counts and the newest samples.
        const detail = await readsApi.detail(session, customer, displayId);
        assert.deepEqual(
          [
            detail.progress.total,
            detail.progress.succeeded,
            detail.progress.failed,
            detail.progress.unknown,
            detail.progress.pending,
          ],
          [6, 3, 1, 1, 0],
        );
        assert.equal(detail.latestActivity.failed.count, 1);
        assert.deepEqual(
          detail.latestActivity.failed.operations.map((row) => row.operationId),
          [`${displayId}-6`],
        );
        assert.equal(
          detail.latestActivity.failed.operations[0].outcomeReason,
          'device-not-found',
        );
        assert.deepEqual(
          detail.latestActivity.unknown.operations.map(
            (row) => row.operationId,
          ),
          [`${displayId}-4`],
        );
        // A second load reads no changed batch, because the terminal state key stays `final`.
        const again = await loader.load(customer, job);
        assert.equal(again.batches, 0);
      },
    );

    // -----------------------------------------------------------------------------------------
    // S2-B2: skipped items count once, keep the recorded values, and subtract from failed.
    // -----------------------------------------------------------------------------------------
    await check(
      'S2-B2 ended execution: the detail counts successes, failures, and skips with pending zero',
      async () => {
        const { jobId, displayId } = await makeJob({ target: 6 });
        const executionId = await makeExecution(jobId, {
          status: 'completed-with-errors',
          success: 3,
          failure: 3,
          skipped: 2,
        });
        await makeStep(executionId, 'updateApiData', 0, 3);
        const { root, store } = await makeRoot();
        await store.writeJson(
          jobConfigPath(jobId),
          updateConfig(jobId),
          maxBytes,
        );
        await store.writeJson(
          resultsPath(jobId, executionId),
          {
            jobId,
            executionId,
            status: 'completed-with-errors',
            startedAt: clockText(),
            finishedAt: clockText(),
            success: [
              {
                'device-1': {
                  annotatedLocation: '/B',
                  observedAt: clockText(),
                  verifiedBy: 'read-back',
                },
              },
              { 'device-2': { notes: 'new', observedAt: clockText() } },
              {
                'device-3': {
                  annotatedLocation: '/C',
                  notes: 'q',
                  observedAt: clockText(),
                },
              },
            ],
            failure: [
              {
                'device-4': {
                  error: 'skipped',
                  reason: 'permission-changed',
                },
              },
              {
                'device-5': {
                  error: 'skipped',
                  reason: 'permission-changed',
                },
              },
              {
                'device-missing': {
                  error: 'device-not-found',
                  googleStatus: 404,
                  googleReason: 'notFound',
                },
              },
            ],
          },
          maxBytes,
        );
        const loader = makeLoader({ store, root });
        const job = {
          job_id: jobId,
          type: 'deviceUpdate',
          action: 'annotated-location',
        };
        const answer = await loader.load(customer, job);
        assert.equal(answer.batches, 3);
        const skipped = await admin(
          `SELECT operation_number,outcome,reason,serial_number,org_unit_path
            FROM cc.job_detail_items WHERE job_id=$1
              AND outcome='skipped' ORDER BY operation_number`,
          [jobId],
        );
        assert.deepEqual(skipped, [
          {
            operation_number: 4,
            outcome: 'skipped',
            reason: 'permission-changed',
            serial_number: 'SN-0004',
            org_unit_path: '/Schools/A',
          },
          {
            operation_number: 5,
            outcome: 'skipped',
            reason: 'permission-changed',
            serial_number: 'SN-0005',
            org_unit_path: '/Schools/A',
          },
        ]);
        const base = baseDetail(displayId, 'update-device-annotations', 6);
        const readsApi = makeReads({ loader, base });
        const detail = await readsApi.detail(session, customer, displayId);
        assert.deepEqual(
          [
            detail.progress.total,
            detail.progress.succeeded,
            detail.progress.failed,
            detail.progress.unknown,
            detail.progress.skipped,
            detail.progress.pending,
          ],
          [6, 3, 1, 0, 2, 0],
        );
        const attention = await readsApi.operations(
          session,
          customer,
          displayId,
          true,
        );
        assert.deepEqual(
          attention.operations.map((row) => row.outcome),
          ['failed'],
        );
      },
    );

    await check(
      'S2-B2 running execution: a skip in updateApiData and verifyApiData counts once with pending zero',
      async () => {
        const { jobId, displayId } = await makeJob({
          target: 3,
          batchSize: 3,
        });
        const executionId = await makeExecution(jobId);
        await makeStep(executionId, 'updateApiData', 0, 1);
        await makeStep(executionId, 'verifyApiData', 1, 1);
        await makeBatch(executionId, 'updateApiData', 0, 0, 3);
        await makeBatch(executionId, 'verifyApiData', 0, 0, 3);
        const { root, store } = await makeRoot();
        const config = updateConfig(jobId, {
          data: {
            devices: [
              {
                'device-1': {
                  annotatedLocation: { before: '/A', requested: '/B' },
                },
              },
              {
                'device-2': { notes: { before: 'old', requested: 'new' } },
              },
              {
                'device-3': {
                  annotatedLocation: { before: '/A', requested: '/C' },
                },
              },
            ],
            recorded: {
              'device-1': {
                serialNumber: 'SN-RUN-1',
                orgUnitPath: '/Schools/Run',
              },
              'device-2': {
                serialNumber: 'SN-RUN-2',
                orgUnitPath: '/Schools/Run',
              },
              'device-3': {
                serialNumber: 'SN-RUN-3',
                orgUnitPath: '/Schools/Run',
              },
            },
          },
          batchSize: 3,
        });
        await store.writeJson(jobConfigPath(jobId), config, maxBytes);
        const skip = {
          error: 'skipped',
          reason: 'permission-changed',
        };
        await store.writeJson(
          batchResultsPath(jobId, executionId, 'updateApiData', 0),
          {
            success: [
              { 'device-2': { notes: 'new', observedAt: clockText() } },
              {
                'device-3': {
                  annotatedLocation: '/C',
                  observedAt: clockText(),
                },
              },
            ],
            failure: [{ 'device-1': skip }],
          },
          maxBytes,
        );
        const loader = makeLoader({ store, root });
        const job = {
          job_id: jobId,
          type: 'deviceUpdate',
          action: 'annotated-location',
        };
        const first = await loader.load(customer, job);
        assert.equal(first.batches, 1);
        const base = baseDetail(displayId, 'update-device-annotations', 3);
        const readsApi = makeReads({ loader, base });
        const firstDetail = await readsApi.detail(session, customer, displayId);
        assert.deepEqual(
          [
            firstDetail.progress.total,
            firstDetail.progress.succeeded,
            firstDetail.progress.failed,
            firstDetail.progress.skipped,
            firstDetail.progress.pending,
          ],
          [3, 2, 0, 1, 0],
        );
        await store.writeJson(
          batchResultsPath(jobId, executionId, 'verifyApiData', 0),
          {
            success: [
              {
                'device-3': {
                  annotatedLocation: '/C',
                  observedAt: clockText(),
                },
              },
            ],
            failure: [
              { 'device-1': skip },
              { 'device-2': { error: 'notes-failed' } },
            ],
          },
          maxBytes,
        );
        await admin(
          `UPDATE cc.job_execution_batches SET status='succeeded', attempt=1
            WHERE execution_id=$1 AND step_name='verifyApiData' AND batch=0`,
          [executionId],
        );
        const second = await loader.load(customer, job);
        assert.equal(second.batches, 1);
        assert.deepEqual(
          (
            await admin(
              `SELECT operation_number,outcome,reason,serial_number,org_unit_path
                FROM cc.job_detail_items WHERE job_id=$1 ORDER BY operation_number`,
              [jobId],
            )
          ).map((row) => [
            row.operation_number,
            row.outcome,
            row.reason,
            row.serial_number,
            row.org_unit_path,
          ]),
          [
            [1, 'skipped', 'permission-changed', 'SN-RUN-1', '/Schools/Run'],
            [2, 'failed', 'notes-failed', 'SN-RUN-2', '/Schools/Run'],
            [3, 'succeeded', null, 'SN-RUN-3', '/Schools/Run'],
          ],
        );
        const secondDetail = await readsApi.detail(
          session,
          customer,
          displayId,
        );
        assert.deepEqual(
          [
            secondDetail.progress.total,
            secondDetail.progress.succeeded,
            secondDetail.progress.failed,
            secondDetail.progress.skipped,
            secondDetail.progress.pending,
          ],
          [3, 1, 1, 1, 0],
        );
      },
    );

    // -----------------------------------------------------------------------------------------
    // G15: the expiry pass removes every row that a load wrote.
    // -----------------------------------------------------------------------------------------
    await check(
      'G15: the expiry pass removes the items, both load rows, and the read row of a stale job',
      async () => {
        const { jobId } = await makeJob();
        const executionId = await makeExecution(jobId);
        await makeStep(executionId, 'updateApiData', 0, 1);
        await makeBatch(executionId, 'updateApiData', 0, 2, 5);
        const { root, store } = await makeRoot();
        await store.writeJson(
          jobConfigPath(jobId),
          updateConfig(jobId),
          maxBytes,
        );
        await store.writeJson(
          batchResultsPath(jobId, executionId, 'updateApiData', 0),
          {
            success: [1, 2, 3, 4, 5].map((operation) => ({
              [`device-${operation}`]:
                operation === 2
                  ? { notes: 'q' }
                  : operation === 3
                    ? { notes: 'q', annotatedLocation: '/B' }
                    : { annotatedLocation: '/B' },
            })),
            failure: [],
          },
          maxBytes,
        );
        const loader = makeLoader({ store, root });
        await loader.load(customer, {
          job_id: jobId,
          type: 'deviceUpdate',
          action: 'annotated-location',
        });
        assert.equal(
          await count(
            'SELECT count(*) AS count FROM cc.job_detail_items WHERE job_id=$1',
            [jobId],
          ),
          6,
        );
        assert.equal(
          await count(
            'SELECT count(*) AS count FROM cc.job_execution_detail_loads WHERE job_id=$1',
            [jobId],
          ),
          3,
        );
        assert.equal(
          await count(
            'SELECT count(*) AS count FROM cc.job_detail_reads WHERE job_id=$1',
            [jobId],
          ),
          1,
        );
        // A job read inside the window keeps its rows.
        const removedFresh = Number(
          await call('SELECT cc.expire_job_details() AS result'),
        );
        assert.ok(removedFresh >= 0);
        assert.equal(
          await count(
            'SELECT count(*) AS count FROM cc.job_detail_items WHERE job_id=$1',
            [jobId],
          ),
          6,
        );
        await admin(
          `UPDATE cc.job_detail_reads SET last_read_at=clock_timestamp()-interval '31 minutes'
            WHERE job_id=$1`,
          [jobId],
        );
        await call('SELECT cc.expire_job_details() AS result');
        for (const table of [
          'job_detail_items',
          'job_execution_detail_loads',
          'job_detail_reads',
        ])
          assert.equal(
            await count(
              `SELECT count(*) AS count FROM cc.${table} WHERE job_id=$1`,
              [jobId],
            ),
            0,
            `${table} keeps no row of an expired job`,
          );
      },
    );

    // -----------------------------------------------------------------------------------------
    // G16: two loads of one job at the same time.
    // -----------------------------------------------------------------------------------------
    await check(
      'G16: two loads of one job at the same time load each batch once',
      async () => {
        const { jobId } = await makeJob();
        const executionId = await makeExecution(jobId);
        await makeStep(executionId, 'updateApiData', 0, 3);
        for (const batch of [0, 1, 2])
          await makeBatch(
            executionId,
            'updateApiData',
            batch,
            3,
            batch === 2 ? 1 : 2,
          );
        const { root, store } = await makeRoot();
        await store.writeJson(
          jobConfigPath(jobId),
          updateConfig(jobId),
          maxBytes,
        );
        for (const batch of [0, 1, 2]) {
          const items = batch === 2 ? [5] : [batch * 2 + 1, batch * 2 + 2];
          await store.writeJson(
            batchResultsPath(jobId, executionId, 'updateApiData', batch),
            {
              success: items.map((operation) => ({
                [`device-${operation}`]:
                  operation === 2
                    ? { notes: 'q' }
                    : operation === 3
                      ? { notes: 'q', annotatedLocation: '/B' }
                      : { annotatedLocation: '/B' },
              })),
              failure: [],
            },
            maxBytes,
          );
        }
        const job = {
          job_id: jobId,
          type: 'deviceUpdate',
          action: 'annotated-location',
        };
        const [first, second] = await Promise.all([
          makeLoader({ store, root }).load(customer, job),
          makeLoader({ store, root }).load(customer, job),
        ]);
        // The advisory lock serializes the two loads: one loads every batch, the other finds none.
        assert.deepEqual(
          [first.batches, second.batches].sort((left, right) => left - right),
          [0, 3],
        );
        assert.equal(
          await count(
            'SELECT count(*) AS count FROM cc.job_detail_items WHERE job_id=$1',
            [jobId],
          ),
          6,
        );
        const perBatch = await admin(
          `SELECT batch,count(*)::int AS count FROM cc.job_detail_items WHERE job_id=$1
            GROUP BY batch ORDER BY batch`,
          [jobId],
        );
        assert.deepEqual(
          perBatch.map((row) => [row.batch, row.count]),
          [
            [0, 2],
            [1, 3],
            [2, 1],
          ],
        );
      },
    );

    // -----------------------------------------------------------------------------------------
    // The visibility read runs before the load.
    // -----------------------------------------------------------------------------------------
    await check(
      'a refused caller answers job-not-found, and the load writes no row',
      async () => {
        const foreign = await makePrincipal('foreign');
        const { jobId, displayId } = await makeJob({ requester: foreign });
        const { root, store } = await makeRoot();
        const base = baseDetail(displayId, 'update-device-annotations', 5);
        const loader = makeLoader({ store, root });
        const readsApi = makeReads({ loader, base });
        await assert.rejects(
          readsApi.operations(session, customer, displayId),
          (error) =>
            error.getStatus() === 404 &&
            error.getResponse()['reason'] === 'job-not-found',
        );
        await assert.rejects(
          readsApi.reconcile(
            session,
            customer,
            displayId,
            1,
            randomUUID(),
            async () => undefined,
          ),
          (error) => error.getStatus() === 404,
        );
        assert.equal(
          await count(
            'SELECT count(*) AS count FROM cc.job_execution_detail_loads WHERE job_id=$1',
            [jobId],
          ),
          0,
        );
      },
    );
  } finally {
    await clean();
    for (const deviceId of devices)
      await admin(
        'DELETE FROM cc.devices WHERE customer_id=$1 AND device_id=$2',
        [customer, deviceId],
      ).catch(() => undefined);
    if (wasActive !== true)
      await admin(
        'UPDATE cc.google_connection SET active=false WHERE singleton',
      ).catch(() => undefined);
    for (const id of principals.splice(0).reverse()) {
      await admin('DELETE FROM cc.application_grants WHERE principal_id=$1', [
        id,
      ]).catch(() => undefined);
      await admin('DELETE FROM cc.application_principals WHERE id=$1', [
        id,
      ]).catch(() => undefined);
    }
  }
  if (failures.length > 0)
    throw new Error(
      `Job execution detail checks failed: ${failures.join(' | ')}`,
    );
  return results;
}
