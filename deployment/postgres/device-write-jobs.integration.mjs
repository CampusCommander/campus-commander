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
  // An earlier module can leave the shared credential with a null envelope (the key-unavailable
  // state). The batch verification read needs a usable envelope, so the suite lends one and the
  // final block restores the null.
  const credential = (
    await migrator.query(
      'SELECT id,envelope FROM cc.google_credentials WHERE id=$1',
      [connection.credential_id],
    )
  ).rows[0];
  const lentEnvelope = {
    format: 1,
    keyId: 'fixture-key',
    iv: '0123456789abcdef',
    tag: '0123456789012345678901',
    ciphertext: 'Zml4dHVyZQ',
  };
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
    const planJob = async ({
      devices,
      action = 'annotated-location',
      batchSize = 250,
    }) => {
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
      const plan = [];
      for (
        let first = 1, batch = 0;
        first <= devices.length;
        first += batchSize, batch += 1
      )
        plan.push({
          batch,
          firstItem: first,
          itemCount: Math.min(batchSize, devices.length - first + 1),
          inputArtifactId: await makeArtifact(true),
        });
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
          batchSize,
          JSON.stringify(plan),
        ],
      );
      return { jobId, previewId, batchCount: plan.length };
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
        assert.equal(await countJobs('cc.job_targets', refresh), 2);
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
        assert.equal(await countJobs('cc.jobs', write.jobId), 1);
        assert.equal(await countJobs('cc.jobs', refresh), 0);
        assert.equal(await countJobs('cc.job_targets', refresh), 0);
        assert.equal(await countJobs('cc.entity_sync_jobs', refresh), 0);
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
        const write = await planJob({ devices: [id] });
        await publishFinal(write.jobId, [
          entity(1, id, new Date(), { annotatedLocation: 'Room 12' }),
        ]);
        const row = await adminRow(
          "SELECT annotated_location,to_char(auto_update_through,'YYYY-MM-DD') AS day FROM cc.devices WHERE customer_id=$1 AND device_id=$2",
          [customer, id],
        );
        assert.equal(row.annotated_location, 'Room 12');
        assert.equal(row.day, '2030-06-30');
        await admin(
          'DELETE FROM cc.device_write_overlays WHERE customer_id=$1 AND device_id=$2',
          [customer, id],
        );
        await admin(
          'DELETE FROM cc.devices WHERE customer_id=$1 AND device_id=$2',
          [customer, id],
        );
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

    // Restored round-6 and B2b checks of retained sync, refresh, retention, lock-order, upsert,
    // and helper-grant rules. Their old write-job fixture cleanup is replaced by releaseLeftovers.

    const headerWait = async (client, jobId) => {
      const locked = await client.query(
        'SELECT 1 FROM cc.jobs WHERE job_id=$1 FOR UPDATE',
        [jobId],
      );
      return locked;
    };

    const pidOf = async (client) =>
      (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;

    const makeRefresh = async (ids = ['s1-a', 's1-b'], batchSize = 1) => {
      const refresh = randomUUID();
      await result(
        'SELECT cc.create_entity_sync_job($1,1,$2,$3,$4,$5,$6,$7) AS result',
        [
          reader,
          customer,
          'device',
          JSON.stringify(ids),
          batchSize,
          refresh,
          randomUUID(),
        ],
      );
      return refresh;
    };

    const makeSync = async () => {
      await resetSync();
      const sync = await requestAs(reader);
      const attempt = randomUUID();
      await claimSync(sync.id, attempt);
      return { id: sync.id, attempt };
    };

    const headerBlocks = async ({ name, role, prepare, run }) => {
      const sync = await makeSync();
      if (prepare) await prepare(sync);
      const holder = await connect('cc-migrator', 'cc-app');
      const caller = await connect(role, 'cc-app');
      try {
        await holder.query('BEGIN');
        await headerWait(holder, sync.id);
        await caller.query("SET lock_timeout='300ms'");
        const code = await run(caller, sync).then(
          () => null,
          (error) => error.code,
        );
        assert.equal(
          code,
          '55P03',
          `${name} must wait for the full-sync header.`,
        );
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined);
        await Promise.allSettled([holder.end(), caller.end()]);
      }
      await resetSync();
    };

    const waitsOnHeaderWithoutDetail = async (name, run) => {
      const refresh = await makeRefresh();
      const holder = await connect('cc-migrator', 'cc-app');
      const caller = await connect('cc-app', 'cc-app');
      const observer = await connect('cc-migrator', 'cc-app');
      let pending = null;
      try {
        await holder.query('BEGIN');
        await headerWait(holder, refresh);
        const holderPid = await pidOf(holder);
        const callerPid = await pidOf(caller);
        pending = run(caller, refresh);
        pending.catch(() => undefined);
        assert.equal(
          await waitsFor(callerPid, holderPid),
          true,
          `${name} waits for the header row.`,
        );
        await observer.query('BEGIN');
        const detailFree = await observer
          .query(
            'SELECT 1 FROM cc.entity_sync_jobs WHERE job_id=$1 FOR UPDATE NOWAIT',
            [refresh],
          )
          .then(
            () => true,
            (error) => error.code,
          );
        await observer.query('ROLLBACK');
        assert.equal(
          detailFree,
          true,
          `${name} holds no detail lock while it waits for the header.`,
        );
        await holder.query('COMMIT');
        await pending;
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined);
        await observer.query('ROLLBACK').catch(() => undefined);
        if (pending) await pending.catch(() => undefined);
        await Promise.allSettled([holder.end(), caller.end(), observer.end()]);
      }
    };

    await ruleCheck(
      'S1 a sync claim takes the full-sync header before it mutates',
      async () => {
        await headerBlocks({
          name: 'The sync claim',
          role: 'cc-app',
          run: (client, sync) =>
            client.query('SELECT cc.claim_device_sync($1,$2,$3)', [
              customer,
              sync.id,
              sync.attempt,
            ]),
        });
      },
    );

    await ruleCheck(
      'S1 a sync lease takes the full-sync header before it mutates',
      async () => {
        await headerBlocks({
          name: 'The sync lease',
          role: 'cc-migrator',
          run: (client, sync) =>
            client.query('SELECT cc.device_sync_lease($1,$2,$3)', [
              customer,
              sync.id,
              sync.attempt,
            ]),
        });
      },
    );

    await ruleCheck(
      'S1 a staged battery page takes the full-sync header before it mutates',
      async () => {
        await headerBlocks({
          name: 'The staged battery page',
          role: 'cc-app',
          prepare: (sync) =>
            upsert(
              [device(`bt-${sync.id}`)],
              new Date(Date.now() - 60 * 60 * 1000),
            ),
          run: (client, sync) =>
            client.query('SELECT cc.stage_device_batteries($1,$2,$3,$4)', [
              customer,
              sync.id,
              sync.attempt,
              JSON.stringify([
                {
                  deviceId: `bt-${sync.id}`,
                  battery: {
                    status: 'reported',
                    health: 'normal',
                    capacityPercent: 90,
                    reportedAt: '2026-10-05T12:00:00.000Z',
                  },
                  reports: [],
                },
              ]),
            ]),
        });
      },
    );

    await ruleCheck(
      'S1 a refresh batch waits for the header without holding the detail row',
      async () => {
        await waitsOnHeaderWithoutDetail(
          'The refresh batch',
          (client, refresh) =>
            client.query('SELECT cc.finish_entity_sync_batch($1,$2,$3,$4)', [
              customer,
              refresh,
              0,
              null,
            ]),
        );
      },
    );

    await ruleCheck(
      'S1 an abandoned refresh waits for the header without holding the detail row',
      async () => {
        await waitsOnHeaderWithoutDetail(
          'The abandoned refresh',
          (client, refresh) =>
            client.query('SELECT cc.abandon_entity_sync_job($1,$2,$3,$4)', [
              reader,
              1,
              customer,
              refresh,
            ]),
        );
      },
    );

    await ruleCheck(
      'S3 a completed refresh keeps its outcome against a late batch',
      async () => {
        const refresh = await makeRefresh(['lb-a'], 1);
        await result(
          'SELECT cc.finish_entity_sync_batch($1,$2,$3,$4) AS result',
          [customer, refresh, 0, null],
        );
        const before = await jobRow(refresh);
        assert.equal(before.status, 'completed');
        await result(
          'SELECT cc.finish_entity_sync_batch($1,$2,$3,$4) AS result',
          [customer, refresh, 0, 'quota'],
        );
        assert.deepEqual(await jobRow(refresh), before);
        assert.equal(
          (
            await admin(
              'SELECT count(*)::int AS result FROM cc.entity_sync_batches WHERE job_id=$1',
              [refresh],
            )
          )[0].result,
          1,
        );
      },
    );

    await ruleCheck(
      'S1 a completed refresh repeat does not wait on its detail row',
      async () => {
        const refresh = await makeRefresh(['r6h-a'], 1);
        await result(
          'SELECT cc.finish_entity_sync_batch($1,$2,$3,$4) AS result',
          [customer, refresh, 0, null],
        );
        const before = await jobRow(refresh);
        assert.equal(before.status, 'completed');
        const holder = await connect('cc-migrator', 'cc-app');
        const caller = await connect('cc-app', 'cc-app');
        try {
          await holder.query('BEGIN');
          await holder.query(
            'SELECT 1 FROM cc.entity_sync_jobs WHERE job_id=$1 FOR UPDATE',
            [refresh],
          );
          await caller.query("SET lock_timeout='300ms'");
          const answer = await caller
            .query(
              'SELECT cc.finish_entity_sync_batch($1,$2,$3,$4) AS result',
              [customer, refresh, 0, 'quota'],
            )
            .then(
              (rows) => ({ result: rows.rows[0].result }),
              (error) => ({ code: error.code, message: error.message }),
            );
          assert.equal(
            answer.code,
            undefined,
            `A completed refresh must check its header before its detail lock: ${answer.message ?? ''}`,
          );
          assert.ok(answer.result, 'The repeat returns the job projection.');
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          await Promise.allSettled([holder.end(), caller.end()]);
        }
        assert.deepEqual(await jobRow(refresh), before);
        assert.equal(
          (
            await admin(
              'SELECT count(*)::int AS result FROM cc.entity_sync_batches WHERE job_id=$1',
              [refresh],
            )
          )[0].result,
          1,
          'A completed refresh keeps its one batch record.',
        );
      },
    );

    await ruleCheck(
      'S1 an abandoned completed refresh rejects before its detail lock',
      async () => {
        const refresh = await makeRefresh(['r6i-a'], 1);
        await result(
          'SELECT cc.finish_entity_sync_batch($1,$2,$3,$4) AS result',
          [customer, refresh, 0, null],
        );
        const before = await jobRow(refresh);
        const published = await publications(refresh);
        const holder = await connect('cc-migrator', 'cc-app');
        const caller = await connect('cc-app', 'cc-app');
        try {
          await holder.query('BEGIN');
          await holder.query(
            'SELECT 1 FROM cc.entity_sync_jobs WHERE job_id=$1 FOR UPDATE',
            [refresh],
          );
          await caller.query("SET lock_timeout='300ms'");
          const answer = await caller
            .query('SELECT cc.abandon_entity_sync_job($1,$2,$3,$4) AS result', [
              reader,
              1,
              customer,
              refresh,
            ])
            .then(
              () => ({ accepted: true }),
              (error) => ({ code: error.code, detail: error.detail }),
            );
          assert.notEqual(
            answer.code,
            '55P03',
            'An abandoned completed refresh must not wait on its detail row.',
          );
          assert.equal(answer.detail, 'entity-sync-changed');
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          await Promise.allSettled([holder.end(), caller.end()]);
        }
        assert.deepEqual(await jobRow(refresh), before);
        assert.equal(await publications(refresh), published);
      },
    );

    const syncStateRow = () =>
      adminRow(
        `SELECT sync_id,sync_attempt,sync_expires_at FROM cc.device_sync_state
          WHERE customer_id=$1`,
        [customer],
      );

    await ruleCheck(
      'S1 a sync claim validates the full-sync header before it mutates',
      async () => {
        await resetSync();
        const sync = await requestAs(reader);
        const attempt = randomUUID();
        await claimSync(sync.id, attempt);
        await migrator.query(
          "UPDATE cc.jobs SET status='failed',finished_at=clock_timestamp() WHERE job_id=$1",
          [sync.id],
        );
        // The state tuple keeps a live lease while its header is terminal.
        await migrator.query(
          `UPDATE cc.device_sync_state SET sync_attempt=NULL,
            sync_expires_at=clock_timestamp()+interval '5 minutes' WHERE customer_id=$1`,
          [customer],
        );
        const before = await syncStateRow();
        await rejects(
          claimSync(sync.id, randomUUID()),
          null,
          'device-sync-changed',
        );
        assert.equal(
          (
            await adminRow(
              'SELECT sync_attempt FROM cc.device_sync_state WHERE customer_id=$1',
              [customer],
            )
          ).sync_attempt,
          null,
          'A rejected claim writes no attempt.',
        );
        assert.deepEqual(await syncStateRow(), before);
        // A state tuple whose header is missing rejects too.
        await migrator.query('DELETE FROM cc.jobs WHERE job_id=$1', [sync.id]);
        await rejects(
          claimSync(sync.id, randomUUID()),
          null,
          'device-sync-changed',
        );
        assert.deepEqual(await syncStateRow(), before);
        await resetSync();
      },
    );

    await ruleCheck(
      'S1 a sync lease validates the full-sync header before it renews',
      async () => {
        await resetSync();
        const sync = await requestAs(reader);
        const attempt = randomUUID();
        await claimSync(sync.id, attempt);
        await migrator.query(
          "UPDATE cc.jobs SET status='failed',finished_at=clock_timestamp() WHERE job_id=$1",
          [sync.id],
        );
        const before = await syncStateRow();
        // The lease helper carries no execute grant for the runtime role.
        const renewer = await connect('cc-migrator', 'cc-app');
        try {
          await rejects(
            renewer.query('SELECT cc.device_sync_lease($1,$2,$3)', [
              customer,
              sync.id,
              attempt,
            ]),
            null,
            'device-sync-changed',
          );
        } finally {
          await renewer.end();
        }
        assert.deepEqual(await syncStateRow(), before);
        // The staging entry point shares the helper's fence, so it writes no page either.
        await rejects(
          stage(sync.id, attempt, [device('r6k-a')]),
          null,
          'device-sync-changed',
        );
        assert.deepEqual(await syncStateRow(), before);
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
            [customer, 'r6k-a'],
          ),
          0,
        );
        // A state tuple whose header is missing rejects and renews nothing.
        await migrator.query('DELETE FROM cc.jobs WHERE job_id=$1', [sync.id]);
        const gone = await connect('cc-migrator', 'cc-app');
        try {
          await rejects(
            gone.query('SELECT cc.device_sync_lease($1,$2,$3)', [
              customer,
              sync.id,
              attempt,
            ]),
            null,
            'device-sync-changed',
          );
        } finally {
          await gone.end();
        }
        assert.deepEqual(await syncStateRow(), before);
        await resetSync();
      },
    );

    const makeRetentionSync = async () => {
      await migrator.query(
        `UPDATE cc.jobs SET status='failed',finished_at=COALESCE(finished_at,clock_timestamp())
          WHERE customer_id=$1 AND kind='inventory-refresh' AND scope_kind='all-devices'
            AND status='running'`,
        [customer],
      );
      await resetSync();
      const sync = await requestAs(reader);
      const attempt = randomUUID();
      await claimSync(sync.id, attempt);
      await finishSync(sync.id, attempt);
      await migrator.query(
        "UPDATE cc.jobs SET finished_at=clock_timestamp()-interval '8 days' WHERE job_id=$1",
        [sync.id],
      );
      await resetSync();
      return sync.id;
    };

    await ruleCheck(
      'S1 full-sync retention takes the sync state before it deletes the header',
      async () => {
        const candidate = await makeRetentionSync();
        const before = await jobRow(candidate);
        const holder = await connect('cc-migrator', 'cc-app');
        const purge = await connect('cc-migrator', 'cc-app');
        try {
          await holder.query('BEGIN');
          await holder.query(
            'SELECT 1 FROM cc.device_sync_state WHERE customer_id=$1 FOR UPDATE',
            [customer],
          );
          await purge.query("SET lock_timeout='300ms'");
          const answer = await purge
            .query('SELECT cc.purge_jobs($1,$2) AS result', [customer, 100])
            .then(
              () => ({ accepted: true }),
              (error) => ({ code: error.code }),
            );
          assert.equal(
            answer.code,
            '55P03',
            'A full-sync retention writer must take the sync state before the header.',
          );
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          await Promise.allSettled([holder.end(), purge.end()]);
        }
        assert.deepEqual(await jobRow(candidate), before);
        // The control: with the state row free, retention still deletes the completed sync.
        await result('SELECT cc.purge_jobs($1,$2) AS result', [customer, 100]);
        assert.equal(
          await result(
            'SELECT count(*)::int AS result FROM cc.jobs WHERE job_id=$1',
            [candidate],
          ),
          0,
          'Retention still deletes a completed full sync after seven days.',
        );
      },
    );

    await ruleCheck(
      'S1 full-sync retention rechecks its candidate after the state wait',
      async () => {
        const candidate = await makeRetentionSync();
        const holder = await connect('cc-migrator', 'cc-app');
        const purge = await connect('cc-migrator', 'cc-app');
        let run = null;
        let removed = null;
        try {
          const holderPid = await pidOf(holder);
          const purgePid = await pidOf(purge);
          await holder.query('BEGIN');
          await holder.query(
            'SELECT 1 FROM cc.device_sync_state WHERE customer_id=$1 FOR UPDATE',
            [customer],
          );
          run = purge.query('SELECT cc.purge_jobs($1,$2) AS result', [
            customer,
            100,
          ]);
          run.catch(() => undefined);
          assert.equal(
            await waitsFor(purgePid, holderPid),
            true,
            'The purge waits for the sync state row.',
          );
          // A concurrent retention session removes the candidate during the wait.
          await holder.query('DELETE FROM cc.jobs WHERE job_id=$1', [
            candidate,
          ]);
          await holder.query('COMMIT');
          removed = (await run).rows[0].result;
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          if (run) await run.catch(() => undefined);
          await Promise.allSettled([holder.end(), purge.end()]);
        }
        assert.equal(
          removed,
          0,
          'A candidate removed in the wait is not deleted or counted again.',
        );
        assert.equal(
          await result(
            'SELECT count(*)::int AS result FROM cc.jobs WHERE job_id=$1',
            [candidate],
          ),
          0,
        );
      },
    );

    const syncWait = async ({
      rows,
      sql,
      values,
      prepare = null,
      during = null,
      commit = false,
    }) => {
      const holder = await connect('cc-migrator', 'cc-app');
      const caller = await connect('cc-app', 'cc-app');
      let pending = null;
      try {
        if (prepare) await prepare(caller);
        await holder.query('BEGIN');
        for (const [text, args] of rows) await holder.query(text, args);
        const holderPid = await pidOf(holder);
        const callerPid = await pidOf(caller);
        pending = caller.query(sql, values).then(
          (queried) => ({ rows: queried.rows }),
          (error) => ({
            code: error.code,
            detail: error.detail,
            message: error.message,
          }),
        );
        assert.equal(
          await waitsFor(callerPid, holderPid),
          true,
          'The call waits on the held row.',
        );
        if (during) await during(holder);
        const releasedAt = (
          await holder.query('SELECT clock_timestamp() AS at')
        ).rows[0].at;
        await holder.query(commit ? 'COMMIT' : 'ROLLBACK');
        return { answer: await pending, releasedAt };
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined);
        if (pending) await pending;
        await Promise.allSettled([holder.end(), caller.end()]);
      }
    };

    const stateSnapshot = () =>
      adminRow('SELECT * FROM cc.device_sync_state WHERE customer_id=$1', [
        customer,
      ]);

    const heldSyncState = () => [
      'SELECT 1 FROM cc.device_sync_state WHERE customer_id=$1 FOR UPDATE',
      [customer],
    ];

    const heldConnection = () => [
      'SELECT 1 FROM cc.google_connection WHERE customer_id=$1 FOR UPDATE',
      [customer],
    ];

    const heldDevice = (deviceId) => [
      'SELECT 1 FROM cc.devices WHERE customer_id=$1 AND device_id=$2 FOR UPDATE',
      [customer, deviceId],
    ];

    const disableConnection = (holder) =>
      holder.query(
        'UPDATE cc.google_connection SET active=false WHERE customer_id=$1',
        [customer],
      );

    const restoreConnection = () =>
      migrator.query('UPDATE cc.google_connection SET active=true');

    const shortSyncLease = () =>
      migrator.query(
        "UPDATE cc.device_sync_state SET sync_expires_at=clock_timestamp()+interval '1200 milliseconds' WHERE customer_id=$1",
        [customer],
      );

    const syncLeaseLapses = async () =>
      assert.equal(
        await until(
          'SELECT clock_timestamp()>sync_expires_at AS lapsed FROM cc.device_sync_state WHERE customer_id=$1',
          [customer],
        ),
        true,
        'The sync lease lapses in the wait.',
      );

    const requestSql =
      'SELECT cc.request_device_sync($1,$2,$3,$4,$5,$6) AS result';

    const createSql =
      'SELECT cc.create_entity_sync_job($1,1,$2,$3,$4,$5,$6,$7) AS result';

    const purgeSql = 'SELECT cc.purge_jobs($1,$2) AS result';

    const closeRunningSyncs = async () => {
      await migrator.query(
        `UPDATE cc.jobs SET status='failed',finished_at=COALESCE(finished_at,clock_timestamp())
          WHERE customer_id=$1 AND kind='inventory-refresh' AND scope_kind='all-devices'
            AND status='running'`,
        [customer],
      );
      await resetSync();
    };

    const purgeAgainstClaim = async (prepare) => {
      await closeRunningSyncs();
      const interrupted = await makeRefresh(['r1f1-closed'], 1);
      await migrator.query(
        "UPDATE cc.jobs SET created_at=clock_timestamp()-interval '3 hours' WHERE job_id=$1",
        [interrupted],
      );
      const prepared = await prepare();
      const sync = await requestAs(reader);
      const holder = await connect('cc-migrator', 'cc-app');
      const claimant = await connect('cc-app', 'cc-app');
      const purger = await connect('cc-app', 'cc-app');
      // The claim answer carries a credential envelope. Only its outcome enters the result.
      const outcomeOf = (promise) =>
        promise.then(
          () => ({ accepted: true }),
          (error) => ({
            accepted: false,
            code: error.code,
            message: error.message,
          }),
        );
      let claimRun = null;
      let purgeRun = null;
      try {
        const holderPid = await pidOf(holder);
        const claimPid = await pidOf(claimant);
        const purgePid = await pidOf(purger);
        await holder.query('BEGIN');
        await holder.query('SELECT 1 FROM cc.jobs WHERE job_id=$1 FOR UPDATE', [
          sync.id,
        ]);
        claimRun = outcomeOf(
          claimant.query('SELECT cc.claim_device_sync($1,$2,$3) AS result', [
            customer,
            sync.id,
            randomUUID(),
          ]),
        );
        assert.equal(
          await waitsFor(claimPid, holderPid),
          true,
          'The claim holds the sync state and waits for its header.',
        );
        purgeRun = outcomeOf(purger.query(purgeSql, [customer, 100]));
        assert.equal(
          await waitsFor(purgePid, claimPid),
          true,
          'The purge waits for the sync state that the claim holds.',
        );
        await holder.query('COMMIT');
        const [claimed, purged] = await Promise.all([claimRun, purgeRun]);
        assert.notEqual(
          claimed.code,
          '40P01',
          'The claim must not deadlock against the purge.',
        );
        assert.notEqual(
          purged.code,
          '40P01',
          'The purge must not deadlock against the claim.',
        );
        assert.equal(claimed.accepted, true, claimed.message);
        assert.equal(purged.accepted, true, purged.message);
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined);
        if (claimRun) await claimRun;
        if (purgeRun) await purgeRun;
        await Promise.allSettled([holder.end(), claimant.end(), purger.end()]);
      }
      const closed = await jobRow(interrupted);
      assert.equal(closed.status, 'failed');
      assert.equal(closed.failure, 'interrupted');
      await resetSync();
      return prepared;
    };

    await ruleCheck(
      'R1-F1 a purge that closes and deletes refresh jobs does not deadlock a full-sync claim',
      async () => {
        const retained = await purgeAgainstClaim(async () => {
          const old = await makeRefresh(['r1f1-old'], 1);
          await result(
            'SELECT cc.finish_entity_sync_batch($1,$2,$3,$4) AS result',
            [customer, old, 0, null],
          );
          await migrator.query(
            "UPDATE cc.jobs SET finished_at=clock_timestamp()-interval '8 days' WHERE job_id=$1",
            [old],
          );
          return old;
        });
        assert.equal(
          await jobRow(retained),
          undefined,
          'Retention still deletes the old refresh job.',
        );
      },
    );

    await ruleCheck(
      'R1-F1 a purge that closes a refresh job and an unnamed full sync does not deadlock a full-sync claim',
      async () => {
        const orphan = await purgeAgainstClaim(async () => {
          // A running full-sync header that the sync state no longer names.
          const unnamed = await requestAs(reader);
          await resetSync();
          return unnamed.id;
        });
        const closed = await jobRow(orphan);
        assert.equal(closed.status, 'failed');
        assert.equal(closed.failure, 'interrupted');
      },
    );

    await ruleCheck(
      'R1-F2 a replacement request rejects a sync pointer whose scoped header is missing',
      async () => {
        await closeRunningSyncs();
        const sync = await requestAs(reader);
        await migrator.query(
          "UPDATE cc.device_sync_state SET sync_expires_at=clock_timestamp()-interval '1 second' WHERE customer_id=$1",
          [customer],
        );
        await migrator.query('DELETE FROM cc.jobs WHERE job_id=$1', [sync.id]);
        const before = await stateSnapshot();
        const replacement = randomUUID();
        await rejects(
          result(requestSql, [
            reader,
            1,
            customer,
            generation,
            replacement,
            randomUUID(),
          ]),
          null,
          'device-sync-changed',
        );
        assert.deepEqual(await stateSnapshot(), before);
        assert.equal(await jobRow(replacement), undefined);
        await resetSync();
      },
    );

    await ruleCheck(
      'R1-F2 retention keeps the full-sync header that the sync state names, and a replacement request succeeds',
      async () => {
        await closeRunningSyncs();
        const sync = await requestAs(reader);
        await migrator.query(
          "UPDATE cc.device_sync_state SET sync_expires_at=clock_timestamp()-interval '1 second' WHERE customer_id=$1",
          [customer],
        );
        await result(purgeSql, [customer, 100]);
        const closed = await jobRow(sync.id);
        assert.equal(closed.status, 'failed');
        assert.equal(closed.failure, 'interrupted');
        assert.equal(
          (await syncStateRow()).sync_id,
          sync.id,
          'The closure keeps the expired state pointer.',
        );
        await migrator.query(
          "UPDATE cc.jobs SET finished_at=clock_timestamp()-interval '8 days' WHERE job_id=$1",
          [sync.id],
        );
        await result(purgeSql, [customer, 100]);
        assert.ok(
          await jobRow(sync.id),
          'Retention keeps the header that the sync state still names.',
        );
        const replacement = await requestAs(reader);
        assert.equal(replacement.state.status, 'running');
        assert.equal((await syncStateRow()).sync_id, replacement.id);
        await result(purgeSql, [customer, 100]);
        assert.equal(
          await jobRow(sync.id),
          undefined,
          'Retention deletes the old header once the state names its replacement.',
        );
        await closeRunningSyncs();
      },
    );

    for (const [label, held] of [
      ['sync-state', heldSyncState],
      ['connection', heldConnection],
    ])
      await ruleCheck(
        `R1-F2 a request revalidates a connection disabled in its ${label} wait`,
        async () => {
          await closeRunningSyncs();
          const id = randomUUID();
          let observed;
          try {
            observed = await syncWait({
              rows: [held()],
              sql: requestSql,
              values: [reader, 1, customer, generation, id, randomUUID()],
              during: disableConnection,
              commit: true,
            });
          } finally {
            await restoreConnection();
          }
          assert.equal(
            observed.answer.detail,
            'connection-changed',
            `A request must revalidate the connection after its ${label} wait: ${observed.answer.message ?? 'accepted'}`,
          );
          assert.equal(await jobRow(id), undefined);
          assert.equal((await syncStateRow()).sync_id, null);
        },
      );

    await ruleCheck(
      'S1 a request that waits on the connection row stamps its sync after the wait',
      async () => {
        await closeRunningSyncs();
        const id = randomUUID();
        const { answer, releasedAt } = await syncWait({
          rows: [heldConnection()],
          sql: requestSql,
          values: [reader, 1, customer, generation, id, randomUUID()],
          during: () => sleep(200),
        });
        assert.equal(answer.code, undefined, answer.message);
        const header = await jobRow(id);
        assert.ok(
          header.started_at >= releasedAt,
          'The request stamps started_at after the wait.',
        );
        assert.ok(
          (await stateSnapshot()).sync_started_at >= releasedAt,
          'The request stamps the sync state after the wait.',
        );
        await closeRunningSyncs();
      },
    );

    const againstCredentialAction = async ({ actor, sql, values }) => {
      const action = await connect('cc-migrator', 'cc-app');
      const caller = await connect('cc-app', 'cc-app');
      let pending = null;
      try {
        await action.query('BEGIN');
        await action.query('SELECT pg_advisory_xact_lock(7240173008)');
        await action.query(
          'SELECT 1 FROM cc.application_principals WHERE id=$1 FOR UPDATE',
          [actor],
        );
        const actionPid = await pidOf(action);
        const callerPid = await pidOf(caller);
        pending = caller.query(sql, values).then(
          () => ({ accepted: true }),
          (error) => ({
            accepted: false,
            code: error.code,
            message: error.message,
          }),
        );
        assert.equal(
          await waitsFor(callerPid, actionPid),
          true,
          'The call waits for the principal row of its actor.',
        );
        const locked = await action
          .query(
            'SELECT 1 FROM cc.google_connection WHERE customer_id=$1 FOR UPDATE',
            [customer],
          )
          .then(
            () => ({ accepted: true }),
            (error) => ({
              accepted: false,
              code: error.code,
              message: error.message,
            }),
          );
        await action.query(locked.accepted ? 'COMMIT' : 'ROLLBACK');
        const answer = await pending;
        assert.notEqual(
          answer.code,
          '40P01',
          'The call must not deadlock against a credential action.',
        );
        assert.notEqual(
          locked.code,
          '40P01',
          'A credential action must not deadlock against the call.',
        );
        assert.equal(answer.accepted, true, answer.message);
        assert.equal(locked.accepted, true, locked.message);
      } finally {
        await action.query('ROLLBACK').catch(() => undefined);
        if (pending) await pending;
        await Promise.allSettled([action.end(), caller.end()]);
      }
    };

    await ruleCheck(
      'S1 a request takes its principal rows before the connection row',
      async () => {
        await closeRunningSyncs();
        await againstCredentialAction({
          actor: reader,
          sql: requestSql,
          values: [reader, 1, customer, generation, randomUUID(), randomUUID()],
        });
        await closeRunningSyncs();
      },
    );

    await ruleCheck(
      'S1 a first request takes its principal row before its state insert locks the connection row',
      async () => {
        await closeRunningSyncs();
        const kept = (
          await adminRow(
            'SELECT to_jsonb(s) AS row FROM cc.device_sync_state s WHERE customer_id=$1',
            [customer],
          )
        ).row;
        await migrator.query(
          'DELETE FROM cc.device_sync_state WHERE customer_id=$1',
          [customer],
        );
        try {
          await againstCredentialAction({
            actor: reader,
            sql: requestSql,
            values: [
              reader,
              1,
              customer,
              generation,
              randomUUID(),
              randomUUID(),
            ],
          });
        } finally {
          await migrator.query(
            'INSERT INTO cc.device_sync_state(customer_id) VALUES($1) ON CONFLICT(customer_id) DO NOTHING',
            [customer],
          );
          await closeRunningSyncs();
          // The version trigger keeps every version on an update. Only an insert restores
          // a stored version, so the fixture replaces the row instead of updating it.
          await migrator.query(
            'DELETE FROM cc.device_sync_state WHERE customer_id=$1',
            [customer],
          );
          await migrator.query(
            'INSERT INTO cc.device_sync_state SELECT * FROM jsonb_populate_record(NULL::cc.device_sync_state,$1::jsonb)',
            [JSON.stringify(kept)],
          );
        }
        assert.deepEqual(
          (
            await adminRow(
              'SELECT to_jsonb(s) AS row FROM cc.device_sync_state s WHERE customer_id=$1',
              [customer],
            )
          ).row,
          kept,
          'The check restores the sync state row.',
        );
      },
    );

    await ruleCheck(
      'S1 a refresh job creation takes its principal row before the connection row',
      async () => {
        await againstCredentialAction({
          actor: reader,
          sql: createSql,
          values: [
            reader,
            customer,
            'device',
            JSON.stringify(['r2p-a']),
            1,
            randomUUID(),
            randomUUID(),
          ],
        });
      },
    );

    await ruleCheck(
      'S1 control: a failed full-sync finish takes its principal row before the connection row',
      async () => {
        const sync = await makeSync();
        await againstCredentialAction({
          actor: reader,
          sql: 'SELECT cc.finish_device_sync($1,$2,$3,$4,$5) AS result',
          values: [customer, sync.id, sync.attempt, 'quota', null],
        });
        assert.equal((await jobRow(sync.id)).status, 'failed');
        await resetSync();
      },
    );

    await ruleCheck(
      'S1 control: an abandoned full sync takes its principal row before the connection row',
      async () => {
        await closeRunningSyncs();
        const sync = await requestAs(reader);
        await againstCredentialAction({
          actor: reader,
          sql: 'SELECT cc.abandon_device_sync($1,$2,$3,$4,$5) AS result',
          values: [reader, 1, customer, sync.id, 'orchestration-unavailable'],
        });
        assert.equal((await jobRow(sync.id)).status, 'failed');
        await resetSync();
      },
    );

    for (const [label, held] of [
      ['connection', heldConnection],
      ['advisory', () => ['SELECT pg_advisory_xact_lock(7240173008)', []]],
    ])
      await ruleCheck(
        `R1-F3 a sync claim rejects a lease that lapses in its ${label} wait`,
        async () => {
          await closeRunningSyncs();
          const sync = await requestAs(reader);
          await shortSyncLease();
          const before = await stateSnapshot();
          const { answer } = await syncWait({
            rows: [held()],
            sql: 'SELECT cc.claim_device_sync($1,$2,$3) AS result',
            values: [customer, sync.id, randomUUID()],
            during: syncLeaseLapses,
          });
          assert.equal(
            answer.detail,
            'device-sync-changed',
            `A claim whose lease lapsed in its ${label} wait must reject: ${answer.message ?? 'accepted'}`,
          );
          assert.equal(
            answer.rows,
            undefined,
            'A rejected claim returns no credential envelope.',
          );
          assert.deepEqual(await stateSnapshot(), before);
          await resetSync();
        },
      );

    const withShortStagingLease = async (body, milliseconds = 1200) => {
      await migrator.query(`CREATE FUNCTION cc.test_short_sync_lease() RETURNS trigger
        LANGUAGE plpgsql AS $f$
        BEGIN
          IF current_setting('cc.test_short_lease',true)='on' AND NEW.sync_expires_at IS NOT NULL THEN
            NEW.sync_expires_at:=LEAST(NEW.sync_expires_at,clock_timestamp()+interval '${milliseconds} milliseconds');
          END IF;
          RETURN NEW;
        END
        $f$`);
      try {
        await migrator.query(`CREATE TRIGGER test_short_sync_lease BEFORE UPDATE ON cc.device_sync_state
          FOR EACH ROW EXECUTE FUNCTION cc.test_short_sync_lease()`);
        return await body();
      } finally {
        await migrator.query(
          'DROP TRIGGER IF EXISTS test_short_sync_lease ON cc.device_sync_state',
        );
        await migrator.query(
          'DROP FUNCTION IF EXISTS cc.test_short_sync_lease()',
        );
      }
    };

    const shortLeaseSession = (caller) =>
      caller.query("SET cc.test_short_lease='on'");

    await ruleCheck(
      'R1-F4 a staged device page rejects a lease that lapses in its device wait',
      async () => {
        await closeRunningSyncs();
        await upsert(
          [device('r1f4-a', { annotatedLocation: 'Before' })],
          new Date(Date.now() - 60 * 60 * 1000),
        );
        const sync = await makeSync();
        const snapshot = async () => ({
          state: await stateSnapshot(),
          header: await jobRow(sync.id),
          published: await publications(sync.id),
          device: await adminRow(
            'SELECT * FROM cc.devices WHERE customer_id=$1 AND device_id=$2',
            [customer, 'r1f4-a'],
          ),
          targets: await admin('SELECT * FROM cc.job_targets WHERE job_id=$1', [
            sync.id,
          ]),
        });
        const before = await snapshot();
        const { answer } = await withShortStagingLease(() =>
          syncWait({
            rows: [heldDevice('r1f4-a')],
            prepare: shortLeaseSession,
            sql: 'SELECT cc.stage_devices($1,$2,$3,$4) AS result',
            values: [
              customer,
              sync.id,
              sync.attempt,
              JSON.stringify([
                device('r1f4-a', { annotatedLocation: 'After' }),
              ]),
            ],
            during: () => sleep(1600),
          }),
        );
        assert.equal(
          answer.detail,
          'device-sync-changed',
          `A page whose lease lapsed in its device wait must reject: ${answer.message ?? 'accepted'}`,
        );
        assert.deepEqual(
          await snapshot(),
          before,
          'An expired page changes no target, device, state, revision, or publication.',
        );
        await resetSync();
      },
    );

    await ruleCheck(
      'R1-F5 a staged battery page rejects a lease that lapses in its device wait',
      async () => {
        await closeRunningSyncs();
        await upsert([device('r1f5-a')], new Date(Date.now() - 60 * 60 * 1000));
        const sync = await makeSync();
        const page = (capacity) =>
          JSON.stringify([
            {
              deviceId: 'r1f5-a',
              battery: {
                status: 'reported',
                health: 'normal',
                capacityPercent: capacity,
                reportedAt: '2026-10-17T12:00:00.000Z',
              },
              reports: [],
            },
          ]);
        await result(
          'SELECT cc.stage_device_batteries($1,$2,$3,$4) AS result',
          [customer, sync.id, sync.attempt, page(90)],
        );
        const snapshot = async () => ({
          state: await stateSnapshot(),
          device: await adminRow(
            'SELECT * FROM cc.devices WHERE customer_id=$1 AND device_id=$2',
            [customer, 'r1f5-a'],
          ),
        });
        const before = await snapshot();
        assert.equal(before.device.battery_capacity_percent, 90);
        const { answer } = await withShortStagingLease(() =>
          syncWait({
            rows: [heldDevice('r1f5-a')],
            prepare: shortLeaseSession,
            sql: 'SELECT cc.stage_device_batteries($1,$2,$3,$4) AS result',
            values: [customer, sync.id, sync.attempt, page(77)],
            during: () => sleep(1600),
          }),
        );
        assert.equal(
          answer.detail,
          'device-sync-changed',
          `A battery page whose lease lapsed in its device wait must reject: ${answer.message ?? 'accepted'}`,
        );
        assert.deepEqual(
          await snapshot(),
          before,
          'An expired battery page changes no battery and no lease.',
        );
        await resetSync();
      },
    );

    await ruleCheck(
      'R1-F6 a failed full-sync finish rejects a lease that lapses in its connection wait',
      async () => {
        await closeRunningSyncs();
        const sync = await makeSync();
        await shortSyncLease();
        const before = {
          state: await stateSnapshot(),
          header: await jobRow(sync.id),
          published: await publications(sync.id),
        };
        const { answer } = await syncWait({
          rows: [heldConnection()],
          sql: 'SELECT cc.finish_device_sync($1,$2,$3,$4,$5) AS result',
          values: [customer, sync.id, sync.attempt, 'quota', null],
          during: syncLeaseLapses,
        });
        assert.equal(
          answer.detail,
          'device-sync-changed',
          `A failed finish whose lease lapsed in its connection wait must reject: ${answer.message ?? 'accepted'}`,
        );
        assert.deepEqual(
          {
            state: await stateSnapshot(),
            header: await jobRow(sync.id),
            published: await publications(sync.id),
          },
          before,
          'A rejected failed finish changes no state, status, revision, or publication.',
        );
        await resetSync();
      },
    );

    await ruleCheck(
      'S1 a refresh job creation revalidates a connection disabled in its connection wait',
      async () => {
        const job = randomUUID();
        let observed;
        try {
          observed = await syncWait({
            rows: [heldConnection()],
            sql: createSql,
            values: [
              reader,
              customer,
              'device',
              JSON.stringify(['r2c-a']),
              1,
              job,
              randomUUID(),
            ],
            during: disableConnection,
            commit: true,
          });
        } finally {
          await restoreConnection();
        }
        assert.equal(
          observed.answer.detail,
          'connection-changed',
          `A refresh job creation must revalidate the connection after its wait: ${observed.answer.message ?? 'accepted'}`,
        );
        assert.equal(await jobRow(job), undefined);
      },
    );

    await ruleCheck(
      'S1 a refresh batch that waits on the connection row stamps its writes after the wait',
      async () => {
        const refresh = await makeRefresh(['r2c-b'], 1);
        const { answer, releasedAt } = await syncWait({
          rows: [heldConnection()],
          sql: 'SELECT cc.finish_entity_sync_batch($1,$2,$3,$4) AS result',
          values: [customer, refresh, 0, null],
          during: () => sleep(200),
        });
        assert.equal(answer.code, undefined, answer.message);
        const header = await jobRow(refresh);
        assert.equal(header.status, 'completed');
        assert.ok(
          header.finished_at >= releasedAt,
          'The batch stamps finished_at after the wait.',
        );
      },
    );

    await ruleCheck(
      'S1 an abandoned refresh that waits on the connection row stamps its writes after the wait',
      async () => {
        const refresh = await makeRefresh(['r2c-c'], 1);
        const { answer, releasedAt } = await syncWait({
          rows: [heldConnection()],
          sql: 'SELECT cc.abandon_entity_sync_job($1,$2,$3,$4) AS result',
          values: [reader, 1, customer, refresh],
          during: () => sleep(200),
        });
        assert.equal(answer.code, undefined, answer.message);
        const header = await jobRow(refresh);
        assert.equal(header.status, 'failed');
        assert.ok(
          header.finished_at >= releasedAt,
          'The abandonment stamps finished_at after the wait.',
        );
      },
    );

    await ruleCheck(
      'S1 an abandoned full sync that waits on the connection row stamps its writes after the wait',
      async () => {
        await closeRunningSyncs();
        const sync = await requestAs(reader);
        const { answer, releasedAt } = await syncWait({
          rows: [heldConnection()],
          sql: 'SELECT cc.abandon_device_sync($1,$2,$3,$4,$5) AS result',
          values: [reader, 1, customer, sync.id, 'orchestration-unavailable'],
          during: () => sleep(200),
        });
        assert.equal(answer.code, undefined, answer.message);
        const header = await jobRow(sync.id);
        assert.equal(header.status, 'failed');
        assert.ok(
          header.finished_at >= releasedAt,
          'The abandonment stamps finished_at after the wait.',
        );
        assert.ok(
          (await stateSnapshot()).checked_at >= releasedAt,
          'The abandonment stamps the sync state after the wait.',
        );
        await resetSync();
      },
    );

    await ruleCheck(
      'S1 a purge that waits on the connection row stamps its closures after the wait',
      async () => {
        await closeRunningSyncs();
        const refresh = await makeRefresh(['r2c-d'], 1);
        await migrator.query(
          "UPDATE cc.jobs SET created_at=clock_timestamp()-interval '3 hours' WHERE job_id=$1",
          [refresh],
        );
        const unnamed = await requestAs(reader);
        await resetSync();
        const { answer, releasedAt } = await syncWait({
          rows: [heldConnection()],
          sql: purgeSql,
          values: [customer, 100],
          during: () => sleep(200),
        });
        assert.equal(answer.code, undefined, answer.message);
        for (const jobId of [refresh, unnamed.id]) {
          const closed = await jobRow(jobId);
          assert.equal(closed.failure, 'interrupted');
          assert.ok(
            closed.finished_at >= releasedAt,
            'The purge stamps finished_at after the wait.',
          );
        }
      },
    );

    await ruleCheck('S2 the purge rejects a null customer', async () => {
      await rejects(result(purgeSql, [null, 100]), '22023');
    });

    const outcomeOf = (promise) =>
      promise.then(
        () => ({ accepted: true }),
        (error) => ({
          accepted: false,
          code: error.code,
          detail: error.detail,
          message: error.message,
        }),
      );

    const waitsForAny = async (blockedPid, holderPids) => {
      for (let round = 0; round < 200; round += 1) {
        const state = await adminRow(
          'SELECT pg_blocking_pids($1::int) && $2::int[] AS held',
          [blockedPid, holderPids],
        );
        if (state?.held === true) return true;
        await sleep(25);
      }
      return false;
    };

    const globalLockFirst = async ({ name, sql, values, free }) => {
      const holder = await connect('cc-migrator', 'cc-app');
      const caller = await connect('cc-app', 'cc-app');
      const observer = await connect('cc-migrator', 'cc-app');
      let pending = null;
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT pg_advisory_xact_lock(7240173008)');
        const holderPid = await pidOf(holder);
        const callerPid = await pidOf(caller);
        // The answer of a claim carries a credential envelope. Only its outcome enters the result.
        pending = outcomeOf(caller.query(sql, values));
        assert.equal(
          await waitsFor(callerPid, holderPid),
          true,
          `${name} waits for the global access lock.`,
        );
        for (const [label, text, args] of free) {
          const locked = await observer.query(text, args).then(
            () => true,
            (error) => error.code,
          );
          assert.equal(
            locked,
            true,
            `${name} holds no ${label} row while it waits for the global access lock.`,
          );
        }
        await holder.query('COMMIT');
        const answer = await pending;
        assert.equal(answer.accepted, true, answer.message);
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined);
        if (pending) await pending;
        await Promise.allSettled([holder.end(), caller.end(), observer.end()]);
      }
    };

    const freeSyncState = () => [
      'sync-state',
      'SELECT 1 FROM cc.device_sync_state WHERE customer_id=$1 FOR UPDATE NOWAIT',
      [customer],
    ];

    const freeHeader = (jobId) => [
      'job header',
      'SELECT 1 FROM cc.jobs WHERE job_id=$1 FOR UPDATE NOWAIT',
      [jobId],
    ];

    await ruleCheck(
      'G a full-sync claim takes the global access lock before any row lock',
      async () => {
        await closeRunningSyncs();
        const sync = await requestAs(reader);
        await globalLockFirst({
          name: 'A full-sync claim',
          sql: 'SELECT cc.claim_device_sync($1,$2,$3) AS result',
          values: [customer, sync.id, randomUUID()],
          free: [freeSyncState(), freeHeader(sync.id)],
        });
        assert.ok(
          (await syncStateRow()).sync_attempt,
          'The claim records its attempt.',
        );
        await closeRunningSyncs();
      },
    );

    for (const [label, failure] of [
      ['successful', null],
      ['failed', 'quota'],
    ])
      await ruleCheck(
        `G a ${label} full-sync finish takes the global access lock before any row lock`,
        async () => {
          await closeRunningSyncs();
          await upsert(
            [device(`g-finish-${label}`)],
            new Date(Date.now() - 60 * 60 * 1000),
          );
          const sync = await makeSync();
          await globalLockFirst({
            name: `A ${label} full-sync finish`,
            sql: 'SELECT cc.finish_device_sync($1,$2,$3,$4,$5) AS result',
            values: [customer, sync.id, sync.attempt, failure, null],
            free: [
              freeSyncState(),
              freeHeader(sync.id),
              [
                'device',
                'SELECT 1 FROM cc.devices WHERE customer_id=$1 AND device_id=$2 FOR UPDATE NOWAIT',
                [customer, `g-finish-${label}`],
              ],
            ],
          });
          assert.equal(
            (await jobRow(sync.id)).status,
            failure === null ? 'completed' : 'failed',
          );
          await closeRunningSyncs();
        },
      );

    const diagnostician = await principal(`${randomUUID()}`, [
      ['devices:read', district()],
      ['connection:diagnose', district()],
    ]);

    const threeWriters = async ({ role, writer }) => {
      await closeRunningSyncs();
      const sync = randomUUID();
      const attempt = randomUUID();
      await result(requestSql, [
        diagnostician,
        1,
        customer,
        generation,
        sync,
        randomUUID(),
      ]);
      if (writer === 'finish') await claimSync(sync, attempt);
      const observation = JSON.stringify(
        (
          await adminRow(
            'SELECT observation FROM cc.google_connection WHERE customer_id=$1',
            [customer],
          )
        ).observation,
      );
      const holder = await connect('cc-migrator', 'cc-app');
      const syncWriter = await connect(role, 'cc-app');
      const requester = await connect(role, 'cc-app');
      const google = await connect(role, 'cc-app');
      const runs = [];
      try {
        const holderPid = await pidOf(holder);
        const writerPid = await pidOf(syncWriter);
        const requestPid = await pidOf(requester);
        const googlePid = await pidOf(google);
        await holder.query('BEGIN');
        await holder.query('SELECT 1 FROM cc.jobs WHERE job_id=$1 FOR UPDATE', [
          sync,
        ]);
        // The answer of a claim carries a credential envelope. Only the outcome of each call enters the result.
        runs.push(
          outcomeOf(
            writer === 'claim'
              ? syncWriter.query(
                  'SELECT cc.claim_device_sync($1,$2,$3) AS result',
                  [customer, sync, attempt],
                )
              : syncWriter.query(
                  'SELECT cc.finish_device_sync($1,$2,$3,$4,$5) AS result',
                  [customer, sync, attempt, null, null],
                ),
          ),
        );
        assert.equal(
          await waitsFor(writerPid, holderPid),
          true,
          `The ${writer} holds the sync state and waits for its header.`,
        );
        runs.push(
          outcomeOf(
            requester.query(requestSql, [
              diagnostician,
              1,
              customer,
              generation,
              randomUUID(),
              randomUUID(),
            ]),
          ),
        );
        assert.equal(
          await waitsFor(requestPid, writerPid),
          true,
          'The duplicate request holds its principal row and waits for the sync state.',
        );
        runs.push(
          outcomeOf(
            google.query(
              'SELECT cc.record_google_observation($1,$2,$3,$4,$5,$6) AS result',
              [
                customer,
                generation,
                observation,
                randomUUID(),
                diagnostician,
                1,
              ],
            ),
          ),
        );
        assert.equal(
          await waitsForAny(googlePid, [requestPid, writerPid]),
          true,
          'The observation waits for the requester principal or for the global access lock.',
        );
        await holder.query('COMMIT');
        const [written, requested, observed] = await Promise.all(runs);
        // Each call catches its own error in outcomeOf, so a deadlock reaches this assertion as code 40P01.
        const codes = {
          [writer]: written.code ?? null,
          request: requested.code ?? null,
          observation: observed.code ?? null,
        };
        assert.equal(
          Object.values(codes).filter((code) => code === '40P01').length,
          0,
          `No call ends with 40P01 in a principal, sync-state, and global-lock cycle. Codes: ${JSON.stringify(codes)}.`,
        );
        assert.equal(written.accepted, true, written.message);
        if (writer === 'claim')
          assert.equal(
            requested.detail,
            'device-sync-running',
            `The duplicate request rejects the running sync: ${requested.message ?? 'accepted'}`,
          );
        else assert.equal(requested.accepted, true, requested.message);
        assert.equal(observed.accepted, true, observed.message);
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined);
        await Promise.allSettled(runs);
        await Promise.allSettled([
          holder.end(),
          syncWriter.end(),
          requester.end(),
          google.end(),
        ]);
      }
      await closeRunningSyncs();
    };

    for (const [label, role] of [
      ['owner', 'cc-migrator'],
      ['runtime role', 'cc-app'],
    ]) {
      await ruleCheck(
        `B2b R2-F1 a duplicate request, a full-sync claim, and a same-actor Google observation do not deadlock (${label})`,
        () => threeWriters({ role, writer: 'claim' }),
      );
      await ruleCheck(
        `B2b R2-F1 a duplicate request, a successful full-sync finish, and a same-actor Google observation do not deadlock (${label})`,
        () => threeWriters({ role, writer: 'finish' }),
      );
    }

    for (const [label, role] of [
      ['owner', 'cc-migrator'],
      ['runtime role', 'cc-app'],
    ])
      await ruleCheck(
        `B2b R2-F2 a staged battery page rejects a lease that lapses in its helper wait on a newly visible device (${label})`,
        async () => {
          await closeRunningSyncs();
          const first = `r2f2-${role}-a`;
          const second = `r2f2-${role}-b`;
          const listedAt = new Date(Date.now() - 60 * 60 * 1000);
          await upsert([device(first)], listedAt);
          assert.equal(
            await deviceRow(second),
            undefined,
            'The second device does not exist before the page.',
          );
          const sync = await makeSync();
          const page = JSON.stringify(
            [first, second].map((deviceId) => ({
              deviceId,
              battery: {
                status: 'reported',
                health: 'normal',
                capacityPercent: 77,
                reportedAt: '2026-10-17T12:00:00.000Z',
              },
              reports: [],
            })),
          );
          const snapshot = async () => ({
            state: await stateSnapshot(),
            devices: await admin(
              'SELECT * FROM cc.devices WHERE customer_id=$1 AND device_id=ANY($2::text[]) ORDER BY device_id',
              [customer, [first, second]],
            ),
          });
          let before = null;
          const answer = await withShortStagingLease(async () => {
            const holderA = await connect('cc-migrator', 'cc-app');
            const holderB = await connect('cc-migrator', 'cc-app');
            const caller = await connect(role, 'cc-app');
            let pending = null;
            try {
              await shortLeaseSession(caller);
              const holderAPid = await pidOf(holderA);
              const holderBPid = await pidOf(holderB);
              const callerPid = await pidOf(caller);
              await holderA.query('BEGIN');
              await holderA.query(...heldDevice(first));
              pending = outcomeOf(
                caller.query(
                  'SELECT cc.stage_device_batteries($1,$2,$3,$4) AS result',
                  [customer, sync.id, sync.attempt, page],
                ),
              );
              assert.equal(
                await waitsFor(callerPid, holderAPid),
                true,
                'The page waits on the first device of its first snapshot.',
              );
              await upsert([device(second)], listedAt);
              await holderB.query('BEGIN');
              await holderB.query(...heldDevice(second));
              before = await snapshot();
              await holderA.query('ROLLBACK');
              assert.equal(
                await waitsFor(callerPid, holderBPid),
                true,
                'The helper waits on the newly visible device after the page fence.',
              );
              // The renewed lease lapses in this second wait.
              await sleep(2400);
              await holderB.query('ROLLBACK');
              return await pending;
            } finally {
              await holderA.query('ROLLBACK').catch(() => undefined);
              await holderB.query('ROLLBACK').catch(() => undefined);
              if (pending) await pending;
              await Promise.allSettled([
                holderA.end(),
                holderB.end(),
                caller.end(),
              ]);
            }
          }, 2000);
          assert.equal(
            answer.detail,
            'device-sync-changed',
            `A battery page whose lease lapsed in its helper wait must reject: ${answer.message ?? 'accepted'}`,
          );
          assert.deepEqual(
            await snapshot(),
            before,
            'An expired battery page changes no battery, no device, and no lease.',
          );
          await resetSync();
        },
      );

    const heldConnectionRow = () => [
      'SELECT 1 FROM cc.google_connection WHERE customer_id=$1 FOR UPDATE',
      [customer],
    ];

    await ruleCheck(
      'S2 the claim revalidation helper is not executable by PUBLIC or the application role',
      async () => {
        for (const signature of [
          'cc.write_capable(uuid,text,text)',
          'cc.device_update_stop_reason(text,uuid,integer,integer,text)',
        ]) {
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
      'B2c item 34 an upsert and a full-sync finish form no deadlock',
      async () => {
        await upsert(
          [device('b2c-f1-dx', { annotatedLocation: 'Old' })],
          new Date(Date.now() - 60 * 60 * 1000),
        );
        const sync = await makeSync();
        const candidate = await adminRow(
          `SELECT (SELECT d.last_entity_sync FROM cc.devices d
              WHERE d.customer_id=$1 AND d.device_id='b2c-f1-dx')
            < (SELECT s.sync_started_at FROM cc.device_sync_state s WHERE s.customer_id=$1) AS candidate`,
          [customer],
        );
        assert.equal(
          candidate.candidate,
          true,
          'The device X is a removal candidate of the sync.',
        );
        const holder = await connect('cc-migrator', 'cc-app');
        const finisher = await connect('cc-app', 'cc-app');
        const upsertCaller = await connect('cc-app', 'cc-app');
        let finishPending = null;
        let upsertPending = null;
        try {
          await holder.query('BEGIN');
          await holder.query(...heldConnectionRow());
          const holderPid = await pidOf(holder);
          const finisherPid = await pidOf(finisher);
          finishPending = finisher
            .query('SELECT cc.finish_device_sync($1,$2,$3,$4,$5) AS result', [
              customer,
              sync.id,
              sync.attempt,
              null,
              null,
            ])
            .then(
              (queried) => ({ rows: queried.rows }),
              (error) => ({ code: error.code, message: error.message }),
            );
          assert.equal(
            await waitsFor(finisherPid, holderPid),
            true,
            'The finish waits on the connection row.',
          );
          const upsertPid = await pidOf(upsertCaller);
          upsertPending = upsertCaller
            .query('SELECT cc.upsert_devices($1,$2,$3,$4) AS result', [
              customer,
              JSON.stringify([device('b2c-f1-dx'), device('b2c-f1-dy')]),
              new Date(),
              'list',
            ])
            .then(
              (queried) => ({ rows: queried.rows }),
              (error) => ({ code: error.code, message: error.message }),
            );
          assert.equal(
            await waitsForAny(upsertPid, [holderPid, finisherPid]),
            true,
            'The upsert waits on the connection row behind the holder and the finish.',
          );
          await holder.query('ROLLBACK');
          const [finished, upserted] = await Promise.all([
            finishPending,
            upsertPending,
          ]);
          assert.notEqual(
            finished.code,
            '40P01',
            'The full-sync finish does not deadlock.',
          );
          assert.notEqual(
            upserted.code,
            '40P01',
            'The upsert does not deadlock.',
          );
          assert.equal(finished.code, undefined, finished.message);
          assert.equal(upserted.code, undefined, upserted.message);
          assert.equal(upserted.rows[0].result, 2);
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          if (finishPending) await finishPending;
          if (upsertPending) await upsertPending;
          await Promise.allSettled([
            holder.end(),
            finisher.end(),
            upsertCaller.end(),
          ]);
        }
        assert.ok(await deviceRow('b2c-f1-dy'));
        await resetSync();
      },
    );

    await ruleCheck(
      'B2c item 58 a malformed upsert element leaves no row, publication, or sync change',
      async () => {
        const before = {
          publications: (
            await adminRow(
              'SELECT count(*)::int AS count FROM cc.job_publications WHERE customer_id=$1',
              [customer],
            )
          ).count,
          sync: await adminRow(
            `SELECT sync_id,sync_attempt,sync_expires_at,failure,failure_requested_by,telemetry_failure,
              telemetry_failure_requested_by,generation,observed_at,device_count,checked_at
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
            `SELECT sync_id,sync_attempt,sync_expires_at,failure,failure_requested_by,telemetry_failure,
              telemetry_failure_requested_by,generation,observed_at,device_count,checked_at
              FROM cc.device_sync_state WHERE customer_id=$1`,
            [customer],
          ),
          before.sync,
        );
      },
    );

    // Retained rules that the removed family measured through the old write fixture. The purge lock
    // order and the scope-column domain stay, so they run on a pipeline job instead.
    await ruleCheck(
      'S1 the purge locks the device row of an expired overlay before it deletes the overlay',
      async () => {
        await upsert([device('r2o-a')], new Date());
        const job = await planJob({ devices: ['r2o-a'] });
        await admin(
          `INSERT INTO cc.device_write_overlays(customer_id,device_id,field,value,observed_at,source,job_id,expires_at)
            VALUES($1,'r2o-a','annotatedLocation','Room 12',clock_timestamp()-interval '40 hours','write-response',$2,
              clock_timestamp()-interval '1 hour')`,
          [customer, job.jobId],
        );
        const holder = await connect('cc-migrator', 'cc-app');
        const purge = await connect('cc-app', 'cc-app');
        try {
          await holder.query('BEGIN');
          await holder.query(...heldDevice('r2o-a'));
          await purge.query("SET lock_timeout='300ms'");
          const answer = await purge.query(purgeSql, [customer, 100]).then(
            () => ({ accepted: true }),
            (error) => ({ code: error.code }),
          );
          assert.equal(
            answer.code,
            '55P03',
            'The purge must lock the device row before it deletes its overlay.',
          );
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          await Promise.allSettled([holder.end(), purge.end()]);
        }
        assert.ok(
          await overlay('r2o-a'),
          'The overlay stays while its device row is held.',
        );
        await result(purgeSql, [customer, 100]);
        assert.equal(await overlay('r2o-a'), undefined);
      },
    );

    await ruleCheck(
      'B2c item 32 the scope columns hold their domain and the partial index exists',
      async () => {
        const job = await planJob({ devices: ['b2c32-a'] });
        assert.deepEqual(
          await adminRow(
            'SELECT scope_observations,scope_failure FROM cc.device_update_jobs WHERE job_id=$1',
            [job.jobId],
          ),
          { scope_observations: 0, scope_failure: null },
        );
        await rejects(
          migrator.query(
            'UPDATE cc.device_update_jobs SET scope_observations=-1 WHERE job_id=$1',
            [job.jobId],
          ),
          '23514',
        );
        await rejects(
          migrator.query(
            "UPDATE cc.device_update_jobs SET scope_observations=0,scope_failure='scope-mismatch' WHERE job_id=$1",
            [job.jobId],
          ),
          '23514',
        );
        await rejects(
          migrator.query(
            'UPDATE cc.device_update_jobs SET scope_observations=1,scope_failure=NULL WHERE job_id=$1',
            [job.jobId],
          ),
          '23514',
        );
        await rejects(
          migrator.query(
            "UPDATE cc.device_update_jobs SET scope_observations=0,scope_failure='permission-changed' WHERE job_id=$1",
            [job.jobId],
          ),
          '23514',
        );
        const index = await adminRow(
          `SELECT indexdef FROM pg_indexes WHERE schemaname='cc' AND tablename='device_update_jobs'
            AND indexname='device_update_jobs_scope_observations'`,
        );
        assert.ok(index, 'The partial index exists.');
        assert.match(index.indexdef, /WHERE \(scope_observations > 0\)/);
      },
    );

    // Design section 7.2: every report with a scope code counts an observation, and the latest
    // code wins while the first job failure stays.
    await ruleCheck(
      'B2c item 28 each scope observation counts and the latest code wins',
      async () => {
        await upsert([device('sc1')], new Date(Date.now() - 60 * 60 * 1000));
        const job = await planJob({ devices: ['sc1'] });
        const { attemptId } = await reserveAndClaim(job.jobId);
        const first = await result(
          'SELECT cc.record_job_batch_failure($1,$2,$3,$4,$5,$6) AS result',
          [
            customer,
            job.jobId,
            0,
            attemptId,
            'api-not-enabled',
            'delegation-not-authorized',
          ],
        );
        assert.equal(first.outcome, 'recorded');
        assert.equal(first.failure, 'api-not-enabled');
        assert.equal(first.scopeFailure, 'delegation-not-authorized');
        assert.equal(first.scopeObservations, 1);
        const second = await result(
          'SELECT cc.record_job_batch_failure($1,$2,$3,$4,$5,$6) AS result',
          [customer, job.jobId, 0, attemptId, 'quota', 'scope-mismatch'],
        );
        assert.equal(second.outcome, 'recorded');
        assert.equal(second.failure, 'api-not-enabled');
        assert.equal(second.scopeFailure, 'scope-mismatch');
        assert.equal(second.scopeObservations, 2);
        assert.deepEqual(
          await adminRow(
            'SELECT scope_observations,scope_failure FROM cc.device_update_jobs WHERE job_id=$1',
            [job.jobId],
          ),
          { scope_observations: 2, scope_failure: 'scope-mismatch' },
        );
      },
    );

    // Design section 7.2: an out-of-domain scope code rejects before the job lock. The holder
    // below keeps that lock, so a post-lock check answers 55P03 under the short lock timeout.
    await ruleCheck(
      'B2c item 30 an out-of-domain scope input rejects before any lock',
      async () => {
        await upsert([device('sc2')], new Date(Date.now() - 60 * 60 * 1000));
        const job = await planJob({ devices: ['sc2'] });
        const { attemptId } = await reserveAndClaim(job.jobId);
        const holder = await connect('cc-migrator', 'cc-app');
        const caller = await connect('cc-app', 'cc-app');
        try {
          await holder.query('BEGIN');
          await holder.query(
            'SELECT 1 FROM cc.jobs WHERE job_id=$1 FOR UPDATE',
            [job.jobId],
          );
          await caller.query("SET lock_timeout='200ms'");
          const before = await adminRow(
            'SELECT scope_observations,scope_failure FROM cc.device_update_jobs WHERE job_id=$1',
            [job.jobId],
          );
          const nullFailure = await caller
            .query(
              'SELECT cc.record_job_batch_failure($1,$2,$3,$4,$5,$6) AS result',
              [customer, job.jobId, 0, attemptId, null, 'scope-mismatch'],
            )
            .then((answer) => answer.rows[0].result)
            .catch((error) => error);
          assert.equal(
            nullFailure.code,
            '22023',
            'A null failure with a valid scope rejects before the job lock.',
          );
          const answer = await caller
            .query(
              'SELECT cc.record_job_batch_failure($1,$2,$3,$4,$5,$6) AS result',
              [customer, job.jobId, 0, attemptId, 'quota', 'not-a-scope'],
            )
            .then((answer) => answer.rows[0].result)
            .catch((error) => error);
          assert.equal(answer.code, '22023');
          assert.deepEqual(
            await adminRow(
              'SELECT scope_observations,scope_failure FROM cc.device_update_jobs WHERE job_id=$1',
              [job.jobId],
            ),
            before,
            'A refused scope report changes no scope metadata.',
          );
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          await Promise.allSettled([holder.end(), caller.end()]);
        }
      },
    );

    // Accepted stale observations of design section 9. A read-back that loses the stamp rule keeps
    // its result version and its publication row, and it changes no device row and no overlay.
    await ruleCheck(
      'an older read-back records its evidence and publishes nothing',
      async () => {
        const listed = new Date(Date.now() - 3 * 60 * 60 * 1000);
        await upsert([device('s1')], listed);
        const writtenAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
        const newer = await planJob({ devices: ['s1'] });
        const newerAnswer = await publishFinal(newer.jobId, [
          entity(1, 's1', writtenAt, { annotatedLocation: 'quiet-room' }),
        ]);
        assert.deepEqual(newerAnswer.published, ['s1']);
        await upsert(
          [device('s1', { annotatedLocation: 'quiet-room' })],
          new Date(Date.now() - 60 * 60 * 1000),
        );
        assert.equal(await overlay('s1'), undefined);
        const older = await planJob({ devices: ['s1'] });
        const before = await publications(older.jobId);
        const answer = await publishFinal(older.jobId, [
          entity(
            1,
            's1',
            new Date(listed.getTime() + 30 * 60 * 1000),
            { annotatedLocation: 'stale-room' },
            'read-back',
          ),
        ]);
        assert.deepEqual(answer.published, []);
        // One publication for the first claim and one for the final fan-in.
        assert.equal(await publications(older.jobId), before + 2);
        assert.deepEqual(
          await adminRow(
            'SELECT result_version,succeeded FROM cc.job_batches WHERE job_id=$1 AND batch=0',
            [older.jobId],
          ),
          { result_version: 1, succeeded: 1 },
        );
        const row = await deviceRow('s1');
        assert.equal(row.annotated_location, 'quiet-room');
        assert.equal(
          row.annotated_location_observed_at.getTime(),
          writtenAt.getTime(),
        );
        assert.equal(await overlay('s1'), undefined);
      },
    );

    await ruleCheck(
      'a read-back settled after a newer refresh read publishes nothing',
      async () => {
        await upsert([device('t1')], new Date(Date.now() - 3 * 60 * 60 * 1000));
        const job = await planJob({ devices: ['t1'] });
        const readAt = new Date(Date.now() - 60 * 60 * 1000);
        await upsert(
          [device('t1', { annotatedLocation: 'read-room' })],
          readAt,
          'read',
        );
        const answer = await publishFinal(job.jobId, [
          entity(
            1,
            't1',
            new Date(Date.now() - 2 * 60 * 60 * 1000),
            { annotatedLocation: 'late-room' },
            'read-back',
          ),
        ]);
        assert.deepEqual(answer.published, []);
        assert.deepEqual(
          await adminRow(
            'SELECT result_version,succeeded FROM cc.job_batches WHERE job_id=$1 AND batch=0',
            [job.jobId],
          ),
          { result_version: 1, succeeded: 1 },
        );
        const row = await deviceRow('t1');
        assert.equal(row.annotated_location, 'read-room');
        assert.equal(
          row.annotated_location_observed_at.getTime(),
          readAt.getTime(),
        );
        assert.equal(await overlay('t1'), undefined);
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
        const job = await planJob({ devices: ['u1'] });
        const answer = await publishFinal(job.jobId, [
          entity(
            1,
            'u1',
            new Date(listAt.getTime() - 2 * 60 * 60 * 1000),
            { annotatedLocation: 'stale-room' },
            'read-back',
          ),
        ]);
        assert.deepEqual(answer.published, []);
        const afterReadBack = await deviceRow('u1');
        assert.equal(afterReadBack.annotated_location, 'read-room');
        assert.equal(
          afterReadBack.annotated_location_observed_at.getTime(),
          readAt.getTime(),
        );
        assert.equal(await overlay('u1'), undefined);
      },
    );

    // Section 6.2: the renewal reads its clock after its row locks. The lease deadline stays
    // unchanged while the renewal waits for the job row, and the wait crosses it.
    await ruleCheck(
      'a renewal that waits on the job row does not revive the lease that lapsed in the wait',
      async () => {
        const job = await planJob({ devices: ['rn-b'] });
        const { batch, attemptId } = await reserveAndClaim(job.jobId);
        const deadline = await adminRow(
          `UPDATE cc.job_batches SET lease_expires_at=clock_timestamp()+interval '2 seconds'
            WHERE job_id=$1 AND batch=$2 RETURNING attempt_id,lease_expires_at`,
          [job.jobId, batch],
        );
        const holder = await connect('cc-migrator', 'cc-app');
        const renewer = await connect('cc-app', 'cc-app');
        let pending = null;
        try {
          await holder.query('BEGIN');
          await holder.query(
            'SELECT 1 FROM cc.jobs WHERE job_id=$1 FOR UPDATE',
            [job.jobId],
          );
          const holderPid = await pidOf(holder);
          const renewerPid = await pidOf(renewer);
          pending = renewer.query(
            'SELECT cc.renew_job_batch_lease($1,$2,$3,$4) AS result',
            [customer, job.jobId, batch, attemptId],
          );
          pending.catch(() => undefined);
          assert.equal(
            await waitsFor(renewerPid, holderPid),
            true,
            'The renewal waits for the job row.',
          );
          assert.equal(
            await until(
              'SELECT clock_timestamp()>=lease_expires_at AS lapsed FROM cc.job_batches WHERE job_id=$1 AND batch=$2',
              [job.jobId, batch],
            ),
            true,
            'The wait crosses the unchanged lease deadline.',
          );
          await holder.query('COMMIT');
          const answer = (await pending).rows[0].result;
          assert.equal(answer.outcome, 'fenced');
          assert.deepEqual(
            await adminRow(
              'SELECT attempt_id,lease_expires_at FROM cc.job_batches WHERE job_id=$1 AND batch=$2',
              [job.jobId, batch],
            ),
            deadline,
            'The fenced renewal leaves the expired lease unchanged.',
          );
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          if (pending) await pending.catch(() => undefined);
          await Promise.allSettled([holder.end(), renewer.end()]);
        }
      },
    );

    // Section 2.3: the first claim stamps started_at and records one publication row. A rollback
    // leaves neither. The takeover counters of the old operation rows are gone with the old path.
    await ruleCheck(
      'a first claim and a takeover record their visible changes',
      async () => {
        await upsert(
          [device('k1'), device('k2')],
          new Date(Date.now() - 60 * 60 * 1000),
        );
        const job = await planJob({ devices: ['k1', 'k2'], batchSize: 1 });
        const before = await jobRow(job.jobId);
        const recorded = await publications(job.jobId);
        assert.equal(before.started_at, null);
        const first = await reserveAndClaim(job.jobId);
        assert.equal(first.batch, 0);
        const afterClaim = await jobRow(job.jobId);
        assert.notEqual(afterClaim.started_at, null);
        assert.equal(Number(afterClaim.revision), Number(before.revision) + 1);
        assert.equal(await publications(job.jobId), recorded + 1);
        const reserved = await result(
          'SELECT cc.reserve_job_batches($1,$2) AS result',
          [customer, 64],
        );
        const secondBatch =
          reserved.find((row) => row.jobId === job.jobId && row.batch === 1) ??
          (await adminRow(
            'SELECT attempt_id FROM cc.job_batches WHERE job_id=$1 AND batch=1',
            [job.jobId],
          ));
        assert.ok(
          secondBatch?.attemptId ?? secondBatch?.attempt_id,
          'The dispatcher reserves the second batch.',
        );
        const second = await result(
          'SELECT cc.claim_job_batch($1,$2,$3,$4,$5) AS result',
          [
            customer,
            job.jobId,
            1,
            secondBatch.attemptId ?? secondBatch.attempt_id,
            'write-jobs-second-batch',
          ],
        );
        assert.equal(second.outcome, 'claimed');
        assert.equal(
          Number((await jobRow(job.jobId)).revision),
          Number(afterClaim.revision),
          'A later claim of the started job records no new publication.',
        );
        assert.equal(await publications(job.jobId), recorded + 1);
        await upsert([device('k3')], new Date(Date.now() - 60 * 60 * 1000));
        const rolled = await planJob({ devices: ['k3'] });
        const rolledReserved = await result(
          'SELECT cc.reserve_job_batches($1,$2) AS result',
          [customer, 64],
        );
        const rolledBatch = rolledReserved.find(
          (row) => row.jobId === rolled.jobId,
        );
        assert.ok(rolledBatch, 'The dispatcher reserves the rollback batch.');
        const rolledBefore = await jobRow(rolled.jobId);
        const rolledPublications = await publications(rolled.jobId);
        const session = await connect('cc-app', 'cc-app');
        try {
          await session.query('BEGIN');
          const inFlight = await session.query(
            'SELECT cc.claim_job_batch($1,$2,$3,$4,$5) AS result',
            [
              customer,
              rolled.jobId,
              rolledBatch.batch,
              rolledBatch.attemptId,
              'write-jobs-rollback',
            ],
          );
          assert.equal(inFlight.rows[0].result.outcome, 'claimed');
          await session.query('ROLLBACK');
        } finally {
          await session.end();
        }
        const rolledAfter = await jobRow(rolled.jobId);
        assert.equal(rolledAfter.started_at, null);
        assert.equal(
          Number(rolledAfter.revision),
          Number(rolledBefore.revision),
        );
        assert.equal(await publications(rolled.jobId), rolledPublications);
      },
    );

    // The retained checks below reach a pipeline rule that a removed old-path case measured. A
    // holder locks one row, and a dedicated session runs the call that waits on it.
    const heldCall = async (held, sql, values, during) => {
      const holder = await connect('cc-migrator', 'cc-app');
      const caller = await connect('cc-app', 'cc-app');
      let pending = null;
      try {
        await holder.query('BEGIN');
        await holder.query(...held);
        const holderPid = await pidOf(holder);
        const callerPid = await pidOf(caller);
        pending = caller.query(sql, values).then(
          (answer) => answer.rows[0].result,
          (error) => ({ code: error.code, message: error.message }),
        );
        pending.catch(() => undefined);
        assert.equal(
          await waitsFor(callerPid, holderPid),
          true,
          'The call waits for the held row.',
        );
        if (during) await during();
        const releasedAt = (await adminRow('SELECT clock_timestamp() AS at'))
          .at;
        await holder.query('COMMIT');
        return { answer: await pending, releasedAt };
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined);
        if (pending) await pending.catch(() => undefined);
        await Promise.allSettled([holder.end(), caller.end()]);
      }
    };
    // The job, its batch, its detail, and its publications. A call that writes nothing keeps them.
    const rowState = (jobId, batch) =>
      Promise.all([
        jobRow(jobId),
        adminRow('SELECT * FROM cc.job_batches WHERE job_id=$1 AND batch=$2', [
          jobId,
          batch,
        ]),
        adminRow('SELECT * FROM cc.device_update_jobs WHERE job_id=$1', [
          jobId,
        ]),
        admin(
          'SELECT * FROM cc.job_publications WHERE job_id=$1 ORDER BY publication_id',
          [jobId],
        ),
      ]);
    const publishSql = `SELECT cc.publish_job_batch_result($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10::jsonb) AS result`;
    const publishValues = async (
      jobId,
      batch,
      attempt,
      entities,
      final = true,
    ) => [
      customer,
      jobId,
      batch,
      attempt,
      1,
      await makeArtifact(),
      JSON.stringify(countsOf(entities.length)),
      final,
      null,
      JSON.stringify(entities),
    ];
    // The returned publication element agrees with the stored row of the same publication.
    const agreeElement = async (jobId, answer, deviceId) => {
      const stored = await adminRow(
        'SELECT * FROM cc.job_publications WHERE publication_id=$1',
        [answer.publication.publicationId],
      );
      assert.ok(stored, 'The answer names its publication row.');
      assert.deepEqual(
        {
          publicationId: Number(answer.publication.publicationId),
          revision: Number(answer.publication.revision),
          statusChanged: answer.publication.statusChanged,
          batch: answer.publication.batch,
          jobId: answer.publication.jobId,
        },
        {
          publicationId: Number(stored.publication_id),
          revision: Number(stored.revision),
          statusChanged: stored.status_changed,
          batch: stored.batch,
          jobId: stored.job_id,
        },
      );
      assert.equal(
        Number(answer.publication.revision),
        Number((await jobRow(jobId)).revision),
      );
      assert.deepEqual(answer.publication.deviceIds, stored.device_ids);
      assert.deepEqual(answer.publication.removedIds, stored.removed_ids);
      assert.deepEqual(answer.publication.deviceIds, [deviceId]);
      assert.deepEqual(answer.job.publication, answer.publication);
      assert.deepEqual(answer.published, [deviceId]);
    };

    // R1a: the claim revalidates the frozen permission version after its batch-row wait. Only the
    // version moves: the principal stays enabled and its grants stay valid.
    await ruleCheck(
      'F1 a claim that waits on its batch row stops when the permission version changes in the wait',
      async () => {
        await upsert([device('r1a')], new Date(Date.now() - 60 * 60 * 1000));
        const job = await planJob({ devices: ['r1a'] });
        const reserved = await result(
          'SELECT cc.reserve_job_batches($1,$2) AS result',
          [customer, 64],
        );
        const mine = reserved.find((row) => row.jobId === job.jobId);
        assert.ok(mine, 'The dispatcher reserves the planned batch.');
        const { permission_version: version } = await adminRow(
          'SELECT permission_version FROM cc.application_principals WHERE id=$1',
          [confirmer],
        );
        let answer = null;
        try {
          ({ answer } = await heldCall(
            [
              'SELECT 1 FROM cc.job_batches WHERE job_id=$1 AND batch=$2 FOR UPDATE',
              [job.jobId, mine.batch],
            ],
            'SELECT cc.claim_job_batch($1,$2,$3,$4,$5) AS result',
            [customer, job.jobId, mine.batch, mine.attemptId, 'write-jobs-r1a'],
            () =>
              migrator.query(
                'UPDATE cc.application_principals SET permission_version=permission_version+1 WHERE id=$1',
                [confirmer],
              ),
          ));
        } finally {
          await migrator.query(
            'UPDATE cc.application_principals SET permission_version=$2 WHERE id=$1',
            [confirmer, version],
          );
        }
        assert.equal(answer.outcome, 'stopped');
        assert.equal(answer.closeReason, 'permission-changed');
        assert.equal((await jobRow(job.jobId)).failure, 'permission-changed');
        assert.deepEqual(
          await adminRow(
            'SELECT status,attempt_id,result_version,close_reason FROM cc.job_batches WHERE job_id=$1 AND batch=$2',
            [job.jobId, mine.batch],
          ),
          {
            status: 'skipped',
            attempt_id: null,
            result_version: 0,
            close_reason: 'permission-changed',
          },
          'The stopped claim holds no claimed batch.',
        );
      },
    );

    // R1b: the batch verification read fences its credential, repeats its lease after the connection
    // wait, and changes no retained row.
    await ruleCheck(
      'B2c item 9 the batch verification read fences its credential and changes no row',
      async () => {
        await upsert([device('r1b')], new Date(Date.now() - 60 * 60 * 1000));
        const job = await planJob({ devices: ['r1b'] });
        const { batch } = await publishFinal(job.jobId, [
          entity(1, 'r1b', new Date(), { annotatedLocation: 'Room 1' }),
        ]);
        if (credential.envelope === null)
          await admin(
            'UPDATE cc.google_credentials SET envelope=$2 WHERE id=$1',
            [credential.id, JSON.stringify(lentEnvelope)],
          );
        const claimVerify = (attempt) =>
          result(
            'SELECT cc.claim_job_batch_verification($1,$2,$3,$4,$5) AS result',
            [customer, job.jobId, batch, 1, attempt],
          );
        const readVerify = (attempt) =>
          result(
            'SELECT cc.read_job_batch_verification($1,$2,$3,$4) AS result',
            [customer, job.jobId, batch, attempt],
          );
        let attempt = randomUUID();
        assert.equal((await claimVerify(attempt)).outcome, 'claimed');
        await admin(
          'UPDATE cc.jobs SET generation=generation+1 WHERE job_id=$1',
          [job.jobId],
        );
        assert.deepEqual(await readVerify(attempt), { outcome: 'superseded' });
        await admin('UPDATE cc.jobs SET generation=$2 WHERE job_id=$1', [
          job.jobId,
          generation,
        ]);
        await admin(
          "UPDATE cc.job_batches SET verify_lease_expires_at=clock_timestamp()+interval '2 seconds' WHERE job_id=$1 AND batch=$2",
          [job.jobId, batch],
        );
        const { answer } = await heldCall(
          heldConnectionRow(),
          'SELECT cc.read_job_batch_verification($1,$2,$3,$4) AS result',
          [customer, job.jobId, batch, attempt],
          () =>
            until(
              'SELECT clock_timestamp()>=verify_lease_expires_at AS lapsed FROM cc.job_batches WHERE job_id=$1 AND batch=$2',
              [job.jobId, batch],
            ),
        );
        assert.deepEqual(answer, { outcome: 'superseded' });
        attempt = randomUUID();
        assert.equal((await claimVerify(attempt)).outcome, 'claimed');
        const before = await rowState(job.jobId, batch);
        const ready = await readVerify(attempt);
        assert.equal(ready.outcome, 'ready');
        assert.ok(
          ready.envelope,
          'A ready read carries the credential envelope.',
        );
        assert.deepEqual(
          await rowState(job.jobId, batch),
          before,
          'A successful read changes no retained row.',
        );
      },
    );

    // R1c: the publish waits on the connection row before its header stamp, its publication, and its
    // entity application, and it holds no device row in that wait.
    await ruleCheck(
      'S1 a publish that waits on the connection row stamps its changes after the wait and holds no device row',
      async () => {
        await upsert([device('r1c-a')], new Date(Date.now() - 60 * 60 * 1000));
        const job = await planJob({ devices: ['r1c-a'] });
        const { batch, attemptId } = await reserveAndClaim(job.jobId);
        const since = (
          await adminRow(
            'SELECT COALESCE(max(publication_id),0) AS id FROM cc.job_publications',
          )
        ).id;
        const probe = await connect('cc-migrator', 'cc-app');
        let free = null;
        try {
          const { answer, releasedAt } = await heldCall(
            heldConnectionRow(),
            publishSql,
            await publishValues(job.jobId, batch, attemptId, [
              entity(1, 'r1c-a', new Date(), { annotatedLocation: 'Room 12' }),
            ]),
            async () => {
              // The plan and the first claim each record one publication.
              assert.equal(
                await publications(job.jobId),
                2,
                'The publish records no publication in the connection wait.',
              );
              await probe.query('BEGIN');
              free = await probe
                .query(
                  'SELECT 1 FROM cc.devices WHERE customer_id=$1 AND device_id=$2 FOR UPDATE NOWAIT',
                  [customer, 'r1c-a'],
                )
                .then(
                  () => true,
                  (error) => error.code,
                );
              await probe.query('ROLLBACK');
            },
          );
          assert.equal(
            free,
            true,
            'The device row stays free while the publish waits on the connection row.',
          );
          assert.equal(answer.outcome, 'published');
          assert.ok(
            (await jobRow(job.jobId)).changed_at >= releasedAt,
            'The publish stamps its header change after the wait.',
          );
          const rows = await admin(
            'SELECT created_at FROM cc.job_publications WHERE job_id=$1 AND publication_id>$2',
            [job.jobId, since],
          );
          assert.equal(rows.length, 1);
          assert.ok(
            rows[0].created_at >= releasedAt,
            'The publish records its publication after the wait.',
          );
          assert.equal(
            (await deviceRow('r1c-a')).annotated_location,
            'Room 12',
          );
          assert.equal((await overlay('r1c-a')).value, 'Room 12');
        } finally {
          await probe.query('ROLLBACK').catch(() => undefined);
          await probe.end();
        }
      },
    );

    // R1c: the fan-in publication precedes the entity application, so its device IDs, device row,
    // and overlay follow a wait on the overlay row. The header change and the publication stamp
    // keep the pre-wait publish clock, and nothing reads them as an order. The device row stamp and
    // the overlay stamp follow the overlay wait (eng-lead ruling, 2026-12-02).
    await ruleCheck(
      'S1 a publish that waits on the overlay row writes the device and the overlay after the wait',
      async () => {
        await upsert([device('r1c-b')], new Date(Date.now() - 60 * 60 * 1000));
        const job = await planJob({ devices: ['r1c-b'] });
        const { batch, attemptId } = await reserveAndClaim(job.jobId);
        const observedAt = new Date();
        await admin(
          `INSERT INTO cc.device_write_overlays(customer_id,device_id,field,value,observed_at,source,
            job_id,operation_number,expires_at)
          VALUES($1,'r1c-b','annotatedLocation','Earlier',clock_timestamp()-interval '1 hour',
            'write-response',$2,1,clock_timestamp()+interval '35 hours')`,
          [customer, job.jobId],
        );
        const earlier = await overlay('r1c-b');
        const { answer } = await heldCall(
          [
            'SELECT 1 FROM cc.device_write_overlays WHERE customer_id=$1 AND device_id=$2 FOR UPDATE',
            [customer, 'r1c-b'],
          ],
          publishSql,
          await publishValues(job.jobId, batch, attemptId, [
            entity(1, 'r1c-b', observedAt, { annotatedLocation: 'Room 12' }),
          ]),
          async () => {
            const [waiting, held] = await Promise.all([
              deviceRow('r1c-b'),
              overlay('r1c-b'),
            ]);
            assert.equal(waiting.annotated_location, null);
            assert.equal(waiting.annotated_location_observed_at, null);
            assert.equal(held.value, 'Earlier');
            assert.deepEqual(held.observed_at, earlier.observed_at);
            assert.deepEqual(
              (
                await adminRow(
                  'SELECT device_ids FROM cc.job_publications WHERE job_id=$1 ORDER BY publication_id DESC LIMIT 1',
                  [job.jobId],
                )
              ).device_ids,
              [],
            );
          },
        );
        assert.equal(answer.outcome, 'published');
        assert.deepEqual(answer.published, ['r1c-b']);
        const row = await deviceRow('r1c-b');
        const written = await overlay('r1c-b');
        assert.equal(row.annotated_location, 'Room 12');
        assert.equal(written.value, 'Room 12');
        assert.equal(written.job_id, job.jobId);
        assert.deepEqual(
          [row.annotated_location_observed_at, written.observed_at],
          [observedAt, observedAt],
          'The device row stamp and the overlay stamp follow the overlay wait.',
        );
        const publication = await adminRow(
          'SELECT device_ids,batch FROM cc.job_publications WHERE publication_id=$1',
          [answer.publication.publicationId],
        );
        assert.deepEqual(publication.device_ids, ['r1c-b']);
        assert.equal(publication.batch, batch);
      },
    );

    // R1d: a busy claim changes no job, batch, detail, or publication row.
    await ruleCheck('B2c item 23 a busy claim writes nothing', async () => {
      await upsert([device('r1d')], new Date(Date.now() - 60 * 60 * 1000));
      const job = await planJob({ devices: ['r1d'] });
      const { batch } = await reserveAndClaim(job.jobId);
      const before = await rowState(job.jobId, batch);
      const answer = await result(
        'SELECT cc.claim_job_batch($1,$2,$3,$4,$5) AS result',
        [customer, job.jobId, batch, randomUUID(), 'write-jobs-r1d-busy'],
      );
      assert.equal(answer.outcome, 'busy');
      assert.deepEqual(await rowState(job.jobId, batch), before);
    });

    // R1e: the returned publication element of a round and of a final publish agrees with its row.
    await ruleCheck(
      'B2c item 25 a round and a final publish return the publication element of their rows',
      async () => {
        for (const [deviceId, final, changed] of [
          ['r1e-a', false, false],
          ['r1e-b', true, true],
        ]) {
          await upsert(
            [device(deviceId)],
            new Date(Date.now() - 60 * 60 * 1000),
          );
          const job = await planJob({ devices: [deviceId] });
          const { batch, attemptId } = await reserveAndClaim(job.jobId);
          const answer = await publishBatch(
            job.jobId,
            batch,
            attemptId,
            1,
            [entity(1, deviceId, new Date(), { annotatedLocation: 'Room 12' })],
            final,
            countsOf(1),
          );
          assert.equal(answer.outcome, 'published');
          assert.equal(answer.publication.statusChanged, changed);
          await agreeElement(job.jobId, answer, deviceId);
        }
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
    // The shared credential returns to the key-unavailable state that this module found.
    if (credential?.envelope === null)
      await migrator
        .query('UPDATE cc.google_credentials SET envelope=NULL WHERE id=$1', [
          credential.id,
        ])
        .catch(() => undefined);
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
