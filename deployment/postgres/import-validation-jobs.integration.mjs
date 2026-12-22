import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEVICE_EDIT_TEMPLATE_COLUMNS,
  createCsvWriter,
} from '@campus/application-contracts';
import {
  batchResultsPath,
  createJobFileStore,
  resultsPath,
  uploadPath,
} from '@campus/job-files';
import { JobStepFrame } from '../../worker/src/job-steps.ts';
import { importJobType } from '../../worker/src/device-import-steps.ts';
import { readExecutionImportOutputs } from '../../api/src/app/jobs/job-execution-reads.ts';
import { clearJobs } from './job-cleanup.mjs';

/**
 * The import validation family of design section 14 slice 9b (sections 4.1, 5.1, 5.6, 7.1, 7.2, 8,
 * and 10), and the two owner-approved rules of 2026-12-14 that the job frame needs:
 *
 *   - a filtered external step records a short success batch, including an empty one;
 *   - a file whose every candidate row rejects finalizes `completed-with-errors` with success 0.
 *
 * The checks run on the fresh database of `deployment/postgres/integration.mjs`, through the
 * runtime role where the API calls, and they cover the kind row, the IMP display id, the read, the
 * fence, the plan row of the cancel, the requester check, the recheck after the last lock, the
 * expiry, and the grants.
 */
