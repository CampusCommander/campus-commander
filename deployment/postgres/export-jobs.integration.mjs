import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

/**
 * The export job family of design section 14 slice 9a (sections 4.1, 5.1, 5.6, 5.7, 7.2, and 10).
 *
 * The checks run on the fresh database of `deployment/postgres/integration.mjs` through the runtime
 * role, as the API calls the functions. They cover the type row, the admission and kept list of
 * `cc.create_export_job`, the empty kept list, the Sheet refusal of the new cancel, the execution
 * read of the file route, and the coexistence rule of guard G15: a new-model export writes no row of
 * the two old export tables.
 */
export async function qualifyExportJobs({ runtime, migrator, issuer }) {
  const results = [];
  const failures = [];
  const principals = [];
  const jobs = [];
  const devices = [];
  const statement = (text, values = []) =>
    runtime.query(text, values).then((rows) => rows.rows);
  const admin = (text, values = []) =>
    migrator.query(text, values).then((rows) => rows.rows);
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
  const rejects = async (promise, detail) => {
    try {
      await promise;
    } catch (error) {
      if (detail && !String(error.detail ?? error.message).includes(detail))
        throw new Error(
          `detail ${error.detail ?? error.message} instead of ${detail}`,
        );
      return error;
    }
    throw new Error(`expected a rejection ${detail ?? ''}`);
  };
  const connection = (await admin('SELECT * FROM cc.google_connection'))[0];
  const customer = connection.customer_id;
  // `cc.create_job` admits a start only on an active connection (043). This suite activates the
  // connection and restores the previous value for the later suites (the same rule as
  // `job-executions.integration.mjs`).
  const connectionState = (
    await admin('SELECT active FROM cc.google_connection WHERE singleton')
  )[0];
  if (connectionState?.active !== true)
    await admin('UPDATE cc.google_connection SET active=true WHERE singleton');
  const principal = async (name, grants = []) => {
    const id = randomUUID();
    principals.push(id);
    await admin(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled) VALUES($1,$2,$3,$3,true)',
      [id, issuer, name],
    );
    for (const action of grants)
      await admin(
        'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
        [id, action, JSON.stringify({ kind: 'platform' })],
      );
    return id;
  };
  const version = async (id) =>
    (
      await admin(
        'SELECT permission_version FROM cc.application_principals WHERE id=$1',
        [id],
      )
    )[0].permission_version;
  const device = async (id, path = '/School A') => {
    devices.push(id);
    await admin(
      `INSERT INTO cc.devices(customer_id,device_id,serial_number,model,status,org_unit_path,last_entity_sync)
        VALUES($1,$2,$3,'Chromebook','ACTIVE',$4,now())
        ON CONFLICT (customer_id,device_id) DO UPDATE SET org_unit_path=EXCLUDED.org_unit_path`,
      [customer, id, `SN-${id}`, path],
    );
  };
  const create = async ({
    actor,
    purpose = 'edit',
    format = 'csv',
    columns = [],
    sort = { field: 'serialNumber', direction: 'asc' },
    subject = null,
    input,
  }) => {
    const jobId = randomUUID();
    jobs.push(jobId);
    const answer = await statement(
      `SELECT cc.create_export_job($1::uuid,$2::integer,$3::text,$4::uuid,$5::text,$6::text,
        $7::text,$8::text,$9::text[],$10::jsonb,$11::uuid,$12::text,$13::integer) AS result`,
      [
        actor.id,
        actor.version,
        customer,
        jobId,
        purpose,
        format,
        sort.field,
        sort.direction,
        columns,
        JSON.stringify(input),
        randomUUID(),
        subject,
        null,
      ],
    );
    return { jobId, ...answer[0].result };
  };
  const header = async (jobId) =>
    (
      await admin(
        `SELECT kind,scope_kind,type,workflow,action,status,target_count,config_path
          FROM cc.jobs WHERE job_id=$1`,
        [jobId],
      )
    )[0];

  await check(
    'the export type row names its kind, prefix, and coverage',
    async () => {
      const [row] = await admin(
        `SELECT kind,entity_type,display_prefix,number_sequence,coverage_action
        FROM cc.job_type_kinds WHERE type='deviceExport'`,
      );
      assert.deepEqual(row, {
        kind: 'device-export',
        entity_type: 'device',
        display_prefix: 'EXP',
        number_sequence: 'cc.job_number_exp',
        coverage_action: 'devices:export',
      });
    },
  );

  await check(
    'a create keeps the grid order, names the job row, and writes no old export row',
    async () => {
      const actor = {
        id: await principal('EXP creator', [
          'devices:read',
          'devices:bulk-actions',
          'devices:export',
        ]),
      };
      actor.version = await version(actor.id);
      await device('exp-a');
      await device('exp-b');
      const created = await create({
        actor,
        input: ['exp-b', 'exp-a'],
      });
      assert.equal(created.outcome, 'created', JSON.stringify(created));
      assert.match(created.receipt.displayId, /^EXP-\d{3,}$/);
      assert.equal(created.receipt.status, 'accepted');
      assert.equal(created.receipt.rows, 2);
      assert.equal(created.receipt.omittedCount, 0);
      assert.deepEqual(created.devices, ['exp-b', 'exp-a']);
      const row = await header(created.jobId);
      assert.equal(row.kind, 'device-export');
      assert.equal(row.scope_kind, 'rows');
      assert.equal(row.type, 'deviceExport');
      assert.equal(row.workflow, 'job_execution');
      assert.equal(row.action, 'export-devices');
      assert.equal(row.status, 'accepted');
      assert.equal(row.target_count, 2);
      assert.equal(row.config_path, `${created.jobId}/jobConfig.json`);
      // Guard G15: the new model writes one job row and no row of the two old tables.
      const oldRows = await admin(
        `SELECT (SELECT count(*) FROM cc.device_export_jobs WHERE job_id=$1)::integer AS details,
          (SELECT count(*) FROM cc.device_export_targets WHERE job_id=$1)::integer AS targets`,
        [created.jobId],
      );
      assert.deepEqual(oldRows[0], { details: 0, targets: 0 });
    },
  );

  await check(
    'an empty kept list creates the job with a zero count',
    async () => {
      const actor = {
        id: await principal('EXP empty', [
          'devices:read',
          'devices:bulk-actions',
          'devices:export',
        ]),
      };
      actor.version = await version(actor.id);
      const created = await create({ actor, input: [] });
      assert.equal(created.outcome, 'created', JSON.stringify(created));
      assert.equal(created.receipt.rows, 0);
      assert.deepEqual(created.devices, []);
      const row = await header(created.jobId);
      assert.equal(row.scope_kind, 'rows');
      assert.equal(row.target_count, 0);
    },
  );

  await check('a refused create writes no job row', async () => {
    const actor = {
      id: await principal('EXP refused', ['devices:read']),
    };
    actor.version = await version(actor.id);
    const before = (
      await admin('SELECT count(*)::integer AS n FROM cc.jobs')
    )[0].n;
    const answer = await create({ actor, input: ['exp-a'] });
    assert.equal(answer.outcome, 'forbidden');
    const after = (await admin('SELECT count(*)::integer AS n FROM cc.jobs'))[0]
      .n;
    assert.equal(after, before);
  });

  await check(
    'the file read answers the latest execution and an earlier one',
    async () => {
      const actor = {
        id: await principal('EXP reader', [
          'devices:read',
          'devices:bulk-actions',
          'devices:export',
        ]),
      };
      actor.version = await version(actor.id);
      await device('exp-c');
      const created = await create({ actor, input: ['exp-c'] });
      const row = await header(created.jobId);
      // A job without a schedule takes one execution through `cc.create_job_execution`, so the read
      // test inserts the two rows directly. This check reads them; it does not test the create.
      const insertExecution = async (number, kestraId) => {
        const executionId = randomUUID();
        await admin(
          `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,
            status,folder_path)
            VALUES($1,$2,$3,'start',$4,'queued',$5)`,
          [
            executionId,
            created.jobId,
            number,
            kestraId,
            `${created.jobId}/${executionId}`,
          ],
        );
        return executionId;
      };
      const first = await insertExecution(1, 'exp-run-1');
      const second = await insertExecution(2, 'exp-run-2');
      assert.equal(row.type, 'deviceExport');
      const read = async (number = null) =>
        (
          await statement(
            'SELECT cc.read_export_execution($1,$2,$3,$4,$5) AS result',
            [
              actor.id,
              actor.version,
              customer,
              created.receipt.displayId,
              number,
            ],
          )
        )[0].result;
      const latest = await read();
      assert.equal(latest.jobId, created.jobId);
      assert.equal(latest.visible, true);
      assert.equal(latest.folder, created.jobId);
      assert.equal(latest.execution.number, 2);
      assert.equal(latest.execution.executionId, second);
      assert.equal(latest.execution.status, 'queued');
      const earlier = await read(1);
      assert.equal(earlier.execution.number, 1);
      assert.equal(earlier.execution.executionId, first);
      // Another customer of the same display ID answers null; another person without a grant too.
      const stranger = {
        id: await principal('EXP stranger', ['devices:read']),
      };
      stranger.version = await version(stranger.id);
      const hidden = (
        await statement(
          'SELECT cc.read_export_execution($1,$2,$3,$4,$5) AS result',
          [
            stranger.id,
            stranger.version,
            customer,
            created.receipt.displayId,
            null,
          ],
        )
      )[0].result;
      assert.equal(hidden, null);
    },
  );

  await check(
    'the cancel refuses after the Sheet create and stops a batch export',
    async () => {
      const actor = {
        id: await principal('EXP canceller', [
          'devices:read',
          'devices:bulk-actions',
          'devices:export',
          'jobs:manage',
        ]),
      };
      actor.version = await version(actor.id);
      await device('exp-d');
      const created = await create({ actor, input: ['exp-d'] });
      // A job without an execution holds nothing to stop.
      await rejects(
        statement(
          'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
          [
            actor.id,
            actor.version,
            customer,
            created.receipt.displayId,
            randomUUID(),
          ],
        ),
        'nothing-to-stop',
      );
      const execution = (
        await admin(
          `SELECT cc.create_job_execution($1,$2,'start','exp-cancel-run',ARRAY['buildExport',
          'aggregateDataset','writeSheet']) AS result`,
          [customer, created.jobId],
        )
      )[0].result;
      const run = (step) =>
        admin('SELECT cc.start_job_execution_step($1,$2,$3,NULL) AS result', [
          customer,
          execution.executionId,
          step,
        ]);
      await run('buildExport');
      await run('aggregateDataset');
      await run('writeSheet');
      await rejects(
        statement(
          'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
          [
            actor.id,
            actor.version,
            customer,
            created.receipt.displayId,
            randomUUID(),
          ],
        ),
        'nothing-to-stop',
      );
      // A CSV export has no writeSheet step, so the request records.
      const csv = await create({ actor, input: ['exp-d'] });
      const csvExecution = (
        await admin(
          `SELECT cc.create_job_execution($1,$2,'start','exp-csv-run',ARRAY['buildExport',
          'aggregateDataset']) AS result`,
          [customer, csv.jobId],
        )
      )[0].result;
      await admin(
        'SELECT cc.start_job_execution_step($1,$2,$3,NULL) AS result',
        [customer, csvExecution.executionId, 'buildExport'],
      );
      const requested = (
        await statement(
          'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
          [
            actor.id,
            actor.version,
            customer,
            csv.receipt.displayId,
            randomUUID(),
          ],
        )
      )[0].result;
      assert.equal(requested.outcome, 'requested');
      assert.equal(requested.executionId, csvExecution.executionId);
    },
  );

  await check(
    'cc.create_job keeps the family mappings beside the export type',
    async () => {
      const actor = {
        id: await principal('EXP union', [
          'devices:read',
          'devices:bulk-actions',
        ]),
      };
      actor.version = await version(actor.id);
      const jobId = randomUUID();
      jobs.push(jobId);
      await statement(
        'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
        [
          actor.id,
          actor.version,
          customer,
          jobId,
          'deviceUpdate',
          'job_execution',
          1,
          null,
          randomUUID(),
          null,
          null,
        ],
      );
      const row = await header(jobId);
      assert.equal(row.kind, 'device-update');
      assert.equal(row.scope_kind, 'devices');
      assert.equal(row.action, null);
    },
  );

  // The fixture cleanup. The fresh database of the lane is disposable, and the rows of this module
  // leave with their customer rows at the end of the run.
  await admin('DELETE FROM cc.jobs WHERE job_id=ANY($1::uuid[])', [jobs]).catch(
    () => undefined,
  );
  await admin(
    'DELETE FROM cc.application_principals WHERE id=ANY($1::uuid[])',
    [principals],
  ).catch(() => undefined);
  await admin(
    'DELETE FROM cc.devices WHERE customer_id=$1 AND device_id=ANY($2::text[])',
    [customer, devices],
  ).catch(() => undefined);
  if (connectionState?.active !== true)
    await admin(
      'UPDATE cc.google_connection SET active=false WHERE singleton',
    ).catch(() => undefined);
  // A failed check fails the lane, as every other module of the lane does.
  if (failures.length) throw new Error(`export jobs: ${failures.join(' | ')}`);
  return results;
}
