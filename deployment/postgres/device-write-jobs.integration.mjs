import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { clearJobs } from './job-cleanup.mjs';

// The device write job checks of section 8.3. Every check reports its own name and result.
export async function qualifyDeviceWriteJobs({
  runtime,
  migrator,
  connect,
  issuer,
}) {
  const connection = (
    await migrator.query('SELECT * FROM cc.google_connection')
  ).rows[0];
  const customer = connection.customer_id;
  const generation = connection.generation;
  const wasActive = connection.active;
  const results = [];
  const failures = [];
  const principals = [];
  const artifacts = [];
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const result = (text, values = []) =>
    runtime.query(text, values).then((r) => r.rows[0].result);
  const admin = (text, values = []) =>
    migrator.query(text, values).then((r) => r.rows);
  const adminRow = (text, values = []) =>
    migrator.query(text, values).then((r) => r.rows[0]);
  const countJobs = (table, jobId) =>
    result(`SELECT count(*)::int AS result FROM ${table} WHERE job_id=$1`, [
      jobId,
    ]);
  const rejects = async (promise, code, detail) => {
    try {
      await promise;
    } catch (error) {
      if (code && error.code !== code)
        throw new Error(
          `error ${error.code} instead of ${code}: ${error.message}`,
        );
      if (detail && error.detail !== detail)
        throw new Error(`detail ${error.detail} instead of ${detail}`);
      return error;
    }
    throw new Error(`expected a rejection ${code ?? ''} ${detail ?? ''}`);
  };
  // A failed check can leave a full-sync cache or a pipeline job live. Close both, so the next
  // check measures its own behavior instead of the leftover. Failures here stay silent.
  const releaseLeftovers = async () => {
    try {
      await migrator.query(
        `UPDATE cc.jobs SET status='failed',failure=COALESCE(failure,'interrupted'),
          finished_at=COALESCE(finished_at,clock_timestamp()),changed_at=clock_timestamp()
        WHERE kind IN ('device-update','device-command','device-status') AND status='running'`,
      );
      await migrator.query(
        `UPDATE cc.device_sync_state SET telemetry_failure=NULL,
          telemetry_failure_requested_by=NULL WHERE customer_id=$1`,
        [customer],
      );
    } catch {
      // The failing check already recorded its own result.
    }
  };
  const check = async (name, body) => {
    try {
      await body();
      results.push(`${name}: pass`);
    } catch (error) {
      failures.push(name);
      results.push(`${name}: FAIL ${error.message}`);
      await releaseLeftovers();
    }
    process.stderr.write(`check ${results.at(-1)}\n`);
  };
  // The round-6 and B2b checks of retained rules share the pipeline cleanup. The old write-job
  // cleanup is gone with the old write path; releaseLeftovers closes the sync state and the
  // pipeline jobs of a failed rule check.
  const ruleCheck = async (name, body) => {
    await releaseLeftovers();
    await check(name, body);
  };
  await migrator.query('UPDATE cc.google_connection SET active=true');
  const principal = async (subject, grants = []) => {
    const id = randomUUID();
    principals.push(id);
    await migrator.query(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$3)',
      [id, issuer, subject],
    );
    for (const [action, scope] of grants)
      await migrator.query(
        'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
        [id, action, JSON.stringify(scope)],
      );
    return id;
  };
  const district = (customerId = customer) => ({
    kind: 'district',
    customerId,
  });
  try {
    // The three actions of section 2.1 come from the 017 producer. This check runs before the
    // principal and grant fixtures, so it measures the schema alone (review F10).
    await check(
      'the three action contracts register with their producer',
      async () => {
        assert.deepEqual(
          await admin(
            "SELECT action,scope_kinds FROM cc.application_actions WHERE action IN ('devices:write','devices:bulk-actions','jobs:read') ORDER BY action",
          ),
          [
            {
              action: 'devices:bulk-actions',
              scope_kinds: ['platform', 'district'],
            },
            { action: 'devices:write', scope_kinds: ['platform', 'district'] },
            { action: 'jobs:read', scope_kinds: ['platform', 'district'] },
          ],
        );
      },
    );
    const reader = await principal(`${randomUUID()}`, [
      ['devices:read', district()],
    ]);
    const other = await principal(`${randomUUID()}`, [
      ['devices:read', district()],
    ]);
    const auditor = await principal(`${randomUUID()}`, [
      ['devices:read', district()],
      ['jobs:read', district()],
    ]);
    const foreign = await principal(`${randomUUID()}`, [
      ['devices:read', district()],
      ['jobs:read', district('C-other')],
    ]);
    const platformReader = await principal(`${randomUUID()}`, [
      ['devices:read', district()],
      ['jobs:read', { kind: 'platform' }],
    ]);
    const confirmer = await principal(`${randomUUID()}`, [
      ['devices:read', district()],
      ['devices:write', district()],
      ['devices:bulk-actions', district()],
    ]);

    const device = (deviceId, extra = {}) => ({
      deviceId,
      serialNumber: `SN-${deviceId}`,
      model: 'Lenovo 100e Gen 4',
      assetTag: `HS-${deviceId}`,
      orgUnitPath: '/School A',
      lastContact: '2026-10-05T12:00:00.000Z',
      annotatedLocation: null,
      notes: null,
      status: 'ACTIVE',
      ...extra,
    });
    const upsert = (devices, at, observation = 'list') =>
      result('SELECT cc.upsert_devices($1,$2,$3,$4) AS result', [
        customer,
        JSON.stringify(devices),
        at,
        observation,
      ]);
    const resetSync = () =>
      migrator.query(
        `UPDATE cc.device_sync_state SET telemetry_failure=NULL,
          telemetry_failure_requested_by=NULL WHERE customer_id=$1`,
        [customer],
      );
    const readAs = (actor, version = 1) =>
      result('SELECT cc.read_device_sync($1,$2) AS result', [actor, version]);
    const syncState = () =>
      adminRow(
        `SELECT telemetry_failure,telemetry_failure_requested_by
          FROM cc.device_sync_state WHERE customer_id=$1`,
        [customer],
      );
    const now = async () =>
      (await adminRow('SELECT clock_timestamp()::text AS at')).at;
    const completedExecution = async (jobId) => {
      const executionId = randomUUID();
      await migrator.query(
        `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,
           status,folder_path,started_at,finished_at,run_subject)
         VALUES($1,$2,1,'start',$3,'completed',$4,clock_timestamp(),clock_timestamp(),(SELECT requested_by FROM cc.jobs WHERE job_id=$2))`,
        [
          executionId,
          jobId,
          `kestra-${executionId}`,
          `${jobId}/${executionId}`,
        ],
      );
    };
    const startFullSync = async (actor) => {
      const jobId = randomUUID();
      await result(
        'SELECT cc.create_full_sync_job($1,$2,$3,$4,$5,$6,$7,$8) AS result',
        [
          actor,
          1,
          customer,
          jobId,
          'deviceFullSync',
          'job_execution',
          randomUUID(),
          null,
        ],
      );
      return jobId;
    };
    const finishedFullSync = async (
      actor,
      { failure = null, telemetryFailure = null } = {},
    ) => {
      const jobId = await startFullSync(actor);
      if (failure === null) {
        const at = await now();
        await result('SELECT cc.record_full_sync($1,$2,$3,$4) AS result', [
          customer,
          jobId,
          at,
          telemetryFailure,
        ]);
        await completedExecution(jobId);
      } else {
        const executionId = randomUUID();
        await migrator.query(
          `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,
             status,folder_path,started_at,finished_at,failure,failure_count,run_subject)
           VALUES($1,$2,1,'start',$3,'failed',$4,clock_timestamp(),clock_timestamp(),$5,1,(SELECT requested_by FROM cc.jobs WHERE job_id=$2))`,
          [
            executionId,
            jobId,
            `kestra-${executionId}`,
            `${jobId}/${executionId}`,
            failure,
          ],
        );
      }
      return jobId;
    };

    // A new-model device job: its header and the action that the job names.
    const makeJob = async ({
      kind = 'device-update',
      type = 'deviceUpdate',
      status = 'running',
      devices = ['fixture'],
      action = 'annotated-location',
      batchCount = null,
      batchSize = 250,
      targetCount = devices.length,
    } = {}) => {
      const jobId = randomUUID();
      const prefix = kind === 'inventory-refresh' ? 'REF' : 'UPD';
      const sequence =
        kind === 'inventory-refresh'
          ? 'cc.job_number_ref'
          : 'cc.job_number_upd';
      const displayId = (
        await adminRow('SELECT cc.job_display_id($1,nextval($2)) AS id', [
          prefix,
          sequence,
        ])
      ).id;
      await admin(
        `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,
          requested_by,generation,target_count,correlation_id,batch_size,batch_count,type,workflow,
          config_path,action)
        VALUES($1,$2,$3,$4,'devices','device',$5,$6,$7,$8,$9,$10,$11,$12,'job-execution',$13,$14)`,
        [
          jobId,
          displayId,
          customer,
          kind,
          status,
          confirmer,
          generation,
          targetCount,
          randomUUID(),
          batchSize,
          batchCount,
          type,
          `${jobId}/jobConfig.json`,
          action,
        ],
      );
      return { jobId, displayId };
    };
    const makeExecution = async (jobId, count = 1) => {
      const created = await result(
        'SELECT cc.create_job_execution($1,$2,$3,$4,$5::text[]) AS result',
        [
          customer,
          jobId,
          'start',
          `fixture-${randomUUID()}`,
          ['updateEntityCache'],
        ],
      );
      await result(
        'SELECT cc.start_job_execution_step($1,$2,$3,$4::integer[]) AS result',
        [
          customer,
          created.executionId,
          'updateEntityCache',
          [Math.max(count, 1)],
        ],
      );
      return created.executionId;
    };
    const applyValues = async (entities, jobId = null) => {
      const job = jobId
        ? { jobId }
        : await makeJob({ devices: entities.map((e) => e.deviceId) });
      const executionId = await makeExecution(job.jobId, entities.length);
      const answer = await result(
        'SELECT cc.apply_device_job_values($1,$2,$3,$4::jsonb) AS result',
        [
          customer,
          executionId,
          0,
          JSON.stringify(
            entities.map(({ deviceId, observedAt, values }) => ({
              deviceId,
              observedAt:
                observedAt instanceof Date
                  ? observedAt.toISOString()
                  : observedAt,
              values,
            })),
          ),
        ],
      );
      return { jobId: job.jobId, executionId, answer };
    };
    const jobRow = (jobId) =>
      adminRow('SELECT * FROM cc.jobs WHERE job_id=$1', [jobId]);
    const deviceRow = (deviceId) =>
      adminRow(
        `SELECT annotated_location,annotated_location_observed_at,status,status_observed_at,removed_at
          FROM cc.devices WHERE customer_id=$1 AND device_id=$2`,
        [customer, deviceId],
      );
    // The three fields of section 2 keep their own current-value stamp beside the location stamp.
    const lagRow = (deviceId) =>
      adminRow(
        `SELECT annotated_user,annotated_user_observed_at,notes,notes_observed_at,org_unit_path,
          org_unit_path_observed_at FROM cc.devices WHERE customer_id=$1 AND device_id=$2`,
        [customer, deviceId],
      );
    // The Asset tag of a device and the stamp of the observation that set it (016 section 5.8 rule 2).
    const assetRow = (deviceId) =>
      adminRow(
        `SELECT asset_tag,asset_tag_observed_at FROM cc.devices
          WHERE customer_id=$1 AND device_id=$2`,
        [customer, deviceId],
      );
    const publications = (jobId) =>
      result(
        'SELECT count(*)::int AS result FROM cc.job_publications WHERE job_id=$1',
        [jobId],
      );
    // A waiting statement reports its blocker. The poll reads the wait through pg_blocking_pids,
    // because the runtime and migration roles cannot read the wait event of another session.
    const waitsFor = async (blockedPid, holderPid) => {
      for (let round = 0; round < 200; round += 1) {
        const state = await adminRow(
          'SELECT $2::int = ANY(pg_blocking_pids($1::int)) AS held',
          [blockedPid, holderPid],
        );
        if (state?.held === true) return true;
        await sleep(25);
      }
      return false;
    };

    const pidOf = async (client) =>
      (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;

    // A bounded version of waitsFor, for a probe whose wait must not outlast a short lease.
    const waitsBriefly = async (blockedPid, holderPid) => {
      for (let round = 0; round < 80; round += 1) {
        const state = await adminRow(
          'SELECT $2::int = ANY(pg_blocking_pids($1::int)) AS held',
          [blockedPid, holderPid],
        );
        if (state?.held === true) return true;
        await sleep(25);
      }
      return false;
    };

    // A waiting lease fence is only meaningful once its lease really lapsed.
    const until = async (text, values) => {
      for (let round = 0; round < 400; round += 1) {
        if ((await adminRow(text, values))?.lapsed === true) return true;
        await sleep(25);
      }
      return false;
    };

    // Retention. A write job stays, and so does a refresh job (design section 5.2).
    await check(
      'write jobs and refresh jobs stay after seven days',
      async () => {
        const write = await makeJob({ devices: ['a1'], status: 'completed' });
        await migrator.query(
          "UPDATE cc.jobs SET finished_at=clock_timestamp()-interval '8 days' WHERE job_id=$1",
          [write.jobId],
        );
        const agedWrite = await adminRow(
          `SELECT status,finished_at,finished_at<clock_timestamp()-interval '7 days' AS aged
            FROM cc.jobs WHERE job_id=$1`,
          [write.jobId],
        );
        assert.equal(agedWrite.status, 'completed');
        assert.ok(
          agedWrite.finished_at instanceof Date,
          'The write job has a finish time.',
        );
        assert.equal(
          agedWrite.aged,
          true,
          'The write job finished more than seven days ago.',
        );
        const refresh = randomUUID();
        await result(
          'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
          [
            reader,
            1,
            customer,
            refresh,
            'deviceSync',
            'job_execution',
            2,
            null,
            randomUUID(),
            null,
            null,
          ],
        );
        await migrator.query(
          "UPDATE cc.jobs SET status='completed',finished_at=clock_timestamp()-interval '8 days' WHERE job_id=$1",
          [refresh],
        );
        const agedRefresh = await adminRow(
          `SELECT status,finished_at,finished_at<clock_timestamp()-interval '7 days' AS aged
            FROM cc.jobs WHERE job_id=$1`,
          [refresh],
        );
        assert.equal(agedRefresh.status, 'completed');
        assert.ok(
          agedRefresh.finished_at instanceof Date,
          'The refresh job has a finish time.',
        );
        assert.equal(
          agedRefresh.aged,
          true,
          'The refresh job finished more than seven days ago.',
        );
        assert.equal(await countJobs('cc.jobs', write.jobId), 1);
        assert.equal(await countJobs('cc.jobs', refresh), 1);
      },
    );

    // FS2b (review R1): an actual device write settles the row and keeps the stored support date.
    // The batch runner publishes the write result, and the support date is not part of the write,
    // so the device keeps the day that the last Google observation stored.
    await check(
      'a device write settlement keeps the stored support date',
      async () => {
        const id = 'fs2b-write-date';
        await upsert(
          [device(id, { autoUpdateThrough: '2030-06-30' })],
          '2026-10-01T10:00:00.000Z',
          'list',
        );
        const applied = await applyValues([
          {
            deviceId: id,
            observedAt: new Date(),
            values: { annotatedLocation: 'Room 12' },
          },
        ]);
        assert.equal(applied.answer.applied, 1);
        const row = await adminRow(
          "SELECT annotated_location,to_char(auto_update_through,'YYYY-MM-DD') AS day FROM cc.devices WHERE customer_id=$1 AND device_id=$2",
          [customer, id],
        );
        assert.equal(row.annotated_location, 'Room 12');
        assert.equal(row.day, '2030-06-30');
        await admin(
          'DELETE FROM cc.devices WHERE customer_id=$1 AND device_id=$2',
          [customer, id],
        );
      },
    );

    // An empty inventory finishes a full sync.

    // A full sync far above the ID list cap finishes with its count and its target paths.

    // The Replace and Clear rules of section 5.8 on the device row.
    await check(
      'a Replace then a Clear leaves the row null and stamps the clear',
      async () => {
        await upsert(
          [
            device('x1', { annotatedLocation: 'old' }),
            device('x2', { annotatedLocation: 'old' }),
          ],
          new Date(Date.now() - 60 * 60 * 1000),
        );
        const replacedAt = new Date();
        const replaced = await applyValues([
          {
            deviceId: 'x1',
            observedAt: replacedAt,
            values: { annotatedLocation: 'Room 12' },
          },
          {
            deviceId: 'x2',
            observedAt: replacedAt,
            values: { annotatedLocation: 'Room 12' },
          },
        ]);
        assert.equal(replaced.answer.applied, 2);
        for (const id of ['x1', 'x2']) {
          const row = await deviceRow(id);
          assert.equal(row.annotated_location, 'Room 12');
          assert.equal(
            row.annotated_location_observed_at.getTime(),
            replacedAt.getTime(),
          );
        }
        const clearedAt = new Date(replacedAt.getTime() + 1000);
        const cleared = await applyValues([
          {
            deviceId: 'x1',
            observedAt: clearedAt,
            values: { annotatedLocation: null },
          },
          {
            deviceId: 'x2',
            observedAt: clearedAt,
            values: { annotatedLocation: null },
          },
        ]);
        assert.equal(cleared.answer.applied, 2);
        for (const id of ['x1', 'x2']) {
          const row = await deviceRow(id);
          assert.equal(row.annotated_location, null);
          assert.equal(
            row.annotated_location_observed_at.getTime(),
            clearedAt.getTime(),
          );
        }
      },
    );

    await check(
      'a current read sets each new stamp and an older read leaves the value and the stamp',
      async () => {
        await upsert([device('lu4')], new Date(Date.now() - 60 * 60 * 1000));
        const readAt = new Date();
        assert.equal(
          await upsert(
            [
              device('lu4', {
                assetTag: 'HS-READ',
                annotatedUser: 'read@example.org',
                notes: 'Read note',
                orgUnitPath: '/School B',
              }),
            ],
            readAt,
            'read',
          ),
          1,
        );
        const row = await lagRow('lu4');
        assert.equal(row.annotated_user, 'read@example.org');
        assert.equal(row.notes, 'Read note');
        assert.equal(row.org_unit_path, '/School B');
        assert.equal(
          row.annotated_user_observed_at.getTime(),
          readAt.getTime(),
        );
        assert.equal(row.notes_observed_at.getTime(), readAt.getTime());
        assert.equal(row.org_unit_path_observed_at.getTime(), readAt.getTime());
        assert.equal((await assetRow('lu4')).asset_tag, 'HS-READ');
        assert.equal(
          (await assetRow('lu4')).asset_tag_observed_at.getTime(),
          readAt.getTime(),
          'A current read stamps the Asset tag.',
        );
        assert.equal(
          await upsert(
            [
              device('lu4', {
                assetTag: 'HS-OLDER',
                annotatedUser: 'older@example.org',
                notes: 'Older note',
                orgUnitPath: '/School C',
              }),
            ],
            new Date(readAt.getTime() - 60 * 1000),
            'read',
          ),
          0,
          'Every new stamp admits its own order.',
        );
        const kept = await lagRow('lu4');
        assert.equal(kept.annotated_user, 'read@example.org');
        assert.equal(kept.notes, 'Read note');
        assert.equal(kept.org_unit_path, '/School B');
        assert.equal(
          kept.annotated_user_observed_at.getTime(),
          readAt.getTime(),
        );
        assert.equal(kept.notes_observed_at.getTime(), readAt.getTime());
        assert.equal(
          kept.org_unit_path_observed_at.getTime(),
          readAt.getTime(),
        );
        assert.equal((await assetRow('lu4')).asset_tag, 'HS-READ');
        assert.equal(
          (await assetRow('lu4')).asset_tag_observed_at.getTime(),
          readAt.getTime(),
          'An older read leaves the Asset tag and its stamp.',
        );
      },
    );

    await check(
      'a current status read between divergent field stamps writes the observed status',
      async () => {
        const listed = new Date(Date.now() - 60 * 60 * 1000);
        await upsert(
          [device('st3', { annotatedLocation: 'old', status: 'ACTIVE' })],
          listed,
        );
        const newer = new Date();
        const older = new Date(newer.getTime() - 30 * 60 * 1000);
        await admin(
          `UPDATE cc.devices SET annotated_location='Room 12',annotated_location_observed_at=$2,
            status='ACTIVE',status_observed_at=$3,last_entity_sync=$2
          WHERE customer_id=$1 AND device_id='st3'`,
          [customer, newer, older],
        );
        const readAt = new Date(newer.getTime() - 60 * 1000);
        assert.equal(
          await upsert(
            [
              device('st3', {
                annotatedLocation: 'ignored',
                status: 'DISABLED',
              }),
            ],
            readAt,
            'read',
          ),
          1,
          'The status stamp admits the current read.',
        );
        const row = await deviceRow('st3');
        assert.equal(row.status, 'DISABLED');
        assert.equal(row.status_observed_at.getTime(), readAt.getTime());
        assert.equal(
          row.annotated_location,
          'Room 12',
          'The newer annotated-location observation wins.',
        );
        assert.equal(
          row.annotated_location_observed_at.getTime(),
          newer.getTime(),
        );
      },
    );

    await check(
      'a refresh read stamped before the write leaves the accepted value',
      async () => {
        await upsert([device('z1')], new Date(Date.now() - 60 * 60 * 1000));
        const writtenAt = new Date();
        await admin(
          `UPDATE cc.devices SET annotated_location='Room 12',annotated_location_observed_at=$2
            WHERE customer_id=$1 AND device_id='z1'`,
          [customer, writtenAt],
        );
        const stamp = (
          await deviceRow('z1')
        ).annotated_location_observed_at.getTime();
        await upsert(
          [device('z1', { annotatedLocation: 'in-flight' })],
          new Date(stamp - 60 * 60 * 1000),
          'read',
        );
        const row = await deviceRow('z1');
        assert.equal(row.annotated_location, 'Room 12');
        assert.equal(row.annotated_location_observed_at.getTime(), stamp);
      },
    );

    // Locks stay in device_id order, so a battery page cannot deadlock a device write.
    await check(
      'a battery update for B and A waits without a lock on B',
      async () => {
        await upsert([device('l1'), device('l2'), device('l3')], new Date());
        const holder = await connect('cc-migrator', 'cc-app');
        const writer = await connect('cc-migrator', 'cc-app');
        const readerSession = await connect('cc-migrator', 'cc-app');
        try {
          await holder.query('BEGIN');
          await holder.query(
            'SELECT 1 FROM cc.devices WHERE customer_id=$1 AND device_id=$2 FOR UPDATE',
            [customer, 'l1'],
          );
          const batteries = writer.query(
            'SELECT cc.upsert_device_batteries($1,$2) AS result',
            [
              customer,
              JSON.stringify([
                {
                  deviceId: 'l3',
                  battery: { status: 'no-report' },
                  reports: [],
                },
                {
                  deviceId: 'l2',
                  battery: { status: 'no-report' },
                  reports: [],
                },
                {
                  deviceId: 'l1',
                  battery: { status: 'no-report' },
                  reports: [],
                },
              ]),
            ],
          );
          const blocked = await Promise.race([
            batteries.then(
              () => 'completed',
              () => 'failed',
            ),
            sleep(750).then(() => 'waiting'),
          ]);
          assert.equal(blocked, 'waiting', 'The page waits for l1.');
          const second = readerSession.query(
            'SELECT 1 FROM cc.devices WHERE customer_id=$1 AND device_id=$2 FOR UPDATE',
            [customer, 'l2'],
          );
          const secondState = Promise.race([
            second.then(
              () => 'taken',
              () => 'failed',
            ),
            sleep(750).then(() => 'waiting'),
          ]);
          assert.equal(
            await secondState,
            'taken',
            'The waiting page holds no lock on l2 while it waits for l1.',
          );
          await holder.query('ROLLBACK');
          assert.equal((await batteries).rowCount, 1);
          assert.equal((await second).rowCount, 1);
          await readerSession.query('ROLLBACK');
        } finally {
          await Promise.allSettled([
            holder.end(),
            writer.end(),
            readerSession.end(),
          ]);
        }
      },
    );

    // Section 1.8: the full-sync removal locks its candidates in device_id order before the update.

    // Section 1.2 and review F13: a failed full-sync finish records its own observed target paths.

    // Section 1.5 and review F12: the purge closes no header that finished or renewed in its wait.

    // Rule 2 of the round-4 audit: a lease fence reads the clock after its row lock.

    // The publication outbox of section 3.6.
    await check(
      'the relay reads progress-only and refresh rows at once and other rows after five seconds',
      async () => {
        await upsert([device('p1')], new Date(Date.now() - 60 * 60 * 1000));
        const job = await makeJob({ devices: ['p1'] });
        const executionId = await makeExecution(job.jobId, 1);
        const answer = await result(
          'SELECT cc.apply_device_job_values($1,$2,$3,$4::jsonb) AS result',
          [
            customer,
            executionId,
            0,
            JSON.stringify([
              {
                deviceId: 'p1',
                observedAt: new Date().toISOString(),
                values: { annotatedLocation: 'Room 12' },
              },
            ]),
          ],
        );
        const publication = answer.publication;
        assert.deepEqual(publication.deviceIds, ['p1']);
        assert.equal(publication.batchCount, 1);
        assert.equal(
          publication.displayId,
          (await jobRow(job.jobId)).display_id,
        );
        assert.equal(publication.requestedBy, confirmer);
        const relay = () =>
          result('SELECT cc.read_job_publications($1,$2) AS result', [
            customer,
            500,
          ]);
        const carries = async (id) =>
          (await relay()).some((element) => element.publicationId === id);
        assert.equal(
          await carries(publication.publicationId),
          false,
          'A row that names devices waits five seconds.',
        );
        await migrator.query(
          "UPDATE cc.job_publications SET created_at=created_at-interval '6 seconds' WHERE publication_id=$1",
          [publication.publicationId],
        );
        assert.equal(await carries(publication.publicationId), true);
        // A refresh row and a progress-only row are read at once.
        const refresh = randomUUID();
        await result(
          'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
          [
            reader,
            1,
            customer,
            refresh,
            'deviceSync',
            'job_execution',
            1,
            null,
            randomUUID(),
            null,
            null,
          ],
        );
        const refreshElement = (await relay()).find(
          (element) => element.jobId === refresh,
        );
        assert.ok(refreshElement, 'A refresh row is read at once.');
        assert.deepEqual(refreshElement.deviceIds, []);
        assert.equal(refreshElement.batchCount, null);
        assert.equal(
          refreshElement.displayId,
          (await jobRow(refresh)).display_id,
        );
        assert.equal(refreshElement.statusChanged, true);
        await result('SELECT cc.record_job_change($1,false) AS result', [
          refresh,
        ]);
        const staged = (await relay()).filter(
          (element) => element.jobId === refresh,
        );
        assert.ok(
          staged.some(
            (element) =>
              element.statusChanged === false && element.deviceIds.length === 0,
          ),
          'A progress-only row is read at once.',
        );
        const removed = await result(
          'SELECT cc.complete_job_publications($1,$2) AS result',
          [
            customer,
            JSON.stringify([
              refreshElement.publicationId,
              publication.publicationId,
            ]),
          ],
        );
        assert.equal(removed, 2);
      },
    );

    // Section 5.8: a lock-contended observation waits for the settlement and then writes its value.
    await check(
      'a list blocked behind a settlement writes its observed value',
      async () => {
        await upsert(
          [device('n1', { annotatedLocation: 'Old' })],
          new Date(Date.now() - 60 * 60 * 1000),
        );
        const settledAt = new Date();
        const writer = await connect('cc-migrator', 'cc-app');
        const lister = await connect('cc-app', 'cc-app');
        let pending = null;
        try {
          const writerPid = await pidOf(writer);
          const listerPid = await pidOf(lister);
          await writer.query('BEGIN');
          await writer.query(
            `UPDATE cc.devices SET annotated_location='Room 12',annotated_location_observed_at=$2
              WHERE customer_id=$1 AND device_id='n1'`,
            [customer, settledAt],
          );
          pending = lister.query(
            'SELECT cc.upsert_devices($1,$2,$3,$4) AS result',
            [
              customer,
              JSON.stringify([device('n1', { annotatedLocation: 'Old' })]),
              new Date(settledAt.getTime() + 1000),
              'list',
            ],
          );
          pending.catch(() => undefined);
          assert.equal(
            await waitsFor(listerPid, writerPid),
            true,
            'The list waits for the settlement.',
          );
          await writer.query('COMMIT');
          await pending;
          const row = await deviceRow('n1');
          assert.equal(row.annotated_location, 'Old');
          assert.equal(
            row.annotated_location_observed_at.getTime(),
            settledAt.getTime(),
          );
        } finally {
          await writer.query('ROLLBACK').catch(() => undefined);
          if (pending) await pending.catch(() => undefined);
          await Promise.allSettled([writer.end(), lister.end()]);
        }
      },
    );

    await check(
      'a read blocked behind a settlement applies its newer stamp to the row',
      async () => {
        await upsert(
          [device('n2', { annotatedLocation: 'Old' })],
          new Date(Date.now() - 60 * 60 * 1000),
        );
        const settledAt = new Date();
        const readAt = new Date(settledAt.getTime() + 5000);
        const writer = await connect('cc-migrator', 'cc-app');
        const readSession = await connect('cc-app', 'cc-app');
        let pending = null;
        try {
          const writerPid = await pidOf(writer);
          const readerPid = await pidOf(readSession);
          await writer.query('BEGIN');
          await writer.query(
            `UPDATE cc.devices SET annotated_location='Room 12',annotated_location_observed_at=$2
              WHERE customer_id=$1 AND device_id='n2'`,
            [customer, settledAt],
          );
          pending = readSession.query(
            'SELECT cc.upsert_devices($1,$2,$3,$4) AS result',
            [
              customer,
              JSON.stringify([device('n2', { annotatedLocation: 'Room 9' })]),
              readAt,
              'read',
            ],
          );
          pending.catch(() => undefined);
          assert.equal(
            await waitsFor(readerPid, writerPid),
            true,
            'The read waits for the settlement.',
          );
          await writer.query('COMMIT');
          await pending;
          const row = await deviceRow('n2');
          assert.equal(row.annotated_location, 'Room 9');
          assert.equal(
            row.annotated_location_observed_at.getTime(),
            readAt.getTime(),
          );
        } finally {
          await writer.query('ROLLBACK').catch(() => undefined);
          if (pending) await pending.catch(() => undefined);
          await Promise.allSettled([writer.end(), readSession.end()]);
        }
      },
    );

    await check(
      'a failure names its requester and the projection hides another principal failure',
      async () => {
        await resetSync();
        await finishedFullSync(other, { telemetryFailure: 'quota' });
        const stored = await syncState();
        assert.equal(stored.telemetry_failure, 'quota');
        assert.equal(stored.telemetry_failure_requested_by, other);
        assert.equal((await readAs(reader)).telemetryFailure, null);
        assert.equal((await readAs(auditor)).telemetryFailure, 'quota');
        assert.equal((await readAs(other)).telemetryFailure, 'quota');
        await finishedFullSync(reader, { failure: 'network-failure' });
        const after = await syncState();
        assert.equal(after.telemetry_failure, 'quota');
        assert.equal(after.telemetry_failure_requested_by, other);
        assert.equal((await readAs(reader)).failure, 'network-failure');
        assert.equal((await readAs(other)).failure, null);
        assert.equal((await readAs(auditor)).failure, 'network-failure');
        assert.equal((await readAs(foreign)).failure, null);
        assert.equal((await readAs(platformReader)).failure, 'network-failure');
        assert.equal((await readAs(reader)).telemetryFailure, null);
        assert.equal((await readAs(auditor)).telemetryFailure, 'quota');
        assert.equal((await readAs(other)).telemetryFailure, 'quota');
      },
    );

    await check(
      'cc.job_visible passes the requester and the jobs:read holders and fails the others',
      async () => {
        const visible = (actor, version, requestedBy) =>
          result('SELECT cc.job_visible($1,$2,$3,$4,NULL::text[]) AS result', [
            actor,
            version,
            customer,
            requestedBy,
          ]);
        assert.equal(await visible(reader, 1, reader), true);
        assert.equal(await visible(reader, 1, null), false);
        assert.equal(await visible(other, 1, reader), false);
        assert.equal(await visible(auditor, 1, other), true);
        assert.equal(await visible(platformReader, 1, other), true);
        assert.equal(await visible(foreign, 1, other), false);
        assert.equal(await visible(auditor, 2, other), false);
        await migrator.query(
          'UPDATE cc.application_principals SET enabled=false WHERE id=$1',
          [platformReader],
        );
        assert.equal(await visible(platformReader, 1, other), false);
        await migrator.query(
          'UPDATE cc.application_principals SET enabled=true WHERE id=$1',
          [platformReader],
        );
        assert.equal(await visible(platformReader, 1, other), true);
      },
    );

    await check(
      'a requester reads the columns of section 2.1 and a jobs:read control sees every failure',
      async () => {
        const columns = [
          'customerId',
          'generation',
          'status',
          'observedAt',
          'deviceCount',
          'failure',
          'telemetryFailure',
          'startedAt',
          'checkedAt',
          'stale',
        ];
        await resetSync();
        await finishedFullSync(reader, { failure: 'request-failed' });
        for (const [actor, expected] of [
          [reader, 'request-failed'],
          [auditor, 'request-failed'],
          [other, null],
        ]) {
          const state = await readAs(actor);
          for (const key of columns) assert.ok(key in state, key);
          assert.equal(state.failure, expected);
        }
        await finishedFullSync(other, { telemetryFailure: 'request-failed' });
        for (const [actor, expected] of [
          [other, 'request-failed'],
          [auditor, 'request-failed'],
          [reader, null],
        ]) {
          const state = await readAs(actor);
          assert.equal(state.failure, null);
          assert.equal(state.telemetryFailure, expected);
        }
      },
    );

    // S2 and review F16: the shared sync lease rejects a null attempt at each of its callers.

    // S1 and review F17: the finish reads the clock after its header lock and its device locks.

    // S3 and review F18: a batch that loses the race to the purge records nothing.

    // S3 and review F19: an interrupted full-sync closure keeps its observed target metadata.

    // S1 and review F20: the soft delete prelocks every requested row in device_id order.
    await check(
      'the soft delete prelock covers a removed row that a refresh revived',
      async () => {
        await upsert([device('sd-a')], new Date(Date.now() - 60 * 60 * 1000));
        await upsert([device('sd-b')], new Date(Date.now() - 60 * 60 * 1000));
        await result('SELECT cc.soft_delete_devices($1,$2,$3) AS result', [
          customer,
          JSON.stringify(['sd-a']),
          new Date().toISOString(),
        ]);
        const holder = await connect('cc-migrator', 'cc-app');
        const deleter = await connect('cc-migrator', 'cc-app');
        const reviver = await connect('cc-migrator', 'cc-app');
        let deletion = null;
        try {
          const holderPid = (
            await holder.query('SELECT pg_backend_pid() AS pid')
          ).rows[0].pid;
          const deleterPid = (
            await deleter.query('SELECT pg_backend_pid() AS pid')
          ).rows[0].pid;
          await holder.query('BEGIN');
          await holder.query(
            'SELECT 1 FROM cc.devices WHERE customer_id=$1 AND device_id=$2 FOR UPDATE',
            [customer, 'sd-b'],
          );
          deletion = deleter.query(
            'SELECT cc.soft_delete_devices($1,$2,$3) AS result',
            [
              customer,
              JSON.stringify(['sd-a', 'sd-b']),
              new Date().toISOString(),
            ],
          );
          deletion.catch(() => undefined);
          assert.equal(
            await waitsFor(deleterPid, holderPid),
            true,
            'The deletion waits for the present row.',
          );
          // The prelock holds the removed row too, so a revival waits instead of racing it.
          await reviver.query("SET lock_timeout='750ms'");
          const revived = await reviver
            .query(
              "UPDATE cc.devices SET removed_at=NULL WHERE customer_id=$1 AND device_id='sd-a'",
              [customer],
            )
            .then(
              () => 'taken',
              (error) => (error.code === '55P03' ? 'locked' : error.message),
            );
          assert.equal(
            revived,
            'locked',
            'The deletion holds the removed row in the prelock.',
          );
          await holder.query('COMMIT');
          await deletion;
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          if (deletion) await deletion.catch(() => undefined);
          await Promise.allSettled([
            holder.end(),
            deleter.end(),
            reviver.end(),
          ]);
        }
        assert.deepEqual(
          (
            await admin(
              `SELECT device_id FROM cc.devices WHERE customer_id=$1 AND device_id LIKE 'sd-%'
                AND removed_at IS NOT NULL ORDER BY device_id`,
              [customer],
            )
          ).map((row) => row.device_id),
          ['sd-a', 'sd-b'],
        );
      },
    );

    const heldConnectionRow = () => [
      'SELECT 1 FROM cc.google_connection WHERE customer_id=$1 FOR UPDATE',
      [customer],
    ];

    await ruleCheck(
      'S2 the claim revalidation helper is not executable by PUBLIC or the application role',
      async () => {
        for (const signature of ['cc.write_capable(uuid,text,text)']) {
          const privileges = await adminRow(
            `SELECT count(p.oid)=1 AS present,
              bool_and(p.proacl IS NOT NULL AND NOT EXISTS(SELECT 1 FROM aclexplode(p.proacl) a
                WHERE a.privilege_type='EXECUTE' AND a.grantee<>p.proowner)) AS owner_only
             FROM pg_proc p WHERE p.oid=to_regprocedure($1)`,
            [signature],
          );
          assert.equal(privileges.present, true, `${signature} exists.`);
          assert.equal(
            privileges.owner_only,
            true,
            `${signature} grants EXECUTE to its owner only.`,
          );
        }
      },
    );

    await ruleCheck(
      'S2 the failure enumeration helper is not executable by PUBLIC or the application role',
      async () => {
        const signature = 'cc.job_failure_known(text)';
        const privileges = await adminRow(
          `SELECT count(p.oid)=1 AS present,
            bool_and(p.proacl IS NOT NULL AND NOT EXISTS(SELECT 1 FROM aclexplode(p.proacl) a
              WHERE a.privilege_type='EXECUTE' AND a.grantee<>p.proowner)) AS owner_only
           FROM pg_proc p WHERE p.oid=to_regprocedure($1)`,
          [signature],
        );
        assert.equal(privileges.present, true, `${signature} exists.`);
        assert.equal(
          privileges.owner_only,
          true,
          `${signature} grants EXECUTE to its owner only.`,
        );
      },
    );

    await ruleCheck(
      'B2c item 33 an upsert locks the connection row before its device rows',
      async () => {
        await upsert(
          [device('b2c-f1-x', { annotatedLocation: 'Old' })],
          new Date(Date.now() - 60 * 60 * 1000),
        );
        const holder = await connect('cc-migrator', 'cc-app');
        const caller = await connect('cc-app', 'cc-app');
        const probe = await connect('cc-migrator', 'cc-app');
        let pending = null;
        try {
          await holder.query('BEGIN');
          await holder.query(...heldConnectionRow());
          const holderPid = await pidOf(holder);
          const callerPid = await pidOf(caller);
          pending = caller
            .query('SELECT cc.upsert_devices($1,$2,$3,$4) AS result', [
              customer,
              JSON.stringify([device('b2c-f1-x'), device('b2c-f1-y')]),
              new Date(),
              'list',
            ])
            .then(
              (queried) => ({ rows: queried.rows }),
              (error) => ({ code: error.code, message: error.message }),
            );
          assert.equal(
            await waitsFor(callerPid, holderPid),
            true,
            'The upsert waits on the connection row.',
          );
          await probe.query('BEGIN');
          const free = await probe
            .query(
              'SELECT 1 FROM cc.devices WHERE customer_id=$1 AND device_id=$2 FOR UPDATE NOWAIT',
              [customer, 'b2c-f1-x'],
            )
            .then(
              () => true,
              (error) => error.code,
            );
          await probe.query('ROLLBACK');
          assert.equal(
            free,
            true,
            'The existing device row stays free while the upsert waits for the connection row.',
          );
          await holder.query('ROLLBACK');
          const answer = await pending;
          assert.equal(answer.code, undefined, answer.message);
          assert.equal(answer.rows[0].result, 2);
        } finally {
          await probe.query('ROLLBACK').catch(() => undefined);
          await holder.query('ROLLBACK').catch(() => undefined);
          if (pending) await pending;
          await Promise.allSettled([probe.end(), holder.end(), caller.end()]);
        }
        assert.ok(await deviceRow('b2c-f1-y'));
      },
    );

    await ruleCheck(
      'B2c item 58 a malformed upsert element leaves no row, publication, or sync change',
      async () => {
        await migrator.query(
          `INSERT INTO cc.device_sync_state(customer_id) VALUES($1)
            ON CONFLICT(customer_id) DO NOTHING`,
          [customer],
        );
        const before = {
          publications: (
            await adminRow(
              'SELECT count(*)::int AS count FROM cc.job_publications WHERE customer_id=$1',
              [customer],
            )
          ).count,
          sync: await adminRow(
            `SELECT telemetry_failure,telemetry_failure_requested_by,
              generation,observed_at,device_count
              FROM cc.device_sync_state WHERE customer_id=$1`,
            [customer],
          ),
        };
        const error = await rejects(
          upsert(
            [device('q3-a'), device('q3-b', { lastContact: 'not-a-time' })],
            new Date(),
          ),
        );
        assert.equal(error.code, '22007');
        assert.equal(await deviceRow('q3-a'), undefined);
        assert.equal(await deviceRow('q3-b'), undefined);
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::int AS count FROM cc.job_publications WHERE customer_id=$1',
              [customer],
            )
          ).count,
          before.publications,
        );
        assert.deepEqual(
          await adminRow(
            `SELECT telemetry_failure,telemetry_failure_requested_by,
              generation,observed_at,device_count
              FROM cc.device_sync_state WHERE customer_id=$1`,
            [customer],
          ),
          before.sync,
        );
      },
    );

    await ruleCheck(
      'a list never moves the stamp and a lost row takes the read value with its stamp',
      async () => {
        const listAt = new Date();
        await upsert(
          [device('u1')],
          new Date(listAt.getTime() - 4 * 60 * 60 * 1000),
        );
        await upsert(
          [device('u1', { annotatedLocation: 'listed-room' })],
          listAt,
        );
        assert.equal(
          (await deviceRow('u1')).annotated_location_observed_at,
          null,
        );
        const readAt = new Date(listAt.getTime() - 60 * 60 * 1000);
        await upsert(
          [device('u1', { annotatedLocation: 'read-room' })],
          readAt,
          'read',
        );
        const row = await deviceRow('u1');
        assert.equal(row.annotated_location, 'read-room');
        assert.equal(
          row.annotated_location_observed_at.getTime(),
          readAt.getTime(),
        );
        const job = await makeJob({ devices: ['u1'] });
        const applied = await applyValues(
          [
            {
              deviceId: 'u1',
              observedAt: new Date(listAt.getTime() - 2 * 60 * 60 * 1000),
              values: { annotatedLocation: 'stale-room' },
            },
          ],
          job.jobId,
        );
        assert.equal(applied.answer.applied, 1);
        const afterReadBack = await deviceRow('u1');
        assert.equal(afterReadBack.annotated_location, 'read-room');
        assert.equal(
          afterReadBack.annotated_location_observed_at.getTime(),
          readAt.getTime(),
        );
      },
    );

    // Section 6.2: the renewal reads its clock after its row locks. The lease deadline stays
    // unchanged while the renewal waits for the job row, and the wait crosses it.
  } finally {
    await migrator.query('UPDATE cc.google_connection SET active=$1', [
      wasActive,
    ]);
    await migrator.query(
      'UPDATE cc.google_connection SET generation=$2 WHERE customer_id=$1',
      [customer, generation],
    );
    for (const id of principals)
      try {
        await clearJobs(migrator, 'requested_by=$1', [id]);
        await migrator.query(
          'DELETE FROM cc.application_grants WHERE principal_id=$1',
          [id],
        );
        await migrator.query(
          'DELETE FROM cc.application_principals WHERE id=$1',
          [id],
        );
      } catch {
        /* A fixture row that another table still names stays. */
      }
    for (const id of artifacts)
      await migrator
        .query('DELETE FROM cc.artifacts WHERE id=$1', [id])
        .catch(() => undefined);
    await migrator.query(
      "DELETE FROM cc.devices WHERE customer_id=$1 AND device_id LIKE 'big%'",
      [customer],
    );
  }
  if (failures.length)
    throw new Error(`Device write job checks failed: ${failures.join(' | ')}`);
  return results;
}