export async function qualifyImportValidationJobs({
  runtime,
  migrator,
  issuer,
  connect,
}) {
  const results = [];
  const failures = [];
  const principals = [];
  const jobs = [];
  const admin = (text, values = []) =>
    migrator.query(text, values).then((rows) => rows.rows);
  const adminRow = (text, values = []) =>
    migrator.query(text, values).then((rows) => rows.rows[0]);
  const runtimeRow = (text, values = []) =>
    runtime.query(text, values).then((rows) => rows.rows[0]);
  const call = (text, values = []) =>
    runtimeRow(text, values).then((row) => row.result);
  const check = async (name, body) => {
    try {
      await body();
      results.push(`${name}: pass`);
    } catch (error) {
      failures.push(name);
      results.push(`${name}: FAIL ${error.message}`);
    }
    process.stderr.write(`check ${results.at(-1)}\n`);
  };
  const waitForBlock = async (waiterPid, holderPid) => {
    for (let round = 0; round < 400; round += 1) {
      const held = (
        await admin('SELECT $2::int = ANY(pg_blocking_pids($1::int)) AS held', [
          waiterPid,
          holderPid,
        ])
      )[0].held;
      if (held === true) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error('The call never waited on the job row.');
  };

  const connection = (await admin('SELECT * FROM cc.google_connection'))[0];
  const customer = connection.customer_id;
  const connectionState = (
    await admin('SELECT active FROM cc.google_connection WHERE singleton')
  )[0];
  if (connectionState?.active !== true)
    await admin('UPDATE cc.google_connection SET active=true WHERE singleton');
  const principal = async (name, enabled = true) => {
    const id = randomUUID();
    principals.push(id);
    await admin(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled) VALUES($1,$2,$3,$3,$4)',
      [id, issuer, name, enabled],
    );
    for (const action of [
      'devices:read',
      'devices:write',
      'devices:bulk-actions',
    ])
      await admin(
        'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
        [id, action, JSON.stringify({ kind: 'platform' })],
      );
    return id;
  };
  const create = async (actor, mode = 'sync-changes') => {
    const jobId = randomUUID();
    jobs.push(jobId);
    const answer = await call(
      'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
      [
        actor.id,
        actor.version,
        customer,
        jobId,
        'deviceImportValidate',
        'job_execution',
        null,
        null,
        randomUUID(),
        null,
        mode,
      ],
    );
    assert.equal(answer?.displayId !== undefined, true, JSON.stringify(answer));
    return {
      jobId,
      displayId: answer.displayId,
      batchSize: answer.batchSize,
    };
  };
  const execution = async (
    jobId,
    steps,
    success = 0,
    failure = 0,
    status = 'completed',
  ) => {
    const row = await adminRow(
      'SELECT cc.create_job_execution($1,$2,$3,$4,$5) AS result',
      [customer, jobId, 'start', randomUUID(), steps],
    );
    const executionId = row.result.executionId;
    const [first] = steps;
    await admin('SELECT cc.start_job_execution_step($1,$2,$3,$4)', [
      customer,
      executionId,
      first,
      [1],
    ]);
    await admin('SELECT cc.claim_job_execution_batch($1,$2,$3,$4,$5)', [
      customer,
      executionId,
      first,
      0,
      0,
    ]);
    await admin(
      'SELECT cc.finish_job_execution_batch($1,$2,$3,$4,$5,$6,$7,$8)',
      [customer, executionId, first, 0, 0, 'succeeded', success, failure],
    );
    await admin('SELECT cc.finish_job_execution_step($1,$2,$3,$4)', [
      customer,
      executionId,
      first,
      'succeeded',
    ]);
    for (const step of steps.slice(1))
      await admin('SELECT cc.finish_job_execution_step($1,$2,$3,$4)', [
        customer,
        executionId,
        step,
        'skipped',
      ]);
    await admin('SELECT cc.finalize_job_execution($1,$2,$3,$4,$5,$6)', [
      customer,
      executionId,
      status,
      success,
      failure,
      null,
    ]);
    return executionId;
  };

  const frameDirectories = [];
  const csvOf = (rows) => {
    const writer = createCsvWriter();
    let text =
      writer.start() +
      writer.row(DEVICE_EDIT_TEMPLATE_COLUMNS.map((column) => column.header));
    for (const values of rows)
      text += writer.row(
        DEVICE_EDIT_TEMPLATE_COLUMNS.map((column) => values[column.key] ?? ''),
      );
    return text;
  };
  const addFreshDevice = async (
    deviceId,
    orgUnitPath = '/School A',
    notes = 'Old note',
  ) => {
    await admin('SELECT cc.upsert_devices($1,$2,$3,$4)', [
      customer,
      JSON.stringify([
        {
          deviceId,
          serialNumber: `SN-${deviceId}`,
          orgUnitPath,
          status: 'ACTIVE',
          notes,
          annotatedLocation: null,
          annotatedUser: null,
          assetTag: null,
        },
      ]),
      new Date().toISOString(),
      'read',
    ]);
  };
  /**
   * One validation job through the production frame and handlers, the real runtime database, and a
   * real temporary job root. The Google reader, the credential cipher, and the org unit tree return
   * fixed answers, so no live Google call runs.
   */
  const runImportFrame = async (
    created,
    csvText,
    { orgUnitPaths = ['/School A'], afterBegin } = {},
  ) => {
    const directory = await mkdtemp(join(tmpdir(), 'cc-imp9b-'));
    frameDirectories.push(directory);
    const store = await createJobFileStore({ location: directory });
    const bytes = Buffer.from(csvText, 'utf8');
    await store.write(uploadPath(created.jobId), [bytes], 1 << 30);
    await store.writeJson(
      `${created.jobId}/jobConfig.json`,
      {
        type: 'deviceImportValidate',
        jobId: created.jobId,
        customerId: customer,
        batchSize: created.batchSize ?? 1000,
        options: {
          mode: 'sync-changes',
          statusPermissions: [],
          source: {
            type: 'csv',
            name: 'upload.csv',
            path: uploadPath(created.jobId),
            sizeBytes: bytes.length,
          },
        },
        data: { devices: [] },
      },
      1_000_000,
    );
    const credential = {
      generation: 1,
      credentialId: 'cred-9b',
      envelope: { sealed: true },
    };
    const database = {
      async query(text, values) {
        if (text.includes('cc.read_job_step_connection'))
          return { rows: [{ result: { outcome: 'ready', ...credential } }] };
        if (text.includes('cc.job_google_credential'))
          return { rows: [{ result: credential }] };
        return await runtime.query(text, values ?? []);
      },
      async transaction(work) {
        await runtime.query('BEGIN');
        try {
          const value = await work(database);
          await runtime.query('COMMIT');
          return value;
        } catch (error) {
          await runtime.query('ROLLBACK');
          throw error;
        }
      },
    };
    const definition = importJobType({
      database,
      cipher: {
        open: () => ({
          customerId: customer,
          credentialId: 'cred-9b',
          generation: 1,
          envelope: { sealed: true },
        }),
      },
      orgUnits: {
        readOrgUnitTree: async () =>
          orgUnitPaths.map((orgUnitPath, index) => ({
            orgUnitId: `ou-${index + 1}`,
            orgUnitPath,
            parentOrgUnitId: null,
          })),
      },
      reader: { deviceStates: async () => [] },
      cache: {
        setRecords: async () => undefined,
        remove: async () => undefined,
        increment: async () => undefined,
        publish: async () => undefined,
      },
      now: () => new Date(),
    });
    const frame = new JobStepFrame({
      database,
      store,
      types: new Map([[definition.type, definition]]),
      now: () => new Date(),
    });
    const identity = {
      customerId: customer,
      jobId: created.jobId,
      correlationId: randomUUID(),
    };
    const signal = new AbortController().signal;
    const begun = await frame.run(
      {
        step: 'begin',
        ...identity,
        kestraExecutionId: `kestra-${randomUUID()}`,
      },
      signal,
    );
    const invoke = async (step, extra = {}) =>
      await frame.run(
        {
          step,
          ...identity,
          executionId: begun.executionId,
          ...(['split', 'finalize'].includes(step) ? {} : { attempt: 0 }),
          ...extra,
        },
        signal,
      );
    await afterBegin?.();
    await invoke('readSource', { batch: 0 });
    const split = await invoke('split');
    for (const batch of split.batches)
      for (const step of split.steps) await invoke(step, { batch });
    const finalized = await invoke('finalize');
    return { executionId: begun.executionId, invoke, store, finalized };
  };

  const actor = { id: await principal('IMP suite actor') };
  actor.version = (
    await adminRow(
      'SELECT permission_version FROM cc.application_principals WHERE id=$1',
      [actor.id],
    )
  ).permission_version;

  await check(
    'the kind row of deviceImportValidate holds the IMP prefix',
    async () => {
      const row = await adminRow(
        "SELECT kind,entity_type,display_prefix,number_sequence::text AS sequence,start_permissions,cancel_permission,coverage_action FROM cc.job_type_kinds WHERE type='deviceImportValidate'",
      );
      assert.equal(row.kind, 'device-import');
      assert.equal(row.entity_type, 'device');
      assert.equal(row.display_prefix, 'IMP');
      assert.equal(row.sequence, 'cc.job_number_imp');
      assert.deepEqual(row.start_permissions, [
        'devices:read',
        'devices:write',
        'devices:bulk-actions',
      ]);
      assert.equal(row.cancel_permission, 'jobs:manage');
      assert.equal(row.coverage_action, null);
    },
  );

  await check('an import job takes an IMP display id', async () => {
    const created = await create(actor);
    const row = await adminRow(
      'SELECT kind,scope_kind,action,display_id,target_count FROM cc.jobs WHERE job_id=$1',
      [created.jobId],
    );
    assert.equal(row.kind, 'device-import');
    assert.equal(row.scope_kind, 'rows');
    assert.equal(row.action, 'sync-changes');
    assert.match(row.display_id, /^IMP-\d{3,}$/);
    assert.equal(row.target_count, null);
  });

  await check(
    'a filtered batch records a short success and an empty success',
    async () => {
      const created = await create(actor);
      const row = await adminRow(
        'SELECT cc.create_job_execution($1,$2,$3,$4,$5) AS result',
        [customer, created.jobId, 'start', randomUUID(), ['fetchFromApi']],
      );
      const executionId = row.result.executionId;
      await admin('SELECT cc.start_job_execution_step($1,$2,$3,$4)', [
        customer,
        executionId,
        'fetchFromApi',
        [2, 2],
      ]);
      await admin('SELECT cc.claim_job_execution_batch($1,$2,$3,$4,$5)', [
        customer,
        executionId,
        'fetchFromApi',
        0,
        0,
      ]);
      const short = await adminRow(
        'SELECT cc.finish_job_execution_batch($1,$2,$3,$4,$5,$6,$7,$8) AS result',
        [customer, executionId, 'fetchFromApi', 0, 0, 'succeeded', 1, 0],
      );
      assert.equal(short.result.outcome, 'succeeded');
      await admin('SELECT cc.claim_job_execution_batch($1,$2,$3,$4,$5)', [
        customer,
        executionId,
        'fetchFromApi',
        1,
        0,
      ]);
      const empty = await adminRow(
        'SELECT cc.finish_job_execution_batch($1,$2,$3,$4,$5,$6,$7,$8) AS result',
        [customer, executionId, 'fetchFromApi', 1, 0, 'succeeded', 0, 0],
      );
      assert.equal(empty.result.outcome, 'succeeded');
    },
  );

  await check('an over-count batch raises 22023', async () => {
    const created = await create(actor);
    const row = await adminRow(
      'SELECT cc.create_job_execution($1,$2,$3,$4,$5) AS result',
      [customer, created.jobId, 'start', randomUUID(), ['validateRows']],
    );
    const executionId = row.result.executionId;
    await admin('SELECT cc.start_job_execution_step($1,$2,$3,$4)', [
      customer,
      executionId,
      'validateRows',
      [1],
    ]);
    await admin('SELECT cc.claim_job_execution_batch($1,$2,$3,$4,$5)', [
      customer,
      executionId,
      'validateRows',
      0,
      0,
    ]);
    await assert.rejects(
      admin('SELECT cc.finish_job_execution_batch($1,$2,$3,$4,$5,$6,$7,$8)', [
        customer,
        executionId,
        'validateRows',
        0,
        0,
        'succeeded',
        2,
        0,
      ]),
      (error) => error.code === '22023',
    );
  });

  await check('the batch table keeps the sum bound', async () => {
    const created = await create(actor);
    const row = await adminRow(
      'SELECT cc.create_job_execution($1,$2,$3,$4,$5) AS result',
      [customer, created.jobId, 'start', randomUUID(), ['validateRows']],
    );
    const executionId = row.result.executionId;
    await admin('SELECT cc.start_job_execution_step($1,$2,$3,$4)', [
      customer,
      executionId,
      'validateRows',
      [1],
    ]);
    await admin('SELECT cc.claim_job_execution_batch($1,$2,$3,$4,$5)', [
      customer,
      executionId,
      'validateRows',
      0,
      0,
    ]);
    await assert.rejects(
      admin(
        'UPDATE cc.job_execution_batches SET success_count=2,failure_count=0 WHERE execution_id=$1',
        [executionId],
      ),
      (error) => error.code === '23514',
    );
  });

  await check(
    'frame-to-SQL: a proposed row and a rejected row finalize completed 1/1 and replay',
    async () => {
      const created = await create(actor);
      const fresh = `imp-ok-${randomUUID().slice(0, 8)}`;
      const unknown = `imp-missing-${randomUUID().slice(0, 8)}`;
      await addFreshDevice(fresh);
      const result = await runImportFrame(
        created,
        csvOf([
          { deviceId: fresh, notes: 'New note', orgUnitPath: '/School A' },
          { deviceId: unknown, notes: 'Other', orgUnitPath: '/School A' },
        ]),
      );
      assert.deepEqual(result.finalized, {
        status: 'completed',
        successCount: 1,
        failureCount: 1,
      });
      const row = await adminRow(
        'SELECT status,success_count,failure_count,failure FROM cc.job_executions WHERE execution_id=$1',
        [result.executionId],
      );
      assert.deepEqual(row, {
        status: 'completed',
        success_count: 1,
        failure_count: 1,
        failure: null,
      });
      const path = resultsPath(created.jobId, result.executionId);
      const written = await result.store.readJson(path, 1_000_000);
      assert.equal(written.status, 'completed');
      assert.equal(written.success.length, 1);
      assert.equal(written.failure.length, 1);
      const before = JSON.stringify(
        await result.store.readJson(path, 1_000_000),
      );
      const replay = await result.invoke('finalize');
      assert.deepEqual(replay, {
        status: 'completed',
        successCount: 1,
        failureCount: 1,
      });
      assert.equal(
        JSON.stringify(await result.store.readJson(path, 1_000_000)),
        before,
      );
      const again = await adminRow(
        'SELECT cc.finalize_job_execution($1,$2,$3,$4,$5,$6) AS result',
        [customer, result.executionId, 'completed', 1, 1, null],
      );
      assert.equal(again.result.outcome, 'done');
      assert.equal(again.result.publication, null);
    },
  );

  await check(
    'S2B6 a scoped validation rejects an outside row and stores the serial and path of an inside row',
    async () => {
      const insideId = `imp-in-${randomUUID().slice(0, 8)}`;
      const destId = `imp-dest-${randomUUID().slice(0, 8)}`;
      const outsideId = `imp-out-${randomUUID().slice(0, 8)}`;
      const insidePath = `/S2B6 In ${randomUUID().slice(0, 6)}`;
      const outsidePath = `/S2B6 Out ${randomUUID().slice(0, 6)}`;
      const insideUnit = randomUUID();
      const outsideUnit = randomUUID();
      const roleId = randomUUID();
      const collectionId = randomUUID();
      const scopedId = randomUUID();
      const assignmentId = randomUUID();
      await admin(
        `INSERT INTO cc.org_units(customer_id,org_unit_id,org_unit_path,parent_org_unit_id,name)
         VALUES($1,$2,$3,NULL,$4),($1,$5,$6,NULL,$7)`,
        [
          customer,
          insideUnit,
          insidePath,
          'S2B6 In',
          outsideUnit,
          outsidePath,
          'S2B6 Out',
        ],
      );
      try {
        await admin('INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)', [
          roleId,
          `S2B6 validation ${randomUUID().slice(0, 8)}`,
        ]);
        for (const action of [
          'devices:read',
          'devices:write',
          'devices:bulk-actions',
        ])
          await admin(
            'INSERT INTO cc.access_role_actions(role_id,action) VALUES($1,$2)',
            [roleId, action],
          );
        await admin(
          'INSERT INTO cc.org_unit_collections(collection_id,customer_id,name) VALUES($1,$2,$3)',
          [
            collectionId,
            customer,
            `S2B6 validation ${randomUUID().slice(0, 8)}`,
          ],
        );
        await admin(
          `INSERT INTO cc.org_unit_collection_entries(collection_id,org_unit_id,include_descendants,last_known_path)
           VALUES($1,$2,true,$3)`,
          [collectionId, insideUnit, insidePath],
        );
        await admin(
          'INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled) VALUES($1,$2,$3,$4,true)',
          [
            scopedId,
            issuer,
            `s2b6-validation-${randomUUID()}`,
            'S2B6 validation scoped',
          ],
        );
        principals.push(scopedId);
        await admin(
          'INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id) VALUES($1,$2,$3,$4)',
          [assignmentId, scopedId, roleId, collectionId],
        );
        await admin('SELECT cc.recompute_access_scope($1::uuid[])', [
          [scopedId],
        ]);
        const scopedState = await adminRow(
          'SELECT permission_version,scope_revision FROM cc.application_principals WHERE id=$1',
          [scopedId],
        );
        const scopedActor = {
          id: scopedId,
          version: scopedState.permission_version,
        };
        await addFreshDevice(insideId, insidePath, 'Old note');
        await addFreshDevice(destId, insidePath, 'Old note');
        await addFreshDevice(outsideId, outsidePath, 'Old note');
        const created = await create(scopedActor);
        const result = await runImportFrame(
          created,
          csvOf([
            { deviceId: insideId, notes: 'New note' },
            {
              deviceId: destId,
              notes: 'New note',
              orgUnitPath: outsidePath,
            },
            { deviceId: outsideId, notes: 'New note' },
          ]),
          { orgUnitPaths: [insidePath, outsidePath] },
        );
        assert.deepEqual(result.finalized, {
          status: 'completed',
          successCount: 1,
          failureCount: 2,
        });
        const written = await result.store.readJson(
          resultsPath(created.jobId, result.executionId),
          1_000_000,
        );
        assert.equal(written.success.length, 1);
        assert.equal(written.failure.length, 2);
        const rows = await result.store.readJson(
          batchResultsPath(
            created.jobId,
            result.executionId,
            'validateRows',
            0,
          ),
          1_000_000,
        );
        assert.equal(rows.success.length, 1);
        assert.equal(rows.failure.length, 2);
        const success = rows.success[0][insideId];
        assert.equal(success.serialNumber, `SN-${insideId}`);
        assert.equal(success.orgUnitPath, insidePath);
        for (const id of [destId, outsideId]) {
          const failure = rows.failure.find((entry) => id in entry)[id];
          assert.equal(failure.read, false, id);
          assert.equal(failure.observedAt, null, id);
          assert.deepEqual(
            failure.reasons,
            [
              {
                column: null,
                submittedValue: null,
                reason: 'Outside your access',
              },
            ],
            id,
          );
          for (const key of [
            'serialNumber',
            'orgUnitPath',
            'status',
            'warnings',
          ])
            assert.ok(!(key in failure), `${id} leaks ${key}`);
        }
        const createdMissing = await create(scopedActor);
        const missingResult = await runImportFrame(
          createdMissing,
          csvOf([{ deviceId: insideId, notes: 'New note' }]),
          {
            orgUnitPaths: [insidePath, outsidePath],
            afterBegin: async () => {
              await admin(
                "DELETE FROM cc.access_scope_paths WHERE principal_id=$1 AND action='devices:write'",
                [scopedId],
              );
            },
          },
        );
        assert.equal(missingResult.finalized.status, 'completed-with-errors');
        const missingRows = await missingResult.store.readJson(
          batchResultsPath(
            createdMissing.jobId,
            missingResult.executionId,
            'validateRows',
            0,
          ),
          1_000_000,
        );
        assert.equal(missingRows.success.length, 0);
        assert.equal(missingRows.failure.length, 1);
        assert.deepEqual(missingRows.failure[0][insideId].reasons, [
          {
            column: null,
            submittedValue: null,
            reason: 'Outside your access',
          },
        ]);
      } finally {
        await admin(
          'DELETE FROM cc.access_assignments WHERE assignment_id=$1',
          [assignmentId],
        ).catch(() => undefined);
        await admin(
          'DELETE FROM cc.org_unit_collections WHERE collection_id=$1',
          [collectionId],
        ).catch(() => undefined);
        await admin('DELETE FROM cc.access_roles WHERE role_id=$1', [
          roleId,
        ]).catch(() => undefined);
        await admin(
          'DELETE FROM cc.org_units WHERE customer_id=$1 AND org_unit_id=ANY($2::text[])',
          [customer, [insideUnit, outsideUnit]],
        ).catch(() => undefined);
      }
    },
  );

  await check(
    'frame-to-SQL: an all-reject file finalizes completed-with-errors 0/0',
    async () => {
      const created = await create(actor);
      const result = await runImportFrame(
        created,
        csvOf([
          {
            deviceId: `imp-bad-${randomUUID().slice(0, 8)}`,
            status: 'NOT-A-STATUS',
            orgUnitPath: '/School A',
          },
        ]),
      );
      assert.deepEqual(result.finalized, {
        status: 'completed-with-errors',
        successCount: 0,
        failureCount: 0,
      });
      const row = await adminRow(
        'SELECT status,success_count,failure_count,failure FROM cc.job_executions WHERE execution_id=$1',
        [result.executionId],
      );
      assert.deepEqual(row, {
        status: 'completed-with-errors',
        success_count: 0,
        failure_count: 0,
        failure: 'request-failed',
      });
      const written = await result.store.readJson(
        resultsPath(created.jobId, result.executionId),
        1_000_000,
      );
      assert.equal(written.status, 'completed-with-errors');
      assert.equal(written.success.length, 0);
      assert.equal(written.failure.length, 0);
      assert.equal(written.outputs.counts.proposed, 0);
      assert.equal(written.outputs.counts.rejected, 1);
    },
  );

  await check(
    'frame-to-SQL: a file with no proposed or rejected row finalizes completed 0/0',
    async () => {
      const created = await create(actor);
      const result = await runImportFrame(created, csvOf([]));
      assert.deepEqual(result.finalized, {
        status: 'completed',
        successCount: 0,
        failureCount: 0,
      });
      const row = await adminRow(
        'SELECT status,success_count,failure_count,failure FROM cc.job_executions WHERE execution_id=$1',
        [result.executionId],
      );
      assert.deepEqual(row, {
        status: 'completed',
        success_count: 0,
        failure_count: 0,
        failure: null,
      });
      const written = await result.store.readJson(
        resultsPath(created.jobId, result.executionId),
        1_000_000,
      );
      assert.equal(written.status, 'completed');
      assert.equal(written.outputs.counts.proposed, 0);
      assert.equal(written.outputs.counts.rejected, 0);
    },
  );

  await check(
    'R1: real frame outputs pass the API import outputs reader for completed, all-reject, and failed',
    async () => {
      const fresh = `imp-r1-${randomUUID().slice(0, 8)}`;
      await addFreshDevice(fresh);
      const completedCreated = await create(actor);
      const completed = await runImportFrame(
        completedCreated,
        csvOf([
          { deviceId: fresh, notes: 'New note', orgUnitPath: '/School A' },
        ]),
      );
      const completedOutputs = await readExecutionImportOutputs(
        completed.store,
        completedCreated.jobId,
        completed.executionId,
        'completed',
      );
      assert.equal(completedOutputs.counts.rows, 1);
      assert.equal(completedOutputs.counts.proposed, 1);
      assert.equal(completedOutputs.source.mode, 'sync-changes');
      assert.equal(completedOutputs.source.name, 'upload.csv');

      const rejectedCreated = await create(actor);
      const rejected = await runImportFrame(
        rejectedCreated,
        csvOf([
          {
            deviceId: `imp-r1-missing-${randomUUID().slice(0, 8)}`,
            notes: 'Other',
            orgUnitPath: '/School A',
          },
        ]),
      );
      const rejectedOutputs = await readExecutionImportOutputs(
        rejected.store,
        rejectedCreated.jobId,
        rejected.executionId,
        'completed-with-errors',
      );
      assert.equal(rejectedOutputs.counts.proposed, 0);
      assert.equal(rejectedOutputs.counts.rejected, 1);

      const failedCreated = await create(actor);
      const failed = await runImportFrame(failedCreated, 'Wrong,Header\n1,2\n');
      assert.equal(failed.finalized.status, 'failed');
      const failedOutputs = await readExecutionImportOutputs(
        failed.store,
        failedCreated.jobId,
        failed.executionId,
        failed.finalized.status,
      );
      assert.equal(failedOutputs.refusal.code, 'header-refused');
    },
  );

  await check(
    'R5: accepted, running, and no-proposal cancels write no plan row or publication',
    async () => {
      const publicationCount = async (jobId) =>
        (
          await adminRow(
            'SELECT count(*)::integer AS n FROM cc.job_publications WHERE job_id=$1',
            [jobId],
          )
        ).n;
      const planCount = async (jobId) =>
        (
          await adminRow(
            'SELECT count(*)::integer AS n FROM cc.import_plans WHERE job_id=$1',
            [jobId],
          )
        ).n;
      const accepted = await create(actor);
      const beforeAccepted = await publicationCount(accepted.jobId);
      const acceptedAnswer = await call(
        'SELECT cc.cancel_import_plan($1,$2,$3,$4,$5,$6) AS result',
        [actor.id, actor.version, customer, accepted.jobId, randomUUID(), 1],
      );
      assert.equal(acceptedAnswer.outcome, 'conflict');
      assert.equal(acceptedAnswer.plan, undefined);
      assert.equal(await planCount(accepted.jobId), 0);
      assert.equal(await publicationCount(accepted.jobId), beforeAccepted);

      const running = await create(actor);
      const runningRow = await adminRow(
        'SELECT cc.create_job_execution($1,$2,$3,$4,$5) AS result',
        [customer, running.jobId, 'start', randomUUID(), ['validateRows']],
      );
      const runningExecution = runningRow.result.executionId;
      await admin('SELECT cc.start_job_execution_step($1,$2,$3,$4)', [
        customer,
        runningExecution,
        'validateRows',
        [1],
      ]);
      const beforeRunning = await publicationCount(running.jobId);
      const runningAnswer = await call(
        'SELECT cc.cancel_import_plan($1,$2,$3,$4,$5,$6) AS result',
        [actor.id, actor.version, customer, running.jobId, runningExecution, 1],
      );
      assert.equal(runningAnswer.outcome, 'conflict');
      assert.equal(runningAnswer.plan, undefined);
      assert.equal(await planCount(running.jobId), 0);
      assert.equal(await publicationCount(running.jobId), beforeRunning);

      const zero = await create(actor);
      await execution(zero.jobId, ['validateRows'], 1, 0);
      const beforeZero = await publicationCount(zero.jobId);
      const zeroAnswer = await call(
        'SELECT cc.cancel_import_plan($1,$2,$3,$4,$5,$6) AS result',
        [
          actor.id,
          actor.version,
          customer,
          zero.jobId,
          '00000000-0000-0000-0000-000000000000',
          1,
        ],
      );
      assert.equal(zeroAnswer.outcome, 'conflict');
      assert.equal(zeroAnswer.plan, undefined);
      assert.equal(await planCount(zero.jobId), 0);
      assert.equal(await publicationCount(zero.jobId), beforeZero);
    },
  );

  await check(
    'the read answers the job, its execution, and no plan before the finish',
    async () => {
      const created = await create(actor);
      const read = await call(
        'SELECT cc.read_import_job($1,$2,$3,$4) AS result',
        [actor.id, actor.version, customer, created.displayId],
      );
      assert.equal(read.jobId, created.jobId);
      assert.equal(read.type, 'deviceImportValidate');
      assert.equal(read.plan, null);
      assert.equal(read.execution, null);
    },
  );

  await check(
    'the read answers the open plan of a finished execution',
    async () => {
      const created = await create(actor);
      await execution(created.jobId, ['validateRows'], 1, 0);
      const read = await call(
        'SELECT cc.read_import_job($1,$2,$3,$4) AS result',
        [actor.id, actor.version, customer, created.displayId],
      );
      assert.equal(read.plan.revision, 1);
      assert.equal(read.plan.state, 'open');
      assert.equal(read.plan.planId, read.execution.executionId);
      assert.match(read.plan.expiresAt, /Z$/);
      assert.equal(read.execution.status, 'completed');
    },
  );

  await check('a job of another customer answers null', async () => {
    const created = await create(actor);
    const read = await call(
      'SELECT cc.read_import_job($1,$2,$3,$4) AS result',
      [actor.id, actor.version, 'C0importother', created.displayId],
    );
    assert.equal(read, null);
  });

  await check('the cancel writes one plan row and one event', async () => {
    const created = await create(actor);
    const executionId = await execution(created.jobId, ['validateRows'], 1, 0);
    const events = (
      await adminRow(
        'SELECT count(*)::integer AS n FROM cc.job_publications WHERE job_id=$1',
        [created.jobId],
      )
    ).n;
    const answer = await call(
      'SELECT cc.cancel_import_plan($1,$2,$3,$4,$5,$6) AS result',
      [actor.id, actor.version, customer, created.jobId, executionId, 1],
    );
    assert.equal(answer.outcome, 'cancelled');
    assert.equal(answer.plan.revision, 2);
    assert.equal(answer.plan.state, 'cancelled');
    const plans = await admin(
      'SELECT revision,state,changed_by FROM cc.import_plans WHERE job_id=$1',
      [created.jobId],
    );
    assert.equal(plans.length, 1);
    assert.equal(plans[0].revision, 2);
    assert.equal(plans[0].state, 'cancelled');
    assert.equal(plans[0].changed_by, actor.id);
    assert.ok(
      (
        await adminRow(
          'SELECT count(*)::integer AS n FROM cc.job_publications WHERE job_id=$1',
          [created.jobId],
        )
      ).n > events,
    );
  });

  await check(
    'a repeated cancel answers cancelled and writes no second row',
    async () => {
      const created = await create(actor);
      const executionId = await execution(
        created.jobId,
        ['validateRows'],
        1,
        0,
      );
      await call('SELECT cc.cancel_import_plan($1,$2,$3,$4,$5,$6) AS result', [
        actor.id,
        actor.version,
        customer,
        created.jobId,
        executionId,
        1,
      ]);
      const again = await call(
        'SELECT cc.cancel_import_plan($1,$2,$3,$4,$5,$6) AS result',
        [actor.id, actor.version, customer, created.jobId, executionId, 2],
      );
      assert.equal(again.outcome, 'cancelled');
      assert.equal(again.plan.revision, 2);
    },
  );

  await check('a stale revision answers conflict', async () => {
    const created = await create(actor);
    await execution(created.jobId, ['validateRows'], 1, 0);
    const executionId = (
      await adminRow(
        'SELECT execution_id FROM cc.job_executions WHERE job_id=$1 ORDER BY number DESC LIMIT 1',
        [created.jobId],
      )
    ).execution_id;
    // The open plan is the absence of a row and revision 1. A caller that holds revision 2 must not
    // win: it answers conflict and writes nothing (G15).
    const conflict = await call(
      'SELECT cc.cancel_import_plan($1,$2,$3,$4,$5,$6) AS result',
      [actor.id, actor.version, customer, created.jobId, executionId, 2],
    );
    assert.equal(conflict.outcome, 'conflict');
    assert.equal(conflict.plan.revision, 1);
    assert.equal(
      (
        await adminRow(
          'SELECT count(*)::integer AS n FROM cc.import_plans WHERE job_id=$1',
          [created.jobId],
        )
      ).n,
      0,
    );
  });

  await check(
    'a plan id that is not the latest execution answers conflict',
    async () => {
      const created = await create(actor);
      await execution(created.jobId, ['validateRows'], 1, 0);
      const wrongPlan = await call(
        'SELECT cc.cancel_import_plan($1,$2,$3,$4,$5,$6) AS result',
        [actor.id, actor.version, customer, created.jobId, randomUUID(), 1],
      );
      assert.equal(wrongPlan.outcome, 'conflict');
    },
  );

  await check('an expired plan answers expired', async () => {
    const created = await create(actor);
    const executionId = await execution(created.jobId, ['validateRows'], 1, 0);
    // `finished_at` of a terminal execution is write-once, so the aged fixture inserts its own
    // terminal row. The expiry rule reads the latest execution and nothing else.
    const agedExecution = randomUUID();
    await admin(
      `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,
        folder_path,status,success_count,failure_count,started_at,finished_at,run_subject)
       VALUES($1,$2,2,'start',$3,$4,'completed',1,0,
         clock_timestamp()-interval '3 hours',clock_timestamp()-interval '2 hours',(SELECT requested_by FROM cc.jobs WHERE job_id=$2))`,
      [
        agedExecution,
        created.jobId,
        randomUUID(),
        `${created.jobId}/${agedExecution}`,
      ],
    );
    const latest = (
      await adminRow(
        'SELECT execution_id FROM cc.job_executions WHERE job_id=$1 ORDER BY number DESC LIMIT 1',
        [created.jobId],
      )
    ).execution_id;
    const answer = await call(
      'SELECT cc.cancel_import_plan($1,$2,$3,$4,$5,$6) AS result',
      [actor.id, actor.version, customer, created.jobId, latest, 1],
    );
    assert.equal(answer.outcome, 'expired');
    assert.equal(
      (
        await adminRow(
          'SELECT count(*)::integer AS n FROM cc.import_plans WHERE job_id=$1',
          [created.jobId],
        )
      ).n,
      0,
    );
    assert.equal(executionId.length > 0, true);
  });

  await check('the requester only cancels', async () => {
    const created = await create(actor);
    const executionId = await execution(created.jobId, ['validateRows'], 1, 0);
    const other = { id: await principal('IMP other requester') };
    other.version = (
      await adminRow(
        'SELECT permission_version FROM cc.application_principals WHERE id=$1',
        [other.id],
      )
    ).permission_version;
    // The other principal sees the job (jobs:read) but did not request it.
    await admin(
      'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
      [other.id, 'jobs:read', JSON.stringify({ kind: 'platform' })],
    );
    const answer = await call(
      'SELECT cc.cancel_import_plan($1,$2,$3,$4,$5,$6) AS result',
      [other.id, other.version, customer, created.jobId, executionId, 1],
    );
    assert.equal(answer.outcome, 'not-found');
    assert.equal(
      (
        await adminRow(
          'SELECT count(*)::integer AS n FROM cc.import_plans WHERE job_id=$1',
          [created.jobId],
        )
      ).n,
      0,
    );
  });

  await check(
    'an audit:read holder sees the job and cannot cancel it',
    async () => {
      const created = await create(actor);
      const executionId = await execution(
        created.jobId,
        ['validateRows'],
        1,
        0,
      );
      const auditor = { id: await principal('IMP audit reader') };
      // Only audit:read at platform scope remains on this principal.
      await admin(
        "DELETE FROM cc.application_grants WHERE principal_id=$1 AND action<>'audit:read'",
        [auditor.id],
      );
      await admin(
        `INSERT INTO cc.application_grants(principal_id,action,scope)
       VALUES($1,'audit:read','{"kind":"platform"}'::jsonb)`,
        [auditor.id],
      );
      auditor.version = (
        await adminRow(
          'SELECT permission_version FROM cc.application_principals WHERE id=$1',
          [auditor.id],
        )
      ).permission_version;
      assert.equal(
        (
          await adminRow('SELECT cc.job_visible($1,$2,$3,$4) AS visible', [
            auditor.id,
            auditor.version,
            customer,
            actor.id,
          ])
        ).visible,
        true,
        'The audit grant sees the job of another person.',
      );
      const answer = await call(
        'SELECT cc.cancel_import_plan($1,$2,$3,$4,$5,$6) AS result',
        [auditor.id, auditor.version, customer, created.jobId, executionId, 1],
      );
      assert.equal(answer.outcome, 'not-found');
      assert.equal(
        (
          await adminRow(
            'SELECT count(*)::integer AS n FROM cc.import_plans WHERE job_id=$1',
            [created.jobId],
          )
        ).n,
        0,
      );
    },
  );

  await check(
    'a grant removal during the wait answers forbidden and writes nothing',
    async () => {
      const waiter = { id: await principal('IMP disabled waiter') };
      waiter.version = (
        await adminRow(
          'SELECT permission_version FROM cc.application_principals WHERE id=$1',
          [waiter.id],
        )
      ).permission_version;
      const created = await create(waiter);
      const executionId = await execution(
        created.jobId,
        ['validateRows'],
        1,
        0,
      );
      jobs.push(created.jobId);
      const holder = await connect('cc-migrator', 'cc-app');
      let pending = null;
      try {
        const holderPid = (await holder.query('SELECT pg_backend_pid() AS pid'))
          .rows[0].pid;
        const waiterPid = (
          await runtime.query('SELECT pg_backend_pid() AS pid')
        ).rows[0].pid;
        await holder.query('BEGIN');
        await holder.query('SELECT 1 FROM cc.jobs WHERE job_id=$1 FOR UPDATE', [
          created.jobId,
        ]);
        pending = call(
          'SELECT cc.cancel_import_plan($1,$2,$3,$4,$5,$6) AS result',
          [waiter.id, waiter.version, customer, created.jobId, executionId, 1],
        ).then(
          (value) => ({ value, error: null }),
          (error) => ({ value: undefined, error }),
        );
        await waitForBlock(waiterPid, holderPid);
        await admin(
          "DELETE FROM cc.application_grants WHERE principal_id=$1 AND action='devices:write'",
          [waiter.id],
        );
        await holder.query('COMMIT');
        const settled = await pending;
        pending = null;
        assert.equal(settled.error, null, String(settled.error?.message));
        assert.equal(settled.value.outcome, 'forbidden');
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::integer AS n FROM cc.import_plans WHERE job_id=$1',
              [created.jobId],
            )
          ).n,
          0,
        );
      } finally {
        await pending?.catch(() => undefined);
        await holder.query('ROLLBACK').catch(() => undefined);
        await holder.end().catch(() => undefined);
      }
    },
  );

  await check(
    'the runtime holds the read and the cancel and no write',
    async () => {
      const grants = await admin(
        `SELECT p.proname,has_function_privilege('cc-app',p.oid,'EXECUTE') AS granted
         FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
        WHERE n.nspname='cc' AND p.proname IN
          ('read_import_job','cancel_import_plan','finish_job_execution_batch','finalize_job_execution')
        ORDER BY p.proname`,
      );
      const byName = Object.fromEntries(
        grants.map((row) => [row.proname, row.granted]),
      );
      assert.equal(byName.read_import_job, true);
      assert.equal(byName.cancel_import_plan, true);
      await assert.rejects(
        runtime.query(
          'INSERT INTO cc.import_plans(job_id,revision,state,changed_by,changed_at) VALUES($1,2,$2,$3,now())',
          [jobs.at(-1), 'cancelled', actor.id],
        ),
        (error) => error.code === '42501',
      );
    },
  );

  for (const directory of frameDirectories)
    await rm(directory, { recursive: true, force: true }).catch(
      () => undefined,
    );

  // The fixture cleanup, as the other suites of the lane do.
  await clearJobs(admin, 'job_id=ANY($1::uuid[])', [jobs]).catch(
    () => undefined,
  );
  await admin(
    'DELETE FROM cc.application_principals WHERE id=ANY($1::uuid[])',
    [principals],
  ).catch(() => undefined);
  if (connectionState?.active !== true)
    await admin(
      'UPDATE cc.google_connection SET active=false WHERE singleton',
    ).catch(() => undefined);
  if (failures.length)
    throw new Error(`import validation jobs: ${failures.join(' | ')}`);
  return results;
}
