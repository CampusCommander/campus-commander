import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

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
  // A failed check can leave a sync lease or a pipeline job live. Close both, so the next check
  // measures its own behavior instead of the leftover. Failures here stay silent.
  const releaseLeftovers = async () => {
    try {
      await migrator.query(
        `UPDATE cc.job_batches SET status='skipped',attempt_id=NULL,execution_id=NULL,
          lease_expires_at=NULL,start_deadline_at=NULL,close_reason='interrupted',
          settled_at=clock_timestamp(),changed_at=clock_timestamp()
        WHERE status IN ('pending','starting','running') AND job_id IN
          (SELECT job_id FROM cc.jobs WHERE kind IN
            ('device-update','device-command','device-status') AND status='running')`,
      );
      await migrator.query(
        `UPDATE cc.jobs SET status='failed',failure=COALESCE(failure,'interrupted'),
          finished_at=COALESCE(finished_at,clock_timestamp()),changed_at=clock_timestamp()
        WHERE kind IN ('device-update','device-command','device-status') AND status='running'`,
      );
      await migrator.query(
        `UPDATE cc.device_sync_state SET sync_id=NULL,sync_actor=NULL,sync_generation=NULL,sync_attempt=NULL,
          sync_expires_at=NULL,failure=NULL,failure_requested_by=NULL,telemetry_failure=NULL,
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
        `UPDATE cc.device_sync_state SET sync_id=NULL,sync_actor=NULL,sync_generation=NULL,sync_attempt=NULL,
          sync_expires_at=NULL,failure=NULL,failure_requested_by=NULL,telemetry_failure=NULL,
          telemetry_failure_requested_by=NULL WHERE customer_id=$1`,
        [customer],
      );
    const readAs = (actor, version = 1) =>
      result('SELECT cc.read_device_sync($1,$2) AS result', [actor, version]);
    const requestAs = async (actor, version = 1) => {
      const id = randomUUID();
      const state = await result(
        'SELECT cc.request_device_sync($1,$2,$3,$4,$5,$6) AS result',
        [actor, version, customer, generation, id, randomUUID()],
      );
      return { id, state };
    };
    const claimSync = (id, attempt) =>
      result('SELECT cc.claim_device_sync($1,$2,$3) AS result', [
        customer,
        id,
        attempt,
      ]);
    const stage = (id, attempt, devices) =>
      result('SELECT cc.stage_devices($1,$2,$3,$4) AS result', [
        customer,
        id,
        attempt,
        JSON.stringify(devices),
      ]);
    const finishSync = (id, attempt, failure = null, telemetry = null) =>
      result('SELECT cc.finish_device_sync($1,$2,$3,$4,$5) AS result', [
        customer,
        id,
        attempt,
        failure,
        telemetry,
      ]);
    const syncState = () =>
      adminRow(
        `SELECT failure,failure_requested_by,telemetry_failure,telemetry_failure_requested_by,sync_id,sync_actor
          FROM cc.device_sync_state WHERE customer_id=$1`,
        [customer],
      );

    // The job batch fixtures of sections 3 and 9: a planned job, its reserved batch and claim, and
    // one published result version. A check inserts only the files and the plan that the API writes.
    const makeArtifact = async (ready = false) => {
      const id = `write-jobs-${randomUUID()}`;
      await admin(
        `INSERT INTO cc.artifacts(id,backend,locator,sha256,size_bytes,schema_version,attempt_id,
          publication_state,active)
        VALUES($1,'s3',gen_random_uuid()::text,$2,2,1,$3,$4,$5)`,
        [id, '0'.repeat(64), randomUUID(), ready ? 'ready' : 'staging', !ready],
      );
      artifacts.push(id);
      return id;
    };
    const planJob = async ({ devices, action = 'annotated-location' }) => {
      const jobId = randomUUID();
      const previewId = randomUUID();
      const { permission_version: version } = await adminRow(
        'SELECT permission_version FROM cc.application_principals WHERE id=$1',
        [confirmer],
      );
      await admin(
        `INSERT INTO cc.device_update_previews(preview_id,display_id,customer_id,created_by,
          permission_version,generation,action,action_version,selected,eligible,unchanged,excluded,
          field_changes,manifest_digest,expires_at)
        VALUES($1,cc.job_display_id('PV',nextval('cc.preview_number_pv')),$2,$3,$4,$5,$6,2,$7,$7,0,0,
          $7,'manifest-digest',clock_timestamp()+interval '1 hour')`,
        [
          previewId,
          customer,
          confirmer,
          version,
          generation,
          action,
          devices.length,
        ],
      );
      for (const [index, deviceId] of devices.entries())
        await admin(
          `INSERT INTO cc.device_update_preview_targets(preview_id,ordinal,device_id,serial_number,
            org_unit_path,disposition) VALUES($1,$2,$3,$4,'/School A','eligible')`,
          [previewId, index, deviceId, `SN-${deviceId}`],
        );
      const manifest = await makeArtifact(true);
      const input = await makeArtifact(true);
      const plan = [
        {
          batch: 0,
          firstItem: 1,
          itemCount: devices.length,
          inputArtifactId: input,
        },
      ];
      await result(
        `SELECT cc.create_job_plan($1::text,$2::uuid,$3::uuid,$4::uuid,$5::integer,$6::uuid,
          $7::text,$8::integer,$9::jsonb) AS result`,
        [
          customer,
          previewId,
          jobId,
          confirmer,
          version,
          randomUUID(),
          manifest,
          250,
          JSON.stringify(plan),
        ],
      );
      return { jobId, previewId, batchCount: 1 };
    };
    const reserveAndClaim = async (jobId) => {
      const reserved = await result(
        'SELECT cc.reserve_job_batches($1,$2) AS result',
        [customer, 64],
      );
      const mine = reserved.find((row) => row.jobId === jobId);
      assert.ok(mine, 'The dispatcher reserves the planned batch.');
      const claimed = await result(
        'SELECT cc.claim_job_batch($1,$2,$3,$4,$5) AS result',
        [customer, jobId, mine.batch, mine.attemptId, 'write-jobs-check'],
      );
      assert.equal(claimed.outcome, 'claimed');
      return mine;
    };
    const countsOf = (succeeded) => ({
      succeeded,
      failed: 0,
      unknown: 0,
      skipped: 0,
      cancelled: 0,
      expired: 0,
      issued: 0,
    });
    const entity = (
      operationNumber,
      deviceId,
      observedAt,
      values,
      source = 'write-response',
    ) => ({
      operationNumber,
      deviceId,
      source,
      observedAt: observedAt.toISOString(),
      values,
    });
    const publishBatch = (
      jobId,
      batch,
      attempt,
      version,
      entities,
      final,
      counts,
    ) => {
      const artifact = makeArtifact();
      return artifact.then((id) =>
        result(
          `SELECT cc.publish_job_batch_result($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10::jsonb) AS result`,
          [
            customer,
            jobId,
            batch,
            attempt,
            version,
            id,
            JSON.stringify(counts),
            final,
            null,
            JSON.stringify(entities),
          ],
        ),
      );
    };
    const publishFinal = async (
      jobId,
      entities,
      succeeded = entities.length,
    ) => {
      const { batch, attemptId } = await reserveAndClaim(jobId);
      const answer = await publishBatch(
        jobId,
        batch,
        attemptId,
        1,
        entities,
        true,
        countsOf(succeeded),
      );
      assert.equal(answer.outcome, 'published');
      return answer;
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
    const overlayOf = async (deviceId, field) =>
      (
        await admin(
          'SELECT * FROM cc.device_write_overlays WHERE customer_id=$1 AND device_id=$2 AND field=$3',
          [customer, deviceId, field],
        )
      )[0];
    const overlay = (deviceId) => overlayOf(deviceId, 'annotatedLocation');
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

    // Retention. A write job stays; a refresh job leaves a week after it finishes.
    await check(
      'write jobs stay, refresh jobs and their targets leave after seven days, previews and overlays when they lapse',
      async () => {
        const write = await planJob({ devices: ['a1'] });
        const writtenAt = new Date();
        await publishFinal(write.jobId, [
          entity(1, 'a1', writtenAt, { annotatedLocation: 'Room 12' }),
        ]);
        await migrator.query(
          "UPDATE cc.jobs SET finished_at=finished_at-interval '8 days' WHERE job_id=$1",
          [write.jobId],
        );
        const refresh = randomUUID();
        await result(
          'SELECT cc.create_entity_sync_job($1,1,$2,$3,$4,$5,$6,$7) AS result',
          [
            reader,
            customer,
            'device',
            '["a1","a2"]',
            100,
            refresh,
            randomUUID(),
          ],
        );
        await result(
          'SELECT cc.finish_entity_sync_batch($1,$2,$3,$4) AS result',
          [customer, refresh, 0, null],
        );
        await migrator.query(
          "UPDATE cc.jobs SET finished_at=finished_at-interval '8 days' WHERE job_id=$1",
          [refresh],
        );
        assert.equal(
          await result(
            'SELECT count(*)::int AS result FROM cc.job_targets WHERE job_id=$1',
            [refresh],
          ),
          2,
        );
        await resetSync();
        const lapsed = await requestAs(reader);
        await migrator.query(
          "UPDATE cc.device_sync_state SET sync_expires_at=clock_timestamp()-interval '1 minute' WHERE customer_id=$1",
          [customer],
        );
        const previewId = randomUUID();
        await admin(
          `INSERT INTO cc.device_update_previews(preview_id, display_id, customer_id, created_by, permission_version, generation, action, action_version, selected, eligible, unchanged, excluded, manifest_digest, expires_at)
          VALUES($1, cc.job_display_id('PV',nextval('cc.preview_number_pv')), $2, $3, 1, $4, 'annotated-location', 2, 1, 1, 0, 0, 'manifest-digest', clock_timestamp()-interval '25 hours')`,
          [previewId, customer, confirmer, generation],
        );
        await admin(
          `INSERT INTO cc.device_update_preview_targets(preview_id,ordinal,device_id,serial_number,org_unit_path,
            disposition) VALUES($1,0,'a1','SN-a1','/School A','eligible')`,
          [previewId],
        );
        await upsert([device('a1', { annotatedLocation: 'old' })], new Date());
        await admin(
          `INSERT INTO cc.device_write_overlays(customer_id,device_id,field,value,observed_at,source,job_id,expires_at)
          VALUES($1,'a1','annotatedLocation','Room 12',clock_timestamp()-interval '40 hours','write-response',$2,
            clock_timestamp()-interval '1 hour')`,
          [customer, write.jobId],
        );
        assert.ok(
          (await result('SELECT cc.purge_jobs($1,$2) AS result', [
            customer,
            100,
          ])) >= 1,
        );
        assert.equal(
          await result(
            'SELECT count(*)::int AS result FROM cc.jobs WHERE job_id=$1',
            [write.jobId],
          ),
          1,
        );
        assert.equal(
          await result(
            'SELECT count(*)::int AS result FROM cc.jobs WHERE job_id=$1',
            [refresh],
          ),
          0,
        );
        assert.equal(
          await result(
            'SELECT count(*)::int AS result FROM cc.job_targets WHERE job_id=$1',
            [refresh],
          ),
          0,
        );
        assert.equal(
          await result(
            'SELECT count(*)::int AS result FROM cc.entity_sync_jobs WHERE job_id=$1',
            [refresh],
          ),
          0,
        );
        const closed = await jobRow(lapsed.id);
        assert.equal(closed.status, 'failed');
        assert.equal(closed.failure, 'interrupted');
        assert.equal(
          await result(
            'SELECT count(*)::int AS result FROM cc.device_update_previews WHERE preview_id=$1',
            [previewId],
          ),
          0,
        );
        assert.equal(await overlay('a1'), undefined);
      },
    );

    // An empty inventory finishes a full sync.
    await check(
      'a full sync without pages finishes completed with no targets',
      async () => {
        await resetSync();
        const empty = await requestAs(reader);
        const attempt = randomUUID();
        await claimSync(empty.id, attempt);
        await finishSync(empty.id, attempt);
        const header = await jobRow(empty.id);
        assert.equal(header.status, 'completed');
        assert.equal(header.target_count, 0);
        assert.equal(header.succeeded, 0);
        assert.deepEqual(header.target_org_unit_paths, []);
        const expected = await adminRow(
          'SELECT count(*)::int AS count FROM cc.devices WHERE customer_id=$1 AND removed_at IS NULL',
          [customer],
        );
        assert.equal((await readAs(reader)).deviceCount, expected.count);
      },
    );

    // A full sync far above the ID list cap finishes with its count and its target paths.
    await check(
      'a full sync of 100,001 devices finishes with that count and records each target path',
      async () => {
        await resetSync();
        const large = await requestAs(reader);
        const attempt = randomUUID();
        await claimSync(large.id, attempt);
        for (let page = 0; page < 101; page += 1) {
          const devices = [];
          const size = page === 100 ? 1 : 1000;
          for (let index = 0; index < size; index += 1) {
            const number = page * 1000 + index;
            devices.push(
              device(`big${String(number).padStart(6, '0')}`, {
                orgUnitPath: number % 2 === 0 ? '/School A' : '/School B',
              }),
            );
          }
          await stage(large.id, attempt, devices);
        }
        await finishSync(large.id, attempt);
        const header = await jobRow(large.id);
        assert.equal(header.status, 'completed');
        assert.equal(header.target_count, 100001);
        assert.equal(header.succeeded, 100001);
        assert.deepEqual(header.target_org_unit_paths, [
          '/School A',
          '/School B',
        ]);
        const targets = await admin(
          'SELECT device_id,org_unit_path FROM cc.job_targets WHERE job_id=$1 AND device_id IN ($2,$3) ORDER BY device_id',
          [large.id, 'big000000', 'big000001'],
        );
        assert.deepEqual(targets, [
          { device_id: 'big000000', org_unit_path: '/School A' },
          { device_id: 'big000001', org_unit_path: '/School B' },
        ]);
        const listed = randomUUID();
        await result(
          'SELECT cc.create_entity_sync_job($1,1,$2,$3,$4,$5,$6,$7) AS result',
          [
            reader,
            customer,
            'device',
            '["big000000","big000001"]',
            100,
            listed,
            randomUUID(),
          ],
        );
        assert.deepEqual(
          await admin(
            'SELECT device_id,org_unit_path FROM cc.job_targets WHERE job_id=$1 ORDER BY device_id',
            [listed],
          ),
          [
            { device_id: 'big000000', org_unit_path: '/School A' },
            { device_id: 'big000001', org_unit_path: '/School B' },
          ],
        );
        assert.deepEqual((await jobRow(listed)).target_org_unit_paths, [
          '/School A',
          '/School B',
        ]);
        const tooMany = Array.from(
          { length: 100001 },
          (_, index) => `cap${index}`,
        );
        await rejects(
          result(
            'SELECT cc.create_entity_sync_job($1,1,$2,$3,$4,$5,$6,$7) AS result',
            [
              reader,
              customer,
              'device',
              JSON.stringify(tooMany),
              1000,
              randomUUID(),
              randomUUID(),
            ],
          ),
          '23514',
        );
        await result(
          'SELECT cc.abandon_entity_sync_job($1,1,$2,$3) AS result',
          [reader, customer, listed],
        );
      },
    );

    // The overlay rules of section 5.8.
    await check(
      'a Replace then a Clear leaves the row and the overlay null',
      async () => {
        await upsert(
          [
            device('x1', { annotatedLocation: 'old' }),
            device('x2', { annotatedLocation: 'old' }),
          ],
          new Date(Date.now() - 60 * 60 * 1000),
        );
        const replace = await planJob({ devices: ['x1', 'x2'] });
        const replacedAt = new Date();
        const replaced = await publishFinal(replace.jobId, [
          entity(1, 'x1', replacedAt, { annotatedLocation: 'Room 12' }),
          entity(2, 'x2', replacedAt, { annotatedLocation: 'Room 12' }),
        ]);
        assert.deepEqual(replaced.published, ['x1', 'x2']);
        for (const id of ['x1', 'x2']) {
          const row = await deviceRow(id);
          assert.equal(row.annotated_location, 'Room 12');
          assert.equal(
            row.annotated_location_observed_at.getTime(),
            replacedAt.getTime(),
          );
          const written = await overlay(id);
          assert.equal(written.value, 'Room 12');
          assert.equal(written.source, 'write-response');
          assert.equal(written.observed_at.getTime(), replacedAt.getTime());
        }
        const clear = await planJob({ devices: ['x1', 'x2'] });
        const clearedAt = new Date(replacedAt.getTime() + 1000);
        const cleared = await publishFinal(clear.jobId, [
          entity(1, 'x1', clearedAt, { annotatedLocation: null }),
          entity(2, 'x2', clearedAt, { annotatedLocation: null }),
        ]);
        assert.deepEqual(cleared.published, ['x1', 'x2']);
        for (const id of ['x1', 'x2']) {
          const row = await deviceRow(id);
          assert.equal(row.annotated_location, null);
          assert.equal(
            row.annotated_location_observed_at.getTime(),
            clearedAt.getTime(),
          );
          const written = await overlay(id);
          assert.equal(written.value, null);
          assert.equal(written.source, 'write-response');
          assert.equal(
            written.expires_at.getTime() - clearedAt.getTime(),
            36 * 60 * 60 * 1000,
          );
        }
      },
    );

    await check(
      'a list with the old value keeps the accepted write and a converging list deletes the overlay',
      async () => {
        const listed = new Date(Date.now() - 60 * 60 * 1000);
        await upsert([device('y1', { annotatedLocation: 'old' })], listed);
        const job = await planJob({ devices: ['y1'] });
        const writtenAt = new Date();
        const written = await publishFinal(job.jobId, [
          entity(1, 'y1', writtenAt, { annotatedLocation: 'Room 12' }),
        ]);
        assert.deepEqual(written.published, ['y1']);
        const readAt = new Date();
        await upsert(
          [device('y1', { annotatedLocation: 'Room 12' })],
          readAt,
          'read',
        );
        const afterRead = await overlay('y1');
        assert.equal(afterRead.value, 'Room 12');
        assert.equal(afterRead.source, 'refresh-read');
        assert.equal(afterRead.observed_at.getTime(), readAt.getTime());
        const laggedAt = new Date(Date.now() + 1000);
        await upsert([device('y1', { annotatedLocation: 'old' })], laggedAt);
        assert.equal((await deviceRow('y1')).annotated_location, 'Room 12');
        assert.equal((await overlay('y1')).value, 'Room 12');
        await upsert(
          [device('y1', { annotatedLocation: 'Room 12' })],
          new Date(Date.now() + 2000),
        );
        assert.equal((await deviceRow('y1')).annotated_location, 'Room 12');
        assert.equal(await overlay('y1'), undefined);
        assert.equal(
          (await deviceRow('y1')).annotated_location_observed_at.getTime(),
          readAt.getTime(),
        );
      },
    );

    await check(
      'an Asset tag write publishes the tag, its stamp, and its overlay, and a lagged list keeps it',
      async () => {
        const listed = new Date(Date.now() - 60 * 60 * 1000);
        await upsert(
          [
            device('at1', { assetTag: 'HS-OLD-1' }),
            device('at2', { assetTag: 'HS-OLD-2' }),
          ],
          listed,
        );
        const job = await planJob({ devices: ['at1', 'at2'] });
        const writtenAt = new Date();
        const published = await publishFinal(job.jobId, [
          entity(1, 'at1', writtenAt, { annotatedAssetId: 'PV-CART-07' }),
          entity(2, 'at2', writtenAt, { annotatedAssetId: 'PV-CART-07' }),
        ]);
        assert.deepEqual(published.published, ['at1', 'at2']);
        for (const id of ['at1', 'at2']) {
          const row = await assetRow(id);
          assert.equal(row.asset_tag, 'PV-CART-07');
          assert.equal(
            row.asset_tag_observed_at.getTime(),
            writtenAt.getTime(),
            'The write stamps the Asset tag with its observation time.',
          );
          const written = await overlayOf(id, 'annotatedAssetId');
          assert.equal(written.value, 'PV-CART-07');
          assert.equal(written.source, 'write-response');
          assert.equal(written.observed_at.getTime(), writtenAt.getTime());
          assert.equal(
            written.expires_at.getTime() - writtenAt.getTime(),
            36 * 60 * 60 * 1000,
          );
        }
        assert.equal((await jobRow(job.jobId)).status, 'completed');
        // A lagged list, stamped after the write, keeps the accepted tag and its overlay.
        await upsert(
          [
            device('at1', { assetTag: 'HS-OLD-1' }),
            device('at2', { assetTag: 'HS-OLD-2' }),
          ],
          new Date(writtenAt.getTime() + 1000),
        );
        for (const id of ['at1', 'at2']) {
          const row = await assetRow(id);
          assert.equal(row.asset_tag, 'PV-CART-07');
          assert.equal(
            row.asset_tag_observed_at.getTime(),
            writtenAt.getTime(),
          );
          assert.equal(
            (await overlayOf(id, 'annotatedAssetId')).value,
            'PV-CART-07',
          );
        }
        // A list of the accepted tag converges the overlay and keeps the value.
        await upsert(
          [
            device('at1', { assetTag: 'PV-CART-07' }),
            device('at2', { assetTag: 'PV-CART-07' }),
          ],
          new Date(writtenAt.getTime() + 2000),
        );
        for (const id of ['at1', 'at2']) {
          assert.equal((await assetRow(id)).asset_tag, 'PV-CART-07');
          assert.equal(await overlayOf(id, 'annotatedAssetId'), undefined);
        }
      },
    );

    // Section 5 of the addendum: the status field follows the same overlay and observation rules.
    await check(
      'a status list converges its overlay and leaves a different annotated-location overlay',
      async () => {
        const listed = new Date(Date.now() - 60 * 60 * 1000);
        await upsert(
          [device('st1', { annotatedLocation: 'Room 12', status: 'DISABLED' })],
          listed,
        );
        const job = await planJob({ devices: ['st1'] });
        const writtenAt = new Date(Date.now() - 30 * 60 * 1000);
        await admin(
          `INSERT INTO cc.device_write_overlays(customer_id,device_id,field,value,observed_at,source,job_id,expires_at)
          VALUES($1,'st1','annotatedLocation','Room 12',$2::timestamptz,'write-response',$3,$2::timestamptz+interval '36 hours'),
            ($1,'st1','status','DISABLED',$2::timestamptz,'write-response',$3,$2::timestamptz+interval '36 hours')`,
          [customer, writtenAt, job.jobId],
        );
        const laggedAt = new Date();
        await upsert(
          [device('st1', { annotatedLocation: 'old', status: 'DISABLED' })],
          laggedAt,
        );
        assert.equal(
          await overlayOf('st1', 'status'),
          undefined,
          'The matching status list converges the status overlay.',
        );
        assert.ok(
          await overlayOf('st1', 'annotatedLocation'),
          'The different annotated-location list keeps that overlay.',
        );
        assert.equal((await deviceRow('st1')).status, 'DISABLED');
        await upsert(
          [device('st1', { annotatedLocation: 'old', status: 'ACTIVE' })],
          new Date(laggedAt.getTime() + 1000),
        );
        assert.equal(
          (await deviceRow('st1')).status,
          'ACTIVE',
          'The next ACTIVE list reads ACTIVE again.',
        );
        assert.equal((await deviceRow('st1')).annotated_location, 'Room 12');
      },
    );

    await check(
      'a refresh read moves the live status overlay and its stamp',
      async () => {
        const listed = new Date(Date.now() - 60 * 60 * 1000);
        await upsert([device('st2', { status: 'ACTIVE' })], listed);
        const job = await planJob({ devices: ['st2'] });
        const writtenAt = new Date(Date.now() - 45 * 60 * 1000);
        await admin(
          `INSERT INTO cc.device_write_overlays(customer_id,device_id,field,value,observed_at,source,job_id,expires_at)
          VALUES($1,'st2','status','DISABLED',$2::timestamptz,'write-response',$3,$2::timestamptz+interval '36 hours')`,
          [customer, writtenAt, job.jobId],
        );
        const readAt = new Date();
        await upsert([device('st2', { status: 'DISABLED' })], readAt, 'read');
        const first = await overlayOf('st2', 'status');
        assert.equal(first.value, 'DISABLED');
        assert.equal(first.source, 'refresh-read');
        assert.equal(first.observed_at.getTime(), readAt.getTime());
        assert.equal((await deviceRow('st2')).status, 'DISABLED');
        assert.equal(
          (await deviceRow('st2')).status_observed_at.getTime(),
          readAt.getTime(),
        );
        const nextRead = new Date(readAt.getTime() + 1000);
        await upsert([device('st2', { status: 'ACTIVE' })], nextRead, 'read');
        const second = await overlayOf('st2', 'status');
        assert.equal(second.value, 'ACTIVE');
        assert.equal(second.source, 'refresh-read');
        assert.equal(second.observed_at.getTime(), nextRead.getTime());
        assert.equal((await deviceRow('st2')).status, 'ACTIVE');
      },
    );

    // Section 8, List lag row: each of the three fields keeps its value through a lagged list, an
    // equal list deletes the overlay, and a path converges without case. This case measures the list
    // rule of cc.upsert_devices alone, so the fixtures set the row and insert the overlay directly.
    // The publish side of the same rule runs in the job-batch-runner suite.
    await check(
      'a lagged list keeps the annotated-user, notes, and organization-unit overlays',
      async () => {
        const old = {
          annotatedUser: 'old@example.org',
          notes: 'Old note',
          orgUnitPath: '/School A',
        };
        const written = {
          annotatedUser: 'new@example.org',
          notes: 'New note',
          orgUnitPath: '/School B',
        };
        await upsert(
          [device('lu1', written)],
          new Date(Date.now() - 60 * 60 * 1000),
        );
        const job = await planJob({ devices: ['lu1'] });
        const writtenAt = new Date();
        for (const [field, value] of Object.entries(written))
          await admin(
            `INSERT INTO cc.device_write_overlays(customer_id,device_id,field,value,observed_at,source,job_id,expires_at)
              VALUES($1,'lu1',$2,$3,$4::timestamptz,'write-response',$5,$4::timestamptz+interval '36 hours')`,
            [customer, field, value, writtenAt, job.jobId],
          );
        await upsert([device('lu1', old)], new Date());
        const row = await lagRow('lu1');
        assert.equal(
          row.annotated_user,
          'new@example.org',
          'The lagged list keeps the annotated-user value.',
        );
        assert.equal(
          row.notes,
          'New note',
          'The lagged list keeps the notes value.',
        );
        assert.equal(
          row.org_unit_path,
          '/School B',
          'The lagged list keeps the destination organization unit.',
        );
        assert.equal(
          row.annotated_user_observed_at,
          null,
          'A list never sets the annotated-user stamp.',
        );
        assert.equal(
          row.notes_observed_at,
          null,
          'A list never sets the notes stamp.',
        );
        assert.equal(
          row.org_unit_path_observed_at,
          null,
          'A list never sets the organization-unit stamp.',
        );
        assert.ok(await overlayOf('lu1', 'annotatedUser'));
        assert.ok(await overlayOf('lu1', 'notes'));
        assert.ok(await overlayOf('lu1', 'orgUnitPath'));
      },
    );

    await check(
      'an equal list deletes each annotation overlay and keeps its value',
      async () => {
        const written = {
          annotatedUser: 'new@example.org',
          notes: 'New note',
          orgUnitPath: '/School B',
        };
        await upsert(
          [device('lu2', written)],
          new Date(Date.now() - 60 * 60 * 1000),
        );
        const job = await planJob({ devices: ['lu2'] });
        const writtenAt = new Date();
        for (const [field, value] of Object.entries(written))
          await admin(
            `INSERT INTO cc.device_write_overlays(customer_id,device_id,field,value,observed_at,source,job_id,expires_at)
              VALUES($1,'lu2',$2,$3,$4::timestamptz,'write-response',$5,$4::timestamptz+interval '36 hours')`,
            [customer, field, value, writtenAt, job.jobId],
          );
        await upsert([device('lu2', written)], new Date());
        const row = await lagRow('lu2');
        assert.equal(row.annotated_user, 'new@example.org');
        assert.equal(row.notes, 'New note');
        assert.equal(row.org_unit_path, '/School B');
        assert.equal(await overlayOf('lu2', 'annotatedUser'), undefined);
        assert.equal(await overlayOf('lu2', 'notes'), undefined);
        assert.equal(await overlayOf('lu2', 'orgUnitPath'), undefined);
        assert.equal(
          row.annotated_user_observed_at,
          null,
          'The converging list sets no stamp.',
        );
        assert.equal(row.notes_observed_at, null);
        assert.equal(row.org_unit_path_observed_at, null);
        await upsert(
          [
            device('lu2', {
              annotatedUser: 'later@example.org',
              notes: 'Later note',
              orgUnitPath: '/School C',
            }),
          ],
          new Date(Date.now() + 1000),
        );
        const later = await lagRow('lu2');
        assert.equal(
          later.annotated_user,
          'later@example.org',
          'Without an overlay the next list sets the annotated user.',
        );
        assert.equal(later.notes, 'Later note');
        assert.equal(later.org_unit_path, '/School C');
      },
    );

    await check(
      'a list of the destination path in other case converges the organization-unit overlay',
      async () => {
        await upsert(
          [device('lu3', { orgUnitPath: '/School A' })],
          new Date(Date.now() - 60 * 60 * 1000),
        );
        const job = await planJob({ devices: ['lu3'] });
        const writtenAt = new Date();
        await admin(
          `INSERT INTO cc.device_write_overlays(customer_id,device_id,field,value,observed_at,source,job_id,expires_at)
            VALUES($1,'lu3','orgUnitPath','/School A',$2::timestamptz,'write-response',$3,$2::timestamptz+interval '36 hours')`,
          [customer, writtenAt, job.jobId],
        );
        await upsert([device('lu3', { orgUnitPath: '/school a' })], new Date());
        const row = await lagRow('lu3');
        assert.equal(
          row.org_unit_path,
          '/School A',
          'The converging list keeps Google casing of the written path.',
        );
        assert.equal(
          await overlayOf('lu3', 'orgUnitPath'),
          undefined,
          'A path converges without case.',
        );
      },
    );

    await check(
      'the overlay field check accepts the annotation fields and refuses an unknown one',
      async () => {
        const job = await planJob({ devices: ['lu5'] });
        for (const field of [
          'annotatedUser',
          'annotatedAssetId',
          'notes',
          'orgUnitPath',
        ])
          await admin(
            `INSERT INTO cc.device_write_overlays(customer_id,device_id,field,value,observed_at,source,job_id,expires_at)
              VALUES($1,'lu5',$2,'value',clock_timestamp(),'write-response',$3,clock_timestamp()+interval '36 hours')`,
            [customer, field, job.jobId],
          );
        await rejects(
          admin(
            `INSERT INTO cc.device_write_overlays(customer_id,device_id,field,value,observed_at,source,job_id,expires_at)
              VALUES($1,'lu5','serialNumber','value',clock_timestamp(),'write-response',$2,clock_timestamp()+interval '36 hours')`,
            [customer, job.jobId],
          ),
          '23514',
        );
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
        const job = await planJob({ devices: ['z1'] });
        const writtenAt = new Date();
        const published = await publishFinal(job.jobId, [
          entity(1, 'z1', writtenAt, { annotatedLocation: 'Room 12' }),
        ]);
        assert.deepEqual(published.published, ['z1']);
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
        assert.equal((await overlay('z1')).source, 'write-response');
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
    await check(
      'a full sync that removes devices waits without a lock on the later device',
      async () => {
        await resetSync();
        // The later devices land first, so an unordered removal reaches them before it waits.
        await upsert([device('rf-c')], new Date(Date.now() - 60 * 60 * 1000));
        await upsert([device('rf-b')], new Date(Date.now() - 60 * 60 * 1000));
        await upsert([device('rf-a')], new Date(Date.now() - 60 * 60 * 1000));
        const sync = await requestAs(reader);
        const attempt = randomUUID();
        await claimSync(sync.id, attempt);
        await stage(sync.id, attempt, [device('rf-kept')]);
        const holder = await connect('cc-migrator', 'cc-app');
        const finisher = await connect('cc-app', 'cc-app');
        const prober = await connect('cc-migrator', 'cc-app');
        let finish = null;
        try {
          const finisherPid = (
            await finisher.query('SELECT pg_backend_pid() AS pid')
          ).rows[0].pid;
          await holder.query('BEGIN');
          await holder.query(
            'SELECT 1 FROM cc.devices WHERE customer_id=$1 AND device_id=$2 FOR UPDATE',
            [customer, 'rf-a'],
          );
          finish = finisher.query(
            'SELECT cc.finish_device_sync($1,$2,$3,$4,$5) AS result',
            [customer, sync.id, attempt, null, null],
          );
          finish.catch(() => undefined);
          let waiting = false;
          for (let round = 0; round < 200 && !waiting; round += 1) {
            const state = await adminRow(
              'SELECT cardinality(pg_blocking_pids($1))>0 AS blocked',
              [finisherPid],
            );
            waiting = state?.blocked === true;
            if (!waiting) await sleep(20);
          }
          assert.equal(waiting, true, 'The removal waits for rf-a.');
          // The waiting removal already holds its header lock (section 1.8, review F11).
          await prober.query("SET lock_timeout='750ms'");
          const headerProbe = await prober
            .query(
              'SELECT 1 FROM cc.jobs WHERE job_id=$1 FOR NO KEY UPDATE NOWAIT',
              [sync.id],
            )
            .then(
              () => 'taken',
              (error) => (error.code === '55P03' ? 'locked' : error.message),
            );
          assert.equal(
            headerProbe,
            'locked',
            'The removal locks its header before its device rows.',
          );
          // The waiting removal holds no lock on the later devices.
          const probe = async (deviceId) => {
            await prober.query("SET lock_timeout='750ms'");
            try {
              await prober.query(
                'SELECT 1 FROM cc.devices WHERE customer_id=$1 AND device_id=$2 FOR UPDATE',
                [customer, deviceId],
              );
              return 'taken';
            } catch (error) {
              if (error.code === '55P03') return 'locked';
              throw error;
            }
          };
          assert.equal(await probe('rf-b'), 'taken');
          assert.equal(await probe('rf-c'), 'taken');
          await holder.query('COMMIT');
          assert.equal((await finish).rows[0].result.status, 'ready');
          assert.deepEqual(
            (
              await admin(
                `SELECT device_id FROM cc.devices WHERE customer_id=$1 AND device_id LIKE 'rf-%'
                  AND removed_at IS NOT NULL ORDER BY device_id`,
                [customer],
              )
            ).map((row) => row.device_id),
            ['rf-a', 'rf-b', 'rf-c'],
          );
          assert.equal((await deviceRow('rf-kept')).removed_at, null);
        } finally {
          // An abandoned finish may keep the full-sync lease. Let it run out, then clear the lease.
          await Promise.allSettled([holder.end(), prober.end()]);
          if (finish)
            await Promise.allSettled([
              finish.then(
                () => undefined,
                () => undefined,
              ),
            ]);
          await migrator
            .query(
              `UPDATE cc.device_sync_state SET sync_id=NULL,sync_actor=NULL,sync_generation=NULL,
                sync_attempt=NULL,sync_expires_at=NULL WHERE customer_id=$1`,
              [customer],
            )
            .catch(() => undefined);
          await Promise.allSettled([finisher.end()]);
        }
      },
    );

    // Section 1.2 and review F13: a failed full-sync finish records its own observed target paths.
    await check(
      'a failed full sync records its observed target paths, with and without staged devices',
      async () => {
        await resetSync();
        const partial = await requestAs(reader);
        const partialAttempt = randomUUID();
        await claimSync(partial.id, partialAttempt);
        await stage(partial.id, partialAttempt, [
          device('fs-a', { orgUnitPath: '/School A' }),
          device('fs-b', { orgUnitPath: '/School B' }),
        ]);
        const before = await publications(partial.id);
        await finishSync(partial.id, partialAttempt, 'quota');
        const header = await jobRow(partial.id);
        assert.equal(header.status, 'failed');
        assert.equal(header.failure, 'quota');
        assert.equal(header.target_count, 2);
        assert.equal(header.succeeded, 2);
        assert.deepEqual(header.target_org_unit_paths, [
          '/School A',
          '/School B',
        ]);
        assert.ok(
          header.finished_at,
          'A failed full sync records its finish time.',
        );
        assert.equal(await publications(partial.id), before + 1);
        const empty = await requestAs(reader);
        const emptyAttempt = randomUUID();
        await claimSync(empty.id, emptyAttempt);
        await finishSync(empty.id, emptyAttempt, 'quota');
        const emptyHeader = await jobRow(empty.id);
        assert.equal(emptyHeader.status, 'failed');
        assert.equal(emptyHeader.target_count, 0);
        assert.deepEqual(emptyHeader.target_org_unit_paths, []);
        await resetSync();
      },
    );

    // Section 1.5 and review F12: the purge closes no header that finished or renewed in its wait.
    await check(
      'the purge leaves a full sync that finished in its wait completed',
      async () => {
        await resetSync();
        const sync = await requestAs(reader);
        const attempt = randomUUID();
        await claimSync(sync.id, attempt);
        // The committed lease lapses, so the purge selects the header. The worker renews the lease in
        // the transaction that finishes the sync, before the purge revalidates.
        await migrator.query(
          "UPDATE cc.device_sync_state SET sync_expires_at=clock_timestamp()-interval '1 minute' WHERE customer_id=$1",
          [customer],
        );
        const finisher = await connect('cc-migrator', 'cc-app');
        const purge = await connect('cc-migrator', 'cc-app');
        let purgeRun = null;
        try {
          const finisherPid = (
            await finisher.query('SELECT pg_backend_pid() AS pid')
          ).rows[0].pid;
          const purgePid = (await purge.query('SELECT pg_backend_pid() AS pid'))
            .rows[0].pid;
          await finisher.query('BEGIN');
          await finisher.query(
            "UPDATE cc.device_sync_state SET sync_expires_at=clock_timestamp()+interval '10 minutes' WHERE customer_id=$1",
            [customer],
          );
          const finished = await finisher.query(
            'SELECT cc.finish_device_sync($1,$2,$3,$4,$5) AS result',
            [customer, sync.id, attempt, null, null],
          );
          assert.equal(finished.rows[0].result.status, 'ready');
          assert.equal(
            (
              await finisher.query(
                'SELECT status FROM cc.jobs WHERE job_id=$1',
                [sync.id],
              )
            ).rows[0].status,
            'completed',
          );
          purgeRun = purge.query('SELECT cc.purge_jobs($1,$2) AS result', [
            customer,
            100,
          ]);
          purgeRun.catch(() => undefined);
          assert.equal(
            await waitsFor(purgePid, finisherPid),
            true,
            'The purge waits for the finishing sync.',
          );
          await finisher.query('COMMIT');
          const settled = await jobRow(sync.id);
          const published = await publications(sync.id);
          await purgeRun;
          const header = await jobRow(sync.id);
          assert.equal(header.status, 'completed');
          assert.equal(header.failure, null);
          assert.equal(header.revision, settled.revision);
          assert.equal(await publications(sync.id), published);
        } finally {
          await finisher.query('ROLLBACK').catch(() => undefined);
          if (purgeRun) await purgeRun.catch(() => undefined);
          await Promise.allSettled([finisher.end(), purge.end()]);
          await resetSync();
        }
      },
    );

    await check(
      'the purge leaves a full sync that renewed its lease in the wait running',
      async () => {
        await resetSync();
        const sync = await requestAs(reader);
        const attempt = randomUUID();
        await claimSync(sync.id, attempt);
        await migrator.query(
          "UPDATE cc.device_sync_state SET sync_expires_at=clock_timestamp()-interval '1 minute' WHERE customer_id=$1",
          [customer],
        );
        const renewer = await connect('cc-migrator', 'cc-app');
        const purge = await connect('cc-migrator', 'cc-app');
        let purgeRun = null;
        let waited = false;
        try {
          const renewerPid = (
            await renewer.query('SELECT pg_backend_pid() AS pid')
          ).rows[0].pid;
          const purgePid = (await purge.query('SELECT pg_backend_pid() AS pid'))
            .rows[0].pid;
          await renewer.query('BEGIN');
          await renewer.query(
            "UPDATE cc.device_sync_state SET sync_expires_at=clock_timestamp()+interval '10 minutes' WHERE customer_id=$1",
            [customer],
          );
          purgeRun = purge.query('SELECT cc.purge_jobs($1,$2) AS result', [
            customer,
            100,
          ]);
          purgeRun.catch(() => undefined);
          waited = await waitsBriefly(purgePid, renewerPid);
          await renewer.query('COMMIT');
          await purgeRun;
        } finally {
          await renewer.query('ROLLBACK').catch(() => undefined);
          if (purgeRun) await purgeRun.catch(() => undefined);
          await Promise.allSettled([renewer.end(), purge.end()]);
        }
        const header = await jobRow(sync.id);
        assert.equal(header.status, 'running');
        assert.equal(header.finished_at, null);
        assert.equal(
          waited,
          true,
          'The purge waits for the renewed sync lease.',
        );
        await resetSync();
      },
    );

    await check(
      'the purge leaves a refresh job that finished in its wait completed',
      async () => {
        const refresh = randomUUID();
        await result(
          'SELECT cc.create_entity_sync_job($1,1,$2,$3,$4,$5,$6,$7) AS result',
          [
            reader,
            customer,
            'device',
            '["a1","a2"]',
            100,
            refresh,
            randomUUID(),
          ],
        );
        // An unfinished refresh job older than two hours is closable.
        await migrator.query(
          "UPDATE cc.jobs SET created_at=created_at-interval '3 hours' WHERE job_id=$1",
          [refresh],
        );
        const finisher = await connect('cc-migrator', 'cc-app');
        const purge = await connect('cc-migrator', 'cc-app');
        let purgeRun = null;
        try {
          const finisherPid = (
            await finisher.query('SELECT pg_backend_pid() AS pid')
          ).rows[0].pid;
          const purgePid = (await purge.query('SELECT pg_backend_pid() AS pid'))
            .rows[0].pid;
          await finisher.query('BEGIN');
          const batch = await finisher.query(
            'SELECT cc.finish_entity_sync_batch($1,$2,$3,$4) AS result',
            [customer, refresh, 0, null],
          );
          assert.ok(batch.rows[0].result.finishedAt);
          purgeRun = purge.query('SELECT cc.purge_jobs($1,$2) AS result', [
            customer,
            100,
          ]);
          purgeRun.catch(() => undefined);
          assert.equal(
            await waitsFor(purgePid, finisherPid),
            true,
            'The purge waits for the finishing refresh job.',
          );
          await finisher.query('COMMIT');
          const settled = await jobRow(refresh);
          const published = await publications(refresh);
          await purgeRun;
          const header = await jobRow(refresh);
          assert.equal(header.status, 'completed');
          assert.equal(header.revision, settled.revision);
          assert.equal(await publications(refresh), published);
        } finally {
          await finisher.query('ROLLBACK').catch(() => undefined);
          if (purgeRun) await purgeRun.catch(() => undefined);
          await Promise.allSettled([finisher.end(), purge.end()]);
          await resetSync();
        }
      },
    );

    // Rule 2 of the round-4 audit: a lease fence reads the clock after its row lock.
    await check(
      'a request that waited for the state lock replaces the sync whose lease lapsed in the wait',
      async () => {
        await resetSync();
        const sync = await requestAs(reader);
        const attempt = randomUUID();
        await claimSync(sync.id, attempt);
        await migrator.query(
          "UPDATE cc.device_sync_state SET sync_expires_at=clock_timestamp()+interval '2 seconds' WHERE customer_id=$1",
          [customer],
        );
        const holder = await connect('cc-migrator', 'cc-app');
        const requester = await connect('cc-app', 'cc-app');
        let requestRun = null;
        try {
          const holderPid = (
            await holder.query('SELECT pg_backend_pid() AS pid')
          ).rows[0].pid;
          const requesterPid = (
            await requester.query('SELECT pg_backend_pid() AS pid')
          ).rows[0].pid;
          await holder.query('BEGIN');
          await holder.query(
            'SELECT 1 FROM cc.device_sync_state WHERE customer_id=$1 FOR UPDATE',
            [customer],
          );
          const replacement = randomUUID();
          requestRun = requester
            .query(
              'SELECT cc.request_device_sync($1,$2,$3,$4,$5,$6) AS result',
              [reader, 1, customer, generation, replacement, randomUUID()],
            )
            .then(
              (answer) => ({ state: answer.rows[0].result }),
              (error) => ({ error }),
            );
          assert.equal(
            await waitsFor(requesterPid, holderPid),
            true,
            'The request waits for the state lock.',
          );
          await sleep(2200);
          await holder.query('COMMIT');
          const answer = await requestRun;
          assert.equal(answer.error?.message ?? 'no error', 'no error');
          assert.equal(answer.state.status, 'running');
          assert.equal((await syncState()).sync_id, replacement);
          const replaced = await jobRow(sync.id);
          assert.equal(replaced.status, 'failed');
          assert.equal(replaced.failure, 'interrupted');
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          if (requestRun) await requestRun.catch(() => undefined);
          await Promise.allSettled([holder.end(), requester.end()]);
          await resetSync();
        }
      },
    );

    await check('a lease that waited past its expiry is rejected', async () => {
      await resetSync();
      const sync = await requestAs(reader);
      const attempt = randomUUID();
      await claimSync(sync.id, attempt);
      await migrator.query(
        "UPDATE cc.device_sync_state SET sync_expires_at=clock_timestamp()+interval '2 seconds' WHERE customer_id=$1",
        [customer],
      );
      const holder = await connect('cc-migrator', 'cc-app');
      const renewer = await connect('cc-migrator', 'cc-app');
      let renewal = null;
      try {
        const holderPid = (await holder.query('SELECT pg_backend_pid() AS pid'))
          .rows[0].pid;
        const renewerPid = (
          await renewer.query('SELECT pg_backend_pid() AS pid')
        ).rows[0].pid;
        await holder.query('BEGIN');
        await holder.query(
          'SELECT 1 FROM cc.device_sync_state WHERE customer_id=$1 FOR UPDATE',
          [customer],
        );
        renewal = renewer
          .query('SELECT cc.device_sync_lease($1,$2,$3)', [
            customer,
            sync.id,
            attempt,
          ])
          .then(
            () => 'renewed',
            (error) => error.detail ?? error.message,
          );
        assert.equal(
          await waitsFor(renewerPid, holderPid),
          true,
          'The renewal waits for the state lock.',
        );
        await sleep(2200);
        await holder.query('COMMIT');
        const answer = await renewal;
        assert.equal(answer, 'device-sync-changed');
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined);
        if (renewal) await renewal.catch(() => undefined);
        await Promise.allSettled([holder.end(), renewer.end()]);
        await resetSync();
      }
    });

    await check(
      'a finish that waited past its expiry is rejected',
      async () => {
        await resetSync();
        const sync = await requestAs(reader);
        const attempt = randomUUID();
        await claimSync(sync.id, attempt);
        await migrator.query(
          "UPDATE cc.device_sync_state SET sync_expires_at=clock_timestamp()+interval '2 seconds' WHERE customer_id=$1",
          [customer],
        );
        const holder = await connect('cc-migrator', 'cc-app');
        const finisher = await connect('cc-migrator', 'cc-app');
        let finishRun = null;
        try {
          const holderPid = (
            await holder.query('SELECT pg_backend_pid() AS pid')
          ).rows[0].pid;
          const finisherPid = (
            await finisher.query('SELECT pg_backend_pid() AS pid')
          ).rows[0].pid;
          await holder.query('BEGIN');
          await holder.query(
            'SELECT 1 FROM cc.device_sync_state WHERE customer_id=$1 FOR UPDATE',
            [customer],
          );
          finishRun = finisher
            .query('SELECT cc.finish_device_sync($1,$2,$3,$4,$5) AS result', [
              customer,
              sync.id,
              attempt,
              null,
              null,
            ])
            .then(
              (answer) => ({ status: answer.rows[0].result.status }),
              (error) => ({ error: error.detail ?? error.message }),
            );
          assert.equal(
            await waitsFor(finisherPid, holderPid),
            true,
            'The finish waits for the state lock.',
          );
          await sleep(2200);
          await holder.query('COMMIT');
          const answer = await finishRun;
          assert.equal(
            answer.error ?? answer.status ?? 'no answer',
            'device-sync-changed',
          );
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          if (finishRun) await finishRun.catch(() => undefined);
          await Promise.allSettled([holder.end(), finisher.end()]);
          await resetSync();
        }
      },
    );

    // The publication outbox of section 3.6.
    await check(
      'the relay reads progress-only and refresh rows at once and other rows after five seconds',
      async () => {
        const job = await planJob({ devices: ['p1'] });
        await upsert([device('p1')], new Date(Date.now() - 60 * 60 * 1000));
        const reserved = await reserveAndClaim(job.jobId);
        const progress = await publishBatch(
          job.jobId,
          reserved.batch,
          reserved.attemptId,
          1,
          [
            entity(1, 'p1', new Date(), {
              annotatedLocation: 'Room 12',
            }),
          ],
          false,
          countsOf(1),
        );
        assert.equal(progress.outcome, 'published');
        const publication = progress.publication;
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
        await resetSync();
        const refresh = await requestAs(reader);
        const refreshElement = (await relay()).find(
          (element) => element.jobId === refresh.id,
        );
        assert.ok(refreshElement, 'A refresh row is read at once.');
        assert.deepEqual(refreshElement.deviceIds, []);
        assert.equal(refreshElement.batchCount, null);
        assert.equal(
          refreshElement.displayId,
          (await jobRow(refresh.id)).display_id,
        );
        assert.equal(refreshElement.statusChanged, true);
        const syncAttempt = randomUUID();
        await claimSync(refresh.id, syncAttempt);
        await stage(refresh.id, syncAttempt, [device('big000000')]);
        const staged = (await relay()).filter(
          (element) => element.jobId === refresh.id,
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
        // The final version ends the batch, so the job does not hold a live lease.
        await publishBatch(
          job.jobId,
          reserved.batch,
          reserved.attemptId,
          2,
          [],
          true,
          countsOf(1),
        );
      },
    );

    // Section 5.8: a lock-contended observation waits for the publication and then sees its overlay.
    await check(
      'a list blocked behind a settlement keeps the accepted value and its overlay',
      async () => {
        await upsert(
          [device('n1', { annotatedLocation: 'Old' })],
          new Date(Date.now() - 60 * 60 * 1000),
        );
        const job = await planJob({ devices: ['n1'] });
        const reserved = await reserveAndClaim(job.jobId);
        const artifact = await makeArtifact();
        const publishedAt = new Date();
        const writer = await connect('cc-app', 'cc-app');
        const lister = await connect('cc-app', 'cc-app');
        try {
          await writer.query('BEGIN');
          const published = await writer.query(
            `SELECT cc.publish_job_batch_result($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10::jsonb) AS result`,
            [
              customer,
              job.jobId,
              reserved.batch,
              reserved.attemptId,
              1,
              artifact,
              JSON.stringify(countsOf(1)),
              true,
              null,
              JSON.stringify([
                entity(1, 'n1', publishedAt, {
                  annotatedLocation: 'Room 12',
                }),
              ]),
            ],
          );
          assert.equal(published.rows[0].result.outcome, 'published');
          const pid = (await lister.query('SELECT pg_backend_pid() AS pid'))
            .rows[0].pid;
          const pending = lister.query(
            'SELECT cc.upsert_devices($1,$2,$3,$4) AS result',
            [
              customer,
              JSON.stringify([device('n1', { annotatedLocation: 'Old' })]),
              new Date(),
              'list',
            ],
          );
          // A failing poll must not leave a rejected query unhandled.
          pending.catch(() => undefined);
          let waiting = false;
          for (let round = 0; round < 100 && !waiting; round += 1) {
            const state = await adminRow(
              'SELECT cardinality(pg_blocking_pids($1))>0 AS blocked',
              [pid],
            );
            waiting = state?.blocked === true;
            if (!waiting) await sleep(20);
          }
          assert.equal(waiting, true, 'The list waits for the publication.');
          await writer.query('COMMIT');
          await pending;
          assert.equal((await deviceRow('n1')).annotated_location, 'Room 12');
          assert.equal((await overlay('n1')).value, 'Room 12');
        } finally {
          await Promise.allSettled([writer.end(), lister.end()]);
        }
      },
    );

    // The read passes rule 2 with its stamp and moves the overlay it waited on.
    await check(
      'a read blocked behind a settlement applies its newer stamp to the row and the overlay',
      async () => {
        await upsert(
          [device('n2', { annotatedLocation: 'Old' })],
          new Date(Date.now() - 60 * 60 * 1000),
        );
        const job = await planJob({ devices: ['n2'] });
        const reserved = await reserveAndClaim(job.jobId);
        const artifact = await makeArtifact();
        const settledAt = new Date();
        const readAt = new Date(settledAt.getTime() + 5000);
        const writer = await connect('cc-app', 'cc-app');
        const readerSession = await connect('cc-app', 'cc-app');
        try {
          await writer.query('BEGIN');
          const published = await writer.query(
            `SELECT cc.publish_job_batch_result($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10::jsonb) AS result`,
            [
              customer,
              job.jobId,
              reserved.batch,
              reserved.attemptId,
              1,
              artifact,
              JSON.stringify(countsOf(1)),
              true,
              null,
              JSON.stringify([
                entity(1, 'n2', settledAt, {
                  annotatedLocation: 'Room 12',
                }),
              ]),
            ],
          );
          assert.equal(published.rows[0].result.outcome, 'published');
          const pid = (
            await readerSession.query('SELECT pg_backend_pid() AS pid')
          ).rows[0].pid;
          const pending = readerSession.query(
            'SELECT cc.upsert_devices($1,$2,$3,$4) AS result',
            [
              customer,
              JSON.stringify([device('n2', { annotatedLocation: 'Room 9' })]),
              readAt,
              'read',
            ],
          );
          // A failing poll must not leave a rejected query unhandled.
          pending.catch(() => undefined);
          let waiting = false;
          for (let round = 0; round < 100 && !waiting; round += 1) {
            const state = await adminRow(
              'SELECT cardinality(pg_blocking_pids($1))>0 AS blocked',
              [pid],
            );
            waiting = state?.blocked === true;
            if (!waiting) await sleep(20);
          }
          assert.equal(waiting, true, 'The read waits for the publication.');
          await writer.query('COMMIT');
          await pending;
          const row = await deviceRow('n2');
          assert.equal(row.annotated_location, 'Room 9');
          assert.equal(
            row.annotated_location_observed_at.getTime(),
            readAt.getTime(),
          );
          const written = await overlay('n2');
          assert.equal(written.value, 'Room 9');
          assert.equal(written.source, 'refresh-read');
          assert.equal(written.observed_at.getTime(), readAt.getTime());
        } finally {
          await Promise.allSettled([writer.end(), readerSession.end()]);
        }
      },
    );

    // Section 1.3: a full sync records the path it listed, not the cached device path.
    await check(
      'a full sync target records the listed OrgUnit path of a moved device',
      async () => {
        await upsert(
          [device('m1', { orgUnitPath: '/Old' })],
          new Date(Date.now() - 60 * 60 * 1000),
        );
        await resetSync();
        const sync = await requestAs(reader);
        const attempt = randomUUID();
        await claimSync(sync.id, attempt);
        await stage(sync.id, attempt, [device('m1', { orgUnitPath: '/New' })]);
        await finishSync(sync.id, attempt);
        const target = (
          await admin(
            `SELECT t.org_unit_path AS target,d.org_unit_path AS device FROM cc.job_targets t
              JOIN cc.devices d ON d.customer_id=$1 AND d.device_id=t.device_id
              WHERE t.job_id=$2`,
            [customer, sync.id],
          )
        )[0];
        assert.equal(target.target, '/New');
        assert.equal(target.device, '/New');
        assert.deepEqual((await jobRow(sync.id)).target_org_unit_paths, [
          '/New',
        ]);
      },
    );

    // Section 1.3: the header derives its failure from the current batch records.
    await check(
      'a successful replacement of a failed refresh batch clears the failure',
      async () => {
        const refresh = randomUUID();
        await result(
          'SELECT cc.create_entity_sync_job($1,1,$2,$3,$4,$5,$6,$7) AS result',
          [reader, customer, 'device', '["j1","j2"]', 1, refresh, randomUUID()],
        );
        await result(
          'SELECT cc.finish_entity_sync_batch($1,$2,$3,$4) AS result',
          [customer, refresh, 0, 'quota'],
        );
        await result(
          'SELECT cc.finish_entity_sync_batch($1,$2,$3,$4) AS result',
          [customer, refresh, 0, null],
        );
        await result(
          'SELECT cc.finish_entity_sync_batch($1,$2,$3,$4) AS result',
          [customer, refresh, 1, null],
        );
        const header = await jobRow(refresh);
        assert.equal(header.status, 'completed');
        assert.equal(header.failure, null);
        assert.equal(header.failed, 0);
        assert.equal(header.succeeded, 2);
      },
    );

    // The failure requester rules of section 2.1.
    await check(
      'a failure names its requester and the projection hides another principal failure',
      async () => {
        await resetSync();
        const requested = await requestAs(other);
        const attempt = randomUUID();
        await claimSync(requested.id, attempt);
        await finishSync(requested.id, attempt, null, 'quota');
        const stored = await syncState();
        assert.equal(stored.telemetry_failure, 'quota');
        assert.equal(stored.telemetry_failure_requested_by, other);
        assert.equal(stored.failure, null);
        assert.equal(stored.failure_requested_by, null);
        assert.equal((await readAs(reader)).telemetryFailure, null);
        assert.equal((await readAs(auditor)).telemetryFailure, 'quota');
        assert.equal((await readAs(other)).telemetryFailure, 'quota');
        const second = await requestAs(reader);
        assert.equal((await syncState()).telemetry_failure, 'quota');
        const secondAttempt = randomUUID();
        await claimSync(second.id, secondAttempt);
        const readByReader = await finishSync(
          second.id,
          secondAttempt,
          'network-failure',
        );
        assert.equal(readByReader.failure, 'network-failure');
        const after = await syncState();
        assert.equal(after.failure, 'network-failure');
        assert.equal(after.failure_requested_by, reader);
        assert.equal(after.telemetry_failure, 'quota');
        assert.equal(after.telemetry_failure_requested_by, other);
        assert.equal((await readAs(reader)).failure, 'network-failure');
        assert.equal((await readAs(other)).failure, null);
        assert.equal((await readAs(auditor)).failure, 'network-failure');
        assert.equal((await readAs(foreign)).failure, null);
        assert.equal((await readAs(platformReader)).failure, 'network-failure');
      },
    );

    await check(
      'abandon and replacement record the sync actor and a clean finish clears both requesters',
      async () => {
        await resetSync();
        const abandoned = await requestAs(reader);
        await result(
          'SELECT cc.abandon_device_sync($1,$2,$3,$4,$5) AS result',
          [reader, 1, customer, abandoned.id, 'orchestration-unavailable'],
        );
        const stored = await syncState();
        assert.equal(stored.failure, 'orchestration-unavailable');
        assert.equal(stored.failure_requested_by, reader);
        const lapsed = await requestAs(reader);
        await migrator.query(
          "UPDATE cc.device_sync_state SET sync_expires_at=clock_timestamp()-interval '1 second' WHERE customer_id=$1",
          [customer],
        );
        assert.equal((await readAs(reader)).failure, 'interrupted');
        assert.equal((await readAs(other)).failure, null);
        const replacement = await requestAs(other);
        const replaced = await syncState();
        assert.equal(replaced.failure, 'interrupted');
        assert.equal(replaced.failure_requested_by, reader);
        assert.equal(replaced.sync_id, replacement.id);
        await migrator.query(
          "UPDATE cc.jobs SET finished_at=clock_timestamp()-interval '1 day' WHERE job_id=$1",
          [lapsed.id],
        );
        const closed = await jobRow(lapsed.id);
        assert.equal(closed.status, 'failed');
        assert.equal(closed.failure, 'interrupted');
        const attempt = randomUUID();
        await claimSync(replacement.id, attempt);
        await finishSync(replacement.id, attempt);
        const clean = await syncState();
        assert.equal(clean.failure, null);
        assert.equal(clean.failure_requested_by, null);
        assert.equal(clean.telemetry_failure, null);
        assert.equal(clean.telemetry_failure_requested_by, null);
        assert.equal((await jobRow(replacement.id)).status, 'completed');
      },
    );

    // Section 2.1: the expired sync names its actor. The retained failure keeps its own requester.
    await check(
      'an expired sync names its actor, not the retained failure requester',
      async () => {
        await resetSync();
        const failed = await requestAs(other);
        const failedAttempt = randomUUID();
        await claimSync(failed.id, failedAttempt);
        await finishSync(failed.id, failedAttempt, 'quota');
        assert.equal((await syncState()).failure, 'quota');
        assert.equal((await syncState()).failure_requested_by, other);
        const lapsed = await requestAs(reader);
        await migrator.query(
          "UPDATE cc.device_sync_state SET sync_expires_at=clock_timestamp()-interval '1 second' WHERE customer_id=$1",
          [customer],
        );
        assert.equal((await readAs(reader)).failure, 'interrupted');
        assert.equal((await readAs(other)).failure, null);
        assert.equal((await readAs(auditor)).failure, 'interrupted');
        const header = await jobRow(lapsed.id);
        assert.equal(header.requested_by, reader);
        assert.equal(header.status, 'running');
        await resetSync();
      },
    );

    await check(
      'the check constraints reject a failure without its requester',
      async () => {
        await rejects(
          migrator.query(
            "UPDATE cc.device_sync_state SET failure='quota' WHERE customer_id=$1",
            [customer],
          ),
          '23514',
        );
        await rejects(
          migrator.query(
            'UPDATE cc.device_sync_state SET failure_requested_by=$2 WHERE customer_id=$1',
            [customer, reader],
          ),
          '23514',
        );
      },
    );

    await check(
      'cc.job_visible passes the requester and the jobs:read holders and fails the others',
      async () => {
        const visible = (actor, version, requestedBy) =>
          result('SELECT cc.job_visible($1,$2,$3,$4) AS result', [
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
        const requested = await requestAs(reader);
        for (const key of columns) assert.ok(key in requested.state, key);
        const attempt = randomUUID();
        await claimSync(requested.id, attempt);
        await finishSync(requested.id, attempt, 'request-failed');
        for (const [actor, expected] of [
          [reader, 'request-failed'],
          [auditor, 'request-failed'],
          [other, null],
        ]) {
          const state = await readAs(actor);
          for (const key of columns) assert.ok(key in state, key);
          assert.equal(state.failure, expected);
        }
        const clean = await requestAs(other);
        const cleanAttempt = randomUUID();
        await claimSync(clean.id, cleanAttempt);
        await finishSync(clean.id, cleanAttempt, null, 'request-failed');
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
    await check(
      'a renewal with a null attempt changes no lease and no sync',
      async () => {
        await resetSync();
        const sync = await requestAs(reader);
        const before = await adminRow(
          'SELECT sync_id,sync_attempt,sync_expires_at FROM cc.device_sync_state WHERE customer_id=$1',
          [customer],
        );
        // The runtime role holds no execute grant on the lease helper, so the check runs as the
        // migration role that the renewal tests use.
        const renewer = await connect('cc-migrator', 'cc-app');
        try {
          await rejects(
            renewer.query('SELECT cc.device_sync_lease($1,$2,$3)', [
              customer,
              sync.id,
              null,
            ]),
            null,
            'device-sync-changed',
          );
        } finally {
          await renewer.end();
        }
        const after = await adminRow(
          'SELECT sync_id,sync_attempt,sync_expires_at FROM cc.device_sync_state WHERE customer_id=$1',
          [customer],
        );
        assert.equal(after.sync_id, before.sync_id);
        assert.equal(
          after.sync_expires_at.toISOString(),
          before.sync_expires_at.toISOString(),
        );
        await resetSync();
      },
    );

    await check(
      'a staged device page with a null attempt changes no target, device, or header',
      async () => {
        await resetSync();
        const sync = await requestAs(reader);
        const before = await jobRow(sync.id);
        const published = await publications(sync.id);
        await rejects(
          result('SELECT cc.stage_devices($1,$2,$3,$4) AS result', [
            customer,
            sync.id,
            null,
            JSON.stringify([device('null-a')]),
          ]),
          null,
          'device-sync-changed',
        );
        const after = await jobRow(sync.id);
        assert.equal(after.succeeded, before.succeeded);
        assert.equal(after.revision, before.revision);
        assert.equal(await publications(sync.id), published);
        assert.equal(
          await result(
            'SELECT count(*)::int AS result FROM cc.job_targets WHERE job_id=$1',
            [sync.id],
          ),
          0,
        );
        assert.equal(
          await result(
            'SELECT count(*)::int AS result FROM cc.devices WHERE customer_id=$1 AND device_id=$2',
            [customer, 'null-a'],
          ),
          0,
        );
        await resetSync();
      },
    );

    await check(
      'a staged battery page with a null attempt changes no battery row',
      async () => {
        await resetSync();
        await upsert([device('null-b')], new Date(Date.now() - 60 * 60 * 1000));
        const sync = await requestAs(reader);
        await rejects(
          result('SELECT cc.stage_device_batteries($1,$2,$3,$4) AS result', [
            customer,
            sync.id,
            null,
            JSON.stringify([
              {
                deviceId: 'null-b',
                battery: {
                  status: 'reported',
                  health: 'normal',
                  capacityPercent: 90,
                  reportedAt: '2026-10-17T12:00:00.000Z',
                },
                reports: [],
              },
            ]),
          ]),
          null,
          'device-sync-changed',
        );
        const stored = await adminRow(
          'SELECT battery_status FROM cc.devices WHERE customer_id=$1 AND device_id=$2',
          [customer, 'null-b'],
        );
        assert.equal(stored.battery_status, 'no-report');
        await resetSync();
      },
    );

    // S1 and review F17: the finish reads the clock after its header lock and its device locks.
    await check(
      'a finish that waited for the header row revalidates the lease that lapsed in the wait',
      async () => {
        await resetSync();
        await upsert([device('fh-a')], new Date(Date.now() - 60 * 60 * 1000));
        const sync = await requestAs(reader);
        const attempt = randomUUID();
        await claimSync(sync.id, attempt);
        await migrator.query(
          "UPDATE cc.device_sync_state SET sync_expires_at=clock_timestamp()+interval '1200 milliseconds' WHERE customer_id=$1",
          [customer],
        );
        const holder = await connect('cc-migrator', 'cc-app');
        const finisher = await connect('cc-migrator', 'cc-app');
        let finish = null;
        try {
          const holderPid = (
            await holder.query('SELECT pg_backend_pid() AS pid')
          ).rows[0].pid;
          const finisherPid = (
            await finisher.query('SELECT pg_backend_pid() AS pid')
          ).rows[0].pid;
          await holder.query('BEGIN');
          await holder.query(
            'SELECT 1 FROM cc.jobs WHERE job_id=$1 FOR UPDATE',
            [sync.id],
          );
          finish = finisher.query(
            'SELECT cc.finish_device_sync($1,$2,$3,$4,$5) AS result',
            [customer, sync.id, attempt, null, null],
          );
          finish.catch(() => undefined);
          assert.equal(
            await waitsFor(finisherPid, holderPid),
            true,
            'The finish waits for the header row.',
          );
          assert.equal(
            await until(
              'SELECT clock_timestamp()>sync_expires_at AS lapsed FROM cc.device_sync_state WHERE customer_id=$1',
              [customer],
            ),
            true,
            'The lease lapses in the wait.',
          );
          await holder.query('COMMIT');
          await rejects(finish, null, 'device-sync-changed');
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          if (finish) await finish.catch(() => undefined);
          await Promise.allSettled([holder.end(), finisher.end()]);
          await resetSync();
        }
        const header = await jobRow(sync.id);
        assert.equal(header.status, 'running');
        assert.equal(header.finished_at, null);
        assert.equal((await deviceRow('fh-a')).removed_at, null);
      },
    );

    await check(
      'a finish that waited for a device row revalidates the lease that lapsed in the wait',
      async () => {
        await resetSync();
        await upsert([device('fd-a')], new Date(Date.now() - 60 * 60 * 1000));
        const sync = await requestAs(reader);
        const attempt = randomUUID();
        await claimSync(sync.id, attempt);
        await migrator.query(
          "UPDATE cc.device_sync_state SET sync_expires_at=clock_timestamp()+interval '1200 milliseconds' WHERE customer_id=$1",
          [customer],
        );
        const holder = await connect('cc-migrator', 'cc-app');
        const finisher = await connect('cc-migrator', 'cc-app');
        let finish = null;
        try {
          const holderPid = (
            await holder.query('SELECT pg_backend_pid() AS pid')
          ).rows[0].pid;
          const finisherPid = (
            await finisher.query('SELECT pg_backend_pid() AS pid')
          ).rows[0].pid;
          await holder.query('BEGIN');
          await holder.query(
            'SELECT 1 FROM cc.devices WHERE customer_id=$1 AND device_id=$2 FOR UPDATE',
            [customer, 'fd-a'],
          );
          finish = finisher.query(
            'SELECT cc.finish_device_sync($1,$2,$3,$4,$5) AS result',
            [customer, sync.id, attempt, null, null],
          );
          finish.catch(() => undefined);
          assert.equal(
            await waitsFor(finisherPid, holderPid),
            true,
            'The finish waits for the device row.',
          );
          assert.equal(
            await until(
              'SELECT clock_timestamp()>sync_expires_at AS lapsed FROM cc.device_sync_state WHERE customer_id=$1',
              [customer],
            ),
            true,
            'The lease lapses in the wait.',
          );
          await holder.query('COMMIT');
          await rejects(finish, null, 'device-sync-changed');
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          if (finish) await finish.catch(() => undefined);
          await Promise.allSettled([holder.end(), finisher.end()]);
          await resetSync();
        }
        const header = await jobRow(sync.id);
        assert.equal(header.status, 'running');
        assert.equal((await deviceRow('fd-a')).removed_at, null);
      },
    );

    // S3 and review F18: a batch that loses the race to the purge records nothing.
    await check(
      'the purge keeps its interrupted refresh header against a late batch finisher',
      async () => {
        const refresh = randomUUID();
        await result(
          'SELECT cc.create_entity_sync_job($1,1,$2,$3,$4,$5,$6,$7) AS result',
          [
            reader,
            customer,
            'device',
            '["pl-a","pl-b"]',
            1,
            refresh,
            randomUUID(),
          ],
        );
        await migrator.query(
          "UPDATE cc.jobs SET created_at=created_at-interval '3 hours' WHERE job_id=$1",
          [refresh],
        );
        const before = await publications(refresh);
        const purge = await connect('cc-migrator', 'cc-app');
        const finisher = await connect('cc-migrator', 'cc-app');
        let finishRun = null;
        try {
          const purgePid = (await purge.query('SELECT pg_backend_pid() AS pid'))
            .rows[0].pid;
          const finisherPid = (
            await finisher.query('SELECT pg_backend_pid() AS pid')
          ).rows[0].pid;
          await purge.query('BEGIN');
          await purge.query('SELECT cc.purge_jobs($1,$2) AS result', [
            customer,
            100,
          ]);
          finishRun = finisher.query(
            'SELECT cc.finish_entity_sync_batch($1,$2,$3,$4) AS result',
            [customer, refresh, 0, null],
          );
          finishRun.catch(() => undefined);
          assert.equal(
            await waitsFor(finisherPid, purgePid),
            true,
            'The late batch waits for the purged detail row.',
          );
          await purge.query('COMMIT');
          await finishRun;
        } finally {
          await purge.query('ROLLBACK').catch(() => undefined);
          if (finishRun) await finishRun.catch(() => undefined);
          await Promise.allSettled([purge.end(), finisher.end()]);
        }
        const header = await jobRow(refresh);
        assert.equal(header.status, 'failed');
        assert.equal(header.failure, 'interrupted');
        assert.ok(header.finished_at, 'The purge records the finish time.');
        assert.equal(await publications(refresh), before + 1);
        assert.equal(
          (
            await admin(
              'SELECT count(*)::int AS result FROM cc.entity_sync_batches WHERE job_id=$1',
              [refresh],
            )
          )[0].result,
          0,
        );
      },
    );

    // S3 and review F19: an interrupted full-sync closure keeps its observed target metadata.
    await check(
      'an interrupted full sync records its observed target count and paths',
      async () => {
        await resetSync();
        const replaced = await requestAs(reader);
        const replacedAttempt = randomUUID();
        await claimSync(replaced.id, replacedAttempt);
        await stage(replaced.id, replacedAttempt, [
          device('im-a', { orgUnitPath: '/Audit' }),
        ]);
        await migrator.query(
          "UPDATE cc.device_sync_state SET sync_expires_at=clock_timestamp()-interval '1 second' WHERE customer_id=$1",
          [customer],
        );
        await requestAs(reader);
        const replacedHeader = await jobRow(replaced.id);
        assert.equal(replacedHeader.status, 'failed');
        assert.equal(replacedHeader.failure, 'interrupted');
        assert.equal(replacedHeader.target_count, 1);
        assert.equal(replacedHeader.succeeded, 1);
        assert.deepEqual(replacedHeader.target_org_unit_paths, ['/Audit']);
        // The purge closes a full sync without a live lease.
        const replacement = await adminRow(
          'SELECT sync_id FROM cc.device_sync_state WHERE customer_id=$1',
          [customer],
        );
        const purgeAttempt = randomUUID();
        await claimSync(replacement.sync_id, purgeAttempt);
        await stage(replacement.sync_id, purgeAttempt, [
          device('im-b', { orgUnitPath: '/School B' }),
          device('im-c', { orgUnitPath: '/Audit' }),
        ]);
        await migrator.query(
          "UPDATE cc.device_sync_state SET sync_expires_at=clock_timestamp()-interval '1 second' WHERE customer_id=$1",
          [customer],
        );
        await result('SELECT cc.purge_jobs($1,$2) AS result', [customer, 100]);
        const purgedHeader = await jobRow(replacement.sync_id);
        assert.equal(purgedHeader.status, 'failed');
        assert.equal(purgedHeader.failure, 'interrupted');
        assert.equal(purgedHeader.target_count, 2);
        assert.equal(purgedHeader.succeeded, 2);
        assert.deepEqual(purgedHeader.target_org_unit_paths, [
          '/Audit',
          '/School B',
        ]);
        // A closure without staged devices records an empty observation.
        const empty = await requestAs(reader);
        const emptyAttempt = randomUUID();
        await claimSync(empty.id, emptyAttempt);
        await migrator.query(
          "UPDATE cc.device_sync_state SET sync_expires_at=clock_timestamp()-interval '1 second' WHERE customer_id=$1",
          [customer],
        );
        await result('SELECT cc.purge_jobs($1,$2) AS result', [customer, 100]);
        const emptyHeader = await jobRow(empty.id);
        assert.equal(emptyHeader.status, 'failed');
        assert.equal(emptyHeader.target_count, 0);
        assert.equal(emptyHeader.succeeded, 0);
        assert.deepEqual(emptyHeader.target_org_unit_paths, []);
        await resetSync();
      },
    );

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

    await migrator
      .query(
        "DELETE FROM cc.devices WHERE customer_id=$1 AND device_id LIKE 'cn%'",
        [customer],
      )
      .catch(() => undefined);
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
        // The preview names the job, and the detail row names the preview. Clear both links first.
        await migrator.query(
          'UPDATE cc.device_update_previews SET job_id=NULL WHERE created_by=$1',
          [id],
        );
        await migrator.query('DELETE FROM cc.jobs WHERE requested_by=$1', [id]);
        await migrator.query(
          'DELETE FROM cc.device_update_previews WHERE created_by=$1',
          [id],
        );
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
    await migrator
      .query(
        'DELETE FROM cc.device_write_overlays WHERE customer_id=$1 AND device_id IN (SELECT device_id FROM cc.devices WHERE customer_id=$1)',
        [customer],
      )
      .catch(() => undefined);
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
