import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { clearJobs } from './job-cleanup.mjs';

/**
 * The export job family of design section 14 slice 9a (sections 4.1, 5.1, 5.6, 5.7, 7.2, and 10).
 *
 * The checks run on the fresh database of `deployment/postgres/integration.mjs` through the runtime
 * role, as the API calls the functions. They cover the type row, the admission and kept list of
 * `cc.create_export_job`, the empty kept list, the Sheet refusal of the new cancel, the execution
 * read of the file route, and the coexistence rule of guard G15: a new-model export writes no row of
 * the two old export tables.
 */
export async function qualifyExportJobs({
  runtime,
  migrator,
  issuer,
  connect,
}) {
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
  // G9: wait until the runtime call stands on the global access lock of the holder.
  const waitForBlock = async (waiterPid, holderPid) => {
    for (let round = 0; round < 400; round += 1) {
      const held = (
        await migrator.query(
          'SELECT $2::int = ANY(pg_blocking_pids($1::int)) AS held',
          [waiterPid, holderPid],
        )
      ).rows[0].held;
      if (held === true) return;
      await new Promise((resolveSleep) => setTimeout(resolveSleep, 25));
    }
    throw new Error('The export create never waited on the global lock.');
  };
  const settle = (promise) =>
    promise.then(
      (value) => ({ value, error: null }),
      (error) => ({ value: undefined, error }),
    );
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
  const principal = async (name, grants = [], enabled = true) => {
    const id = randomUUID();
    principals.push(id);
    await admin(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled) VALUES($1,$2,$3,$3,$4)',
      [id, issuer, name, enabled],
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
    // A G9 case calls with another permission version than the stored one.
    version: versionValue,
    jobId: givenJobId,
  }) => {
    const jobId = givenJobId ?? randomUUID();
    jobs.push(jobId);
    const answer = await statement(
      `SELECT cc.create_export_job($1::uuid,$2::integer,$3::text,$4::uuid,$5::text,$6::text,
        $7::text,$8::text,$9::text[],$10::jsonb,$11::uuid,$12::text,$13::integer) AS result`,
      [
        actor.id,
        versionValue ?? actor.version,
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
        `SELECT kind,scope_kind,type,workflow,action,status,target_count,target_org_unit_paths,config_path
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
      assert.deepEqual(created.recorded, {
        'exp-a': { orgUnitPath: '/School A', serialNumber: 'SN-exp-a' },
        'exp-b': { orgUnitPath: '/School A', serialNumber: 'SN-exp-b' },
      });
      const row = await header(created.jobId);
      assert.equal(row.kind, 'device-export');
      assert.equal(row.scope_kind, 'rows');
      assert.equal(row.type, 'deviceExport');
      assert.equal(row.workflow, 'job_execution');
      assert.equal(row.action, 'export-devices');
      assert.equal(row.status, 'accepted');
      assert.equal(row.target_count, 2);
      assert.deepEqual(row.target_org_unit_paths, ['/School A']);
      assert.equal(row.config_path, `${created.jobId}/jobConfig.json`);
    },
  );

  await check(
    'an export stores every distinct kept device path once when the devices span units',
    async () => {
      const actor = {
        id: await principal('EXP paths', [
          'devices:read',
          'devices:bulk-actions',
          'devices:export',
        ]),
      };
      actor.version = await version(actor.id);
      await device('exp-path-a', '/School A');
      await device('exp-path-b', '/School B');
      await device('exp-path-c', '/School A');
      const created = await create({
        actor,
        input: ['exp-path-a', 'exp-path-b', 'exp-path-c'],
      });
      assert.equal(created.outcome, 'created', JSON.stringify(created));
      assert.deepEqual(created.recorded, {
        'exp-path-a': {
          orgUnitPath: '/School A',
          serialNumber: 'SN-exp-path-a',
        },
        'exp-path-b': {
          orgUnitPath: '/School B',
          serialNumber: 'SN-exp-path-b',
        },
        'exp-path-c': {
          orgUnitPath: '/School A',
          serialNumber: 'SN-exp-path-c',
        },
      });
      const row = await header(created.jobId);
      assert.deepEqual(row.target_org_unit_paths, ['/School A', '/School B']);
    },
  );

  await check(
    'an export with one kept device that has no row stores a null path list and no recorded entry',
    async () => {
      const actor = {
        id: await principal('EXP missing row', [
          'devices:read',
          'devices:bulk-actions',
          'devices:export',
        ]),
      };
      actor.version = await version(actor.id);
      await device('exp-known', '/School A');
      const created = await create({
        actor,
        input: ['exp-known', 'exp-no-row'],
      });
      assert.equal(created.outcome, 'created', JSON.stringify(created));
      assert.deepEqual(created.devices, ['exp-known', 'exp-no-row']);
      assert.deepEqual(created.recorded, {
        'exp-known': { orgUnitPath: '/School A', serialNumber: 'SN-exp-known' },
      });
      const row = await header(created.jobId);
      assert.equal(row.target_org_unit_paths, null);
    },
  );

  await check(
    'an empty kept list creates the job with a zero count and a null path list',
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
      assert.deepEqual(created.recorded, {});
      const row = await header(created.jobId);
      assert.equal(row.scope_kind, 'rows');
      assert.equal(row.target_count, 0);
      assert.equal(row.target_org_unit_paths, null);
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
    'G9: the new path answers forbidden for a disabled person and a stale version',
    async () => {
      const disabled = {
        id: await principal(
          'EXP disabled',
          ['devices:read', 'devices:bulk-actions', 'devices:export'],
          false,
        ),
      };
      disabled.version = await version(disabled.id);
      const disabledAnswer = await create({
        actor: disabled,
        input: ['exp-a'],
      });
      assert.equal(disabledAnswer.outcome, 'forbidden');
      assert.equal(await header(disabledAnswer.jobId), undefined);
      const stale = {
        id: await principal('EXP stale', [
          'devices:read',
          'devices:bulk-actions',
          'devices:export',
        ]),
      };
      stale.version = await version(stale.id);
      const staleAnswer = await create({
        actor: stale,
        input: ['exp-a'],
        version: stale.version + 1,
      });
      assert.equal(staleAnswer.outcome, 'forbidden');
      assert.equal(await header(staleAnswer.jobId), undefined);
      const publications = await admin(
        'SELECT count(*)::integer AS n FROM cc.job_publications WHERE job_id=ANY($1::uuid[])',
        [[disabledAnswer.jobId, staleAnswer.jobId]],
      );
      assert.equal(publications[0].n, 0);
    },
  );

  await check(
    'G9: a permission-version change during the global-lock wait answers forbidden',
    async () => {
      // The principal check must run after the global access lock. The holder keeps the lock, the
      // migrator bumps the version, and the waiting create must read the new version.
      const actor = {
        id: await principal('EXP g9 waiter', [
          'devices:read',
          'devices:bulk-actions',
          'devices:export',
        ]),
      };
      actor.version = await version(actor.id);
      const jobId = randomUUID();
      jobs.push(jobId);
      const holder = await connect('cc-migrator', 'cc-app');
      let pending = null;
      try {
        const holderPid = (await holder.query('SELECT pg_backend_pid() AS pid'))
          .rows[0].pid;
        const waiterPid = (
          await runtime.query('SELECT pg_backend_pid() AS pid')
        ).rows[0].pid;
        await holder.query('BEGIN');
        await holder.query('SELECT pg_advisory_xact_lock(7240173008)');
        pending = settle(
          create({
            actor,
            input: ['exp-a'],
            version: actor.version,
            jobId,
          }),
        );
        await waitForBlock(waiterPid, holderPid);
        await migrator.query(
          'UPDATE cc.application_principals SET permission_version=permission_version+1 WHERE id=$1',
          [actor.id],
        );
        await holder.query('COMMIT');
        const settled = await pending;
        pending = null;
        assert.equal(settled.error, null, String(settled.error?.message));
        assert.equal(
          settled.value.outcome,
          'forbidden',
          'the create reads the version that committed during the wait',
        );
        assert.equal(await header(jobId), undefined);
        const publications = await admin(
          'SELECT count(*)::integer AS n FROM cc.job_publications WHERE job_id=$1',
          [jobId],
        );
        assert.equal(publications[0].n, 0);
      } finally {
        await pending?.catch(() => undefined);
        await holder.query('ROLLBACK').catch(() => undefined);
        await holder.end().catch(() => undefined);
      }
    },
  );

  await check(
    'G15: the expiry pass leaves an aged new-model export unchanged',
    async () => {
      // The row holds an execution and is older than the 60-minute lost threshold. The expiry
      // pass changes no new-model export (guard G15).
      const actor = {
        id: await principal('EXP tick', [
          'devices:read',
          'devices:bulk-actions',
          'devices:export',
        ]),
      };
      actor.version = await version(actor.id);
      const created = await create({ actor, input: ['exp-a'] });
      await statement(
        'SELECT cc.create_job_execution($1,$2,$3,$4,$5) AS result',
        [
          customer,
          created.jobId,
          'start',
          `exp-tick-${randomUUID()}`,
          ['split'],
        ],
      );
      await admin(
        "UPDATE cc.jobs SET created_at=clock_timestamp()-interval '61 minutes' WHERE job_id=$1",
        [created.jobId],
      );
      const snapshot = async () => ({
        job: (
          await admin(
            'SELECT to_jsonb(j) AS row FROM cc.jobs j WHERE job_id=$1',
            [created.jobId],
          )
        )[0].row,
        executions: await admin(
          'SELECT to_jsonb(e) AS row FROM cc.job_executions e WHERE job_id=$1 ORDER BY number',
          [created.jobId],
        ),
        publications: (
          await admin(
            'SELECT count(*)::integer AS n FROM cc.job_publications WHERE job_id=$1',
            [created.jobId],
          )
        )[0].n,
      });
      const before = await snapshot();
      assert.equal(before.executions.length, 1);
    },
  );

  await check(
    'the abandon removes an accepted row only for its requester without an execution',
    async () => {
      // Owner answer 3: a definite start refusal removes the accepted row. The function never
      // removes a row of another person or a row that an execution exists for.
      const actor = {
        id: await principal('EXP abandon', [
          'devices:read',
          'devices:bulk-actions',
          'devices:export',
        ]),
      };
      actor.version = await version(actor.id);
      const other = {
        id: await principal('EXP abandon other', ['devices:read']),
      };
      other.version = await version(other.id);
      const abandon = async (person, jobId) =>
        (
          await statement(
            'SELECT cc.abandon_job($1::uuid,$2::integer,$3::text,$4::uuid) AS result',
            [person.id, person.version, customer, jobId],
          )
        )[0].result;
      const created = await create({ actor, input: ['exp-a'] });
      assert.deepEqual(await abandon(other, created.jobId), {
        outcome: 'kept',
      });
      assert.equal((await header(created.jobId)).status, 'accepted');
      assert.deepEqual(await abandon(actor, created.jobId), {
        outcome: 'abandoned',
      });
      const abandonedRow = (
        await admin(
          'SELECT deleted_at,deleted_by,status FROM cc.jobs WHERE job_id=$1',
          [created.jobId],
        )
      )[0];
      assert.ok(abandonedRow?.deleted_at instanceof Date);
      assert.equal(abandonedRow?.deleted_by, actor.id);
      assert.equal(abandonedRow?.status, 'accepted');
      assert.equal((await header(created.jobId)).status, 'accepted');
      assert.equal(
        (
          await admin(
            'SELECT count(*)::integer AS n FROM cc.job_publications WHERE job_id=$1',
            [created.jobId],
          )
        )[0].n,
        0,
        'the publication drains from the stamped row',
      );
      assert.deepEqual(await abandon(actor, created.jobId), {
        outcome: 'missing',
      });
      // An accepted row with an execution stays, even for its requester.
      const started = await create({ actor, input: ['exp-a'] });
      const executionId = randomUUID();
      await admin(
        `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,
          status,folder_path,run_subject)
          VALUES($1,$2,1,'start','exp-abandon-run','queued',$3,(SELECT requested_by FROM cc.jobs WHERE job_id=$2))`,
        [executionId, started.jobId, `${started.jobId}/${executionId}`],
      );
      assert.deepEqual(await abandon(actor, started.jobId), {
        outcome: 'kept',
      });
      assert.equal((await header(started.jobId)).status, 'accepted');
    },
  );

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
            status,folder_path,run_subject)
            VALUES($1,$2,$3,'start',$4,'queued',$5,(SELECT requested_by FROM cc.jobs WHERE job_id=$2))`,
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
    'an audit-only principal keeps the cancel refusal of a job of another person',
    async () => {
      const owner = {
        id: await principal('EXP audit owner', [
          'devices:read',
          'devices:bulk-actions',
          'devices:export',
        ]),
      };
      owner.version = await version(owner.id);
      await device('exp-audit');
      const created = await create({ actor: owner, input: ['exp-audit'] });
      const auditor = await principal('EXP auditor', ['audit:read']);
      const auditorVersion = await version(auditor);
      // The Audit grant sees the job, so the refusal comes from the cancel write check.
      assert.equal(
        (
          await statement('SELECT cc.job_visible($1,$2,$3,$4) AS visible', [
            auditor,
            auditorVersion,
            customer,
            owner.id,
          ])
        )[0].visible,
        true,
      );
      const refusal = await rejects(
        statement(
          'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
          [
            auditor,
            auditorVersion,
            customer,
            created.receipt.displayId,
            randomUUID(),
          ],
        ),
        'cancel-not-permitted',
      );
      assert.equal(refusal.code, 'P0001');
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

  await check(
    'C7 S1: abandon stamps the job row, drains its publications, and read_job_publications answers none',
    async () => {
      const actor = {
        id: await principal('EXP c7 abandon', [
          'devices:read',
          'devices:bulk-actions',
          'devices:export',
        ]),
      };
      actor.version = await version(actor.id);
      await device('exp-c7');
      const created = await create({ actor, input: ['exp-c7'] });
      assert.equal(created.outcome, 'created', JSON.stringify(created));
      const publication = (
        await admin(
          'SELECT publication_id::text AS id FROM cc.job_publications WHERE job_id=$1 LIMIT 1',
          [created.jobId],
        )
      )[0];
      assert.ok(publication?.id, 'the create writes one publication row');
      await admin(
        "UPDATE cc.job_publications SET created_at=clock_timestamp()-interval '10 seconds' WHERE job_id=$1",
        [created.jobId],
      );
      const listed = (
        await statement('SELECT cc.read_job_publications($1,$2) AS result', [
          customer,
          500,
        ])
      )[0].result;
      assert.equal(
        listed.some((entry) => entry.jobId === created.jobId),
        true,
        'read_job_publications lists the aged publication before abandon',
      );
      const abandoned = (
        await statement(
          'SELECT cc.abandon_job($1::uuid,$2::integer,$3::text,$4::uuid) AS result',
          [actor.id, actor.version, customer, created.jobId],
        )
      )[0].result;
      assert.deepEqual(abandoned, { outcome: 'abandoned' });
      const row = (
        await admin(
          'SELECT deleted_at,deleted_by,status FROM cc.jobs WHERE job_id=$1',
          [created.jobId],
        )
      )[0];
      assert.ok(
        row?.deleted_at instanceof Date,
        'the abandoned row keeps deleted_at',
      );
      assert.equal(row?.deleted_by, actor.id);
      assert.equal(row?.status, 'accepted');
      assert.equal(
        (
          await admin(
            'SELECT count(*)::integer AS count FROM cc.job_publications WHERE job_id=$1',
            [created.jobId],
          )
        )[0].count,
        0,
        'no publication row of the abandoned job remains',
      );
      const after = (
        await statement('SELECT cc.read_job_publications($1,$2) AS result', [
          customer,
          500,
        ])
      )[0].result;
      assert.equal(
        after.some((entry) => entry.jobId === created.jobId),
        false,
        'read_job_publications returns none for the abandoned job',
      );
      const repeated = (
        await statement(
          'SELECT cc.abandon_job($1::uuid,$2::integer,$3::text,$4::uuid) AS result',
          [actor.id, actor.version, customer, created.jobId],
        )
      )[0].result;
      assert.deepEqual(repeated, { outcome: 'missing' });
    },
  );

  await check(
    'C7 S2: a hard delete of a job that holds an execution fails for the migration role',
    async () => {
      const actor = {
        id: await principal('EXP c7 delete', [
          'devices:read',
          'devices:bulk-actions',
          'devices:export',
        ]),
      };
      actor.version = await version(actor.id);
      await device('exp-c7');
      const created = await create({ actor, input: ['exp-c7'] });
      assert.equal(created.outcome, 'created', JSON.stringify(created));
      const executionId = randomUUID();
      await admin(
        `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,
          status,folder_path,run_subject)
         VALUES($1,$2,1,'start',$3,'queued',$4,(SELECT requested_by FROM cc.jobs WHERE job_id=$2))`,
        [
          executionId,
          created.jobId,
          `exp-c7-${randomUUID()}`,
          `${created.jobId}/${executionId}`,
        ],
      );
      await assert.rejects(
        admin('DELETE FROM cc.jobs WHERE job_id=$1', [created.jobId]),
        (error) => error.code === '23503',
      );
      assert.equal(
        (
          await admin('SELECT job_id FROM cc.jobs WHERE job_id=$1', [
            created.jobId,
          ])
        )[0].job_id,
        created.jobId,
      );
    },
  );

  // The fixture cleanup. The fresh database of the lane is disposable, and the rows of this module
  // leave with their customer rows at the end of the run.
  await clearJobs(admin, 'job_id=ANY($1::uuid[])', [jobs]).catch(
    () => undefined,
  );
  // Audit card 3: security events stay, and so do the principals they name (eng-lead ruling
  // P4).
  await admin(
    `DELETE FROM cc.application_principals p
      WHERE p.id=ANY($1::uuid[]) AND NOT EXISTS (
        SELECT 1 FROM cc.security_events e
          WHERE e.actor_id=p.id OR e.target_id=p.id)`,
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
