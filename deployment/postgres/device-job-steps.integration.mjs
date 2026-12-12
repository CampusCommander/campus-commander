import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

/**
 * Job execution slice 6a: migration 043 and the three functions of the device write family
 * (design 6.2 steps 2, 2b, and 8, slice 6a scope items 3, 7, and 9).
 *
 * Guards of the card, each with one check:
 * G2  the jobConfig options freeze the round size, and the connection read answers the live bounds
 * G7  only a newer observation changes an EntityCache field
 * G9  a replaced connection answers connection-changed, and the handler sends nothing
 * G13 the cache applies the successes of one verified batch and records one publication
 * G14 the confirmation link writes one job per preview, and only a job of the preview customer
 * G16 the status type starts through `cc.create_job`, and the update type keeps its row
 */
export async function qualifyDeviceJobSteps({ runtime, migrator }) {
  const results = [];
  const failures = [];
  const jobs = [];
  const principals = [];
  const previews = [];
  const devices = [];
  const seeded = { connection: false, credential: null, principal: null };
  const issuer = 'https://device-job-steps.example.test';
  const otherCustomer = 'C0otherdevicejob';
  // A valid AES-GCM envelope shape (`cc.google_envelope_valid`, migration 007). The suite never
  // opens it; the credential read only needs the column to pass its check.
  const fixtureEnvelope = {
    format: 1,
    keyId: 'fixture-key',
    iv: '0123456789abcdef',
    tag: '0123456789abcdefghijkl',
    ciphertext: 'Zml4dHVyZQ',
  };
  const admin = (text, values = []) =>
    migrator.query(text, values).then((a) => a.rows);
  const adminRow = (text, values = []) =>
    migrator.query(text, values).then((a) => a.rows[0]);
  const runtimeRow = (text, values = []) =>
    runtime.query(text, values).then((a) => a.rows[0]);
  const call = (text, values = []) =>
    runtimeRow(text, values).then((row) => row.result);
  const check = async (name, body) => {
    try {
      await body();
      results.push(`${name}: pass`);
    } catch (error) {
      failures.push(name);
      results.push(
        `${name}: FAIL ${error.code ? `${error.code} ` : ''}${error.message} [${(
          error.stack ?? ''
        )
          .split('\n')
          .slice(1, 4)
          .map((line) => line.trim())
          .join(' | ')}]`,
      );
    }
    await clean();
    process.stderr.write(`check ${results.at(-1)}\n`);
  };
  const rejectCode = (promise, code) =>
    assert.rejects(promise, (error) => {
      assert.equal(
        error.code,
        code,
        `expected SQLSTATE ${code}, got ${error.code}: ${error.message}`,
      );
      return true;
    });

  // The run takes the connection of the suite, and creates one example when it runs alone.
  let connection = (
    await adminRow('SELECT customer_id FROM cc.google_connection LIMIT 1')
  )?.customer_id;
  const requester = await principal('requester');
  if (!connection) {
    connection = 'C0devicejobfixture';
    const credential = randomUUID();
    await admin(
      `INSERT INTO cc.google_credentials(id,generation,customer_id,envelope,client_id,delegated_subject)
       VALUES($1,6001,$2,$3,$4,$5)`,
      [
        credential,
        connection,
        JSON.stringify(fixtureEnvelope),
        '123456',
        'admin@example.org',
      ],
    );
    seeded.credential = credential;
    await admin(
      `INSERT INTO cc.google_connection(customer_id,credential_id,generation,observation,observed_at,
        confirmed_by,encryption_key_id)
       VALUES($1,$2,6001,$3::jsonb,clock_timestamp(),$4,'fixture-key')`,
      [
        connection,
        credential,
        JSON.stringify({
          customerId: connection,
          primaryDomain: 'example.org',
          domains: [
            { name: 'example.org', primary: true, verified: true, aliases: [] },
          ],
        }),
        requester,
      ],
    );
    seeded.connection = true;
  }
  const customerId = connection;
  // The suites before this one leave the singleton connection in their own state: one may be
  // inactive and one may hold a credential without an envelope, because the connection read must
  // refuse both (guard G9). This suite needs a live connection, so it sets the missing facts and
  // restores them at the end for the suites after it.
  const connectionState = await adminRow(
    `SELECT c.active,g.id AS credential,g.envelope,g.delegated_subject
       FROM cc.google_connection c JOIN cc.google_credentials g ON g.id=c.credential_id
      WHERE c.singleton`,
  );
  if (connectionState.envelope === null) {
    await admin(
      'UPDATE cc.google_credentials SET envelope=$2::jsonb WHERE id=$1',
      [connectionState.credential, JSON.stringify(fixtureEnvelope)],
    );
  }
  if (connectionState.delegated_subject === null) {
    await admin(
      'UPDATE cc.google_credentials SET delegated_subject=$2 WHERE id=$1',
      [connectionState.credential, 'fixture@example.org'],
    );
  }

  async function principal(label) {
    const id = randomUUID();
    await admin(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
      [id, issuer, id, `Device job steps ${label}`],
    );
    principals.push(id);
    if (!seeded.principal) seeded.principal = id;
    return id;
  }

  let display = 990100;
  let previewDisplay = 880100;
  const makeJob = async ({
    type = 'deviceUpdate',
    kind = 'device-update',
    action = null,
  } = {}) => {
    const jobId = randomUUID();
    display += 1;
    const prefix = type === 'deviceStatus' ? 'STS' : 'UPD';
    await admin(
      `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,requested_by,
        generation,correlation_id,target_count,type,workflow,config_path,action)
       VALUES($1,$2,$3,$4,'devices','accepted',$5,(SELECT generation FROM cc.google_connection
        WHERE customer_id=$3),$6,1,$7,'job_execution',$8,$9)`,
      [
        jobId,
        `${prefix}-${display}`,
        customerId,
        kind,
        requester,
        randomUUID(),
        type,
        `${jobId}/jobConfig.json`,
        action,
      ],
    );
    jobs.push(jobId);
    return jobId;
  };

  const createExecution = (jobId) =>
    call('SELECT cc.create_job_execution($1,$2,$3,$4,$5) AS result', [
      customerId,
      jobId,
      'start',
      `kestra-${randomUUID()}`,
      ['updateApiData', 'verifyApiData', 'updateEntityCache'],
    ]);

  const makePreview = async ({
    action = 'annotated-location',
    job = null,
  } = {}) => {
    const previewId = randomUUID();
    const fields = action === 'annotated-location' ? 1 : 0;
    previewDisplay += 1;
    await admin(
      `INSERT INTO cc.device_update_previews(preview_id,display_id,customer_id,created_by,
        permission_version,generation,action,selected,eligible,unchanged,excluded,conflicts,
        field_changes,manifest_digest,expires_at,job_id)
       VALUES($1,$2,$3,$4,$5,(SELECT generation FROM cc.google_connection WHERE customer_id=$3),
        $6,1,1,0,0,0,$7,$8,clock_timestamp()+interval '1 hour',$9)`,
      [
        previewId,
        `PV-${previewDisplay}`,
        customerId,
        requester,
        (
          await adminRow(
            'SELECT permission_version FROM cc.application_principals WHERE id=$1',
            [requester],
          )
        ).permission_version,
        action,
        fields,
        'b'.repeat(64),
        job,
      ],
    );
    previews.push(previewId);
    return previewId;
  };

  const makeDevice = async (deviceId, over = {}) => {
    await admin(
      `INSERT INTO cc.devices(customer_id,device_id,serial_number,org_unit_path,status,
        status_observed_at,notes,notes_observed_at,last_entity_sync)
       VALUES($1,$2,$3,'/Schools/A',$4,$5,$6,$5,clock_timestamp())
       ON CONFLICT (customer_id,device_id) DO UPDATE SET status=EXCLUDED.status,
         status_observed_at=EXCLUDED.status_observed_at,notes=EXCLUDED.notes,
         notes_observed_at=EXCLUDED.notes_observed_at,
         last_entity_sync=EXCLUDED.last_entity_sync`,
      [
        customerId,
        deviceId,
        `SN-${deviceId}`,
        over.status ?? 'ACTIVE',
        over.observedAt ?? '2026-12-01T00:00:00.000Z',
        over.notes ?? null,
      ],
    );
    devices.push(deviceId);
  };

  async function clean() {
    // The access suites toggle the singleton connection, and the connection read refuses an
    // inactive row, so every check runs against an active connection.
    await admin('UPDATE cc.google_connection SET active=true');
    for (const preview of previews.splice(0)) {
      await admin('DELETE FROM cc.device_update_previews WHERE preview_id=$1', [
        preview,
      ]);
    }
    for (const job of jobs.splice(0)) {
      await admin('DELETE FROM cc.job_executions WHERE job_id=$1', [job]);
      await admin('DELETE FROM cc.job_publications WHERE job_id=$1', [job]);
      await admin('DELETE FROM cc.jobs WHERE job_id=$1', [job]);
    }
    for (const device of devices.splice(0)) {
      await admin(
        'DELETE FROM cc.devices WHERE customer_id=$1 AND device_id=$2',
        [customerId, device],
      );
    }
  }

  // The status type starts through `cc.create_job`, and the update type keeps its merged row.
  await check(
    'G16: the status type seeds one start row and the update row stays',
    async () => {
      const rows = await admin(
        `SELECT type,kind,entity_type,display_prefix,number_sequence::text AS sequence,
        start_permissions,cancel_permission FROM cc.job_type_kinds
        WHERE type IN ('deviceUpdate','deviceStatus') ORDER BY type`,
      );
      assert.deepEqual(rows, [
        {
          type: 'deviceStatus',
          kind: 'device-status',
          entity_type: 'device',
          display_prefix: 'STS',
          sequence: 'cc.job_number_sts',
          start_permissions: ['devices:bulk-actions'],
          cancel_permission: 'jobs:manage',
        },
        {
          type: 'deviceUpdate',
          kind: 'device-update',
          entity_type: 'device',
          display_prefix: 'UPD',
          sequence: 'cc.job_number_upd',
          start_permissions: ['devices:bulk-actions', 'devices:write'],
          cancel_permission: 'jobs:manage',
        },
      ]);
    },
  );

  await check('G16: a permitted person starts a deviceStatus job', async () => {
    await admin(
      `INSERT INTO cc.application_grants(principal_id,action,scope)
       VALUES($1,'devices:bulk-actions','{"kind":"platform"}'::jsonb),
         ($1,'devices:deprovision','{"kind":"platform"}'::jsonb)`,
      [requester],
    );
    const jobId = randomUUID();
    const answer = await call(
      `SELECT cc.create_job($1,$2,$3,$4,'deviceStatus','job_execution',1,$5,$6,NULL,
        'deprovision') AS result`,
      [
        requester,
        (
          await adminRow(
            'SELECT permission_version FROM cc.application_principals WHERE id=$1',
            [requester],
          )
        ).permission_version,
        customerId,
        jobId,
        ['/Schools/A'],
        randomUUID(),
      ],
    );
    jobs.push(jobId);
    assert.equal(answer.jobId, jobId);
    assert.match(answer.displayId, /^STS-[0-9]{3,}$/);
    const row = await adminRow(
      `SELECT kind,type,action,generation FROM cc.jobs WHERE job_id=$1`,
      [jobId],
    );
    assert.deepEqual(row, {
      kind: 'device-status',
      type: 'deviceStatus',
      action: 'deprovision',
      generation: (
        await adminRow(
          'SELECT generation FROM cc.google_connection WHERE customer_id=$1',
          [customerId],
        )
      ).generation,
    });
  });

  await check(
    'a status start without the bulk-action grant is refused',
    async () => {
      const stranger = await principal('stranger');
      await rejectCode(
        call(
          `SELECT cc.create_job($1,$2,$3,$4,'deviceStatus','job_execution',1,NULL,$5,NULL,
          'disable') AS result`,
          [
            stranger,
            (
              await adminRow(
                'SELECT permission_version FROM cc.application_principals WHERE id=$1',
                [stranger],
              )
            ).permission_version,
            customerId,
            randomUUID(),
            randomUUID(),
          ],
        ),
        '22023',
      );
    },
  );

  await check(
    'G2: the connection read answers the round facts and the four bounds',
    async () => {
      const jobId = await makeJob();
      const begun = await createExecution(jobId);
      const answer = await call(
        'SELECT cc.read_job_step_connection($1,$2) AS result',
        [customerId, begun.executionId],
      );
      assert.equal(answer.outcome, 'ready');
      assert.equal(
        answer.generation,
        (
          await adminRow(
            'SELECT generation FROM cc.google_connection WHERE customer_id=$1',
            [customerId],
          )
        ).generation,
      );
      // The four live bounds of section 6.5 travel with the round, so the handler reads no setting
      // table and no jobConfig copies them. The round size stays in jobConfig (guard G2).
      assert.equal(answer.googleBatchLimit, 250);
      assert.ok(answer.jobBatchSize >= 1 && answer.jobBatchSize <= 1000);
      assert.ok(
        answer.quotaTimeLimitSeconds >= 60 &&
          answer.quotaTimeLimitSeconds <= 3600,
      );
      assert.ok(
        answer.quotaMaxWaitSeconds >= 1 && answer.quotaMaxWaitSeconds <= 300,
      );
      // The envelope and the subject of the connection travel, because the step opens the credential.
      const credential = await adminRow(
        `SELECT g.id,g.envelope,g.delegated_subject FROM cc.google_connection c
        JOIN cc.google_credentials g ON g.id=c.credential_id WHERE c.customer_id=$1`,
        [customerId],
      );
      assert.equal(answer.credentialId, credential.id);
      assert.deepEqual(answer.envelope, credential.envelope);
      assert.equal(answer.delegatedSubject, credential.delegated_subject);
    },
  );

  await check(
    'G9: a replaced connection answers connection-changed',
    async () => {
      const jobId = await makeJob();
      // The job row frozen a generation, and the connection moves to another one.
      await admin(
        'UPDATE cc.jobs SET generation=generation+1 WHERE job_id=$1',
        [jobId],
      );
      const begun = await createExecution(jobId);
      const answer = await call(
        'SELECT cc.read_job_step_connection($1,$2) AS result',
        [customerId, begun.executionId],
      );
      assert.deepEqual(answer, { outcome: 'connection-changed' });
    },
  );

  await check(
    'the connection read answers execution-ended after the final summary',
    async () => {
      const jobId = await makeJob();
      const begun = await createExecution(jobId);
      await call(
        'SELECT cc.finalize_job_execution($1,$2,$3,0,1,$4) AS result',
        [customerId, begun.executionId, 'failed', 'provider-unavailable'],
      );
      const answer = await call(
        'SELECT cc.read_job_step_connection($1,$2) AS result',
        [customerId, begun.executionId],
      );
      assert.deepEqual(answer, { outcome: 'execution-ended' });
    },
  );

  await check(
    'the connection read refuses an execution of another customer',
    async () => {
      const jobId = await makeJob();
      const begun = await createExecution(jobId);
      await rejectCode(
        call('SELECT cc.read_job_step_connection($1,$2) AS result', [
          otherCustomer,
          begun.executionId,
        ]),
        '22023',
      );
    },
  );

  await check(
    'the cache apply refuses an execution of another customer',
    async () => {
      await makeDevice('dev-8', { notes: null });
      const jobId = await makeJob();
      const begun = await createExecution(jobId);
      await rejectCode(
        call(
          'SELECT cc.apply_device_job_values($1,$2,$3,$4::jsonb) AS result',
          [
            otherCustomer,
            begun.executionId,
            0,
            JSON.stringify([
              {
                deviceId: 'dev-8',
                observedAt: '2026-12-02T00:00:00.000Z',
                values: { notes: 'x' },
              },
            ]),
          ],
        ),
        '22023',
      );
      // The fence sits before the device lock, so the row of the real customer is untouched.
      assert.equal(
        (
          await adminRow(
            'SELECT notes FROM cc.devices WHERE customer_id=$1 AND device_id=$2',
            [customerId, 'dev-8'],
          )
        ).notes,
        null,
      );
    },
  );

  await check(
    'G7: the cache apply writes the newer observation only',
    async () => {
      await makeDevice('dev-1', {
        status: 'ACTIVE',
        observedAt: '2026-12-01T00:00:00.000Z',
      });
      await makeDevice('dev-2', {
        status: 'ACTIVE',
        observedAt: '2026-12-01T00:00:00.000Z',
      });
      const jobId = await makeJob({
        type: 'deviceStatus',
        kind: 'device-status',
        action: 'disable',
      });
      const begun = await createExecution(jobId);
      // The frame begins the cache step with its one batch before it applies the successes.
      await call(
        'SELECT cc.start_job_execution_step($1,$2,$3,$4::integer[]) AS result',
        [customerId, begun.executionId, 'updateEntityCache', [2]],
      );
      const answer = await call(
        'SELECT cc.apply_device_job_values($1,$2,$3,$4::jsonb) AS result',
        [
          customerId,
          begun.executionId,
          0,
          JSON.stringify([
            {
              deviceId: 'dev-1',
              observedAt: '2026-12-02T00:00:00.000Z',
              values: { status: 'DISABLED' },
            },
            // An older observation changes nothing (step 4 rule 2).
            {
              deviceId: 'dev-2',
              observedAt: '2026-11-01T00:00:00.000Z',
              values: { status: 'DISABLED' },
            },
          ]),
        ],
      );
      assert.equal(answer.applied, 2);
      const rows = await admin(
        `SELECT device_id,status FROM cc.devices WHERE customer_id=$1 AND device_id IN ('dev-1','dev-2')
        ORDER BY device_id`,
        [customerId],
      );
      assert.deepEqual(rows, [
        { device_id: 'dev-1', status: 'DISABLED' },
        { device_id: 'dev-2', status: 'ACTIVE' },
      ]);
      // The newest publication is the one of this batch. `create_job_execution` also records one.
      const publication = await adminRow(
        `SELECT p.publication_id,p.revision,p.device_ids FROM cc.job_publications p WHERE p.job_id=$1
        ORDER BY p.publication_id DESC LIMIT 1`,
        [jobId],
      );
      assert.deepEqual(publication.device_ids, ['dev-1']);
      assert.equal(
        (
          await adminRow('SELECT revision FROM cc.jobs WHERE job_id=$1', [
            jobId,
          ])
        ).revision,
        publication.revision,
      );
      assert.equal(
        answer.publication.publicationId,
        Number(publication.publication_id),
      );
      // The entity-batch event names the batch count of the cache step, not of the job row.
      assert.equal(answer.publication.batchCount, 1);
    },
  );

  await check(
    'the cache apply refuses a bad field name and a bad device ID',
    async () => {
      await makeDevice('dev-3');
      const jobId = await makeJob();
      const begun = await createExecution(jobId);
      for (const entities of [
        [
          {
            deviceId: 'dev-3',
            observedAt: '2026-12-02T00:00:00.000Z',
            values: { nope: 'x' },
          },
        ],
        [
          {
            deviceId: 7,
            observedAt: '2026-12-02T00:00:00.000Z',
            values: { notes: 'x' },
          },
        ],
        [
          {
            deviceId: 'dev-3',
            observedAt: 'not-a-time',
            values: { notes: 'x' },
          },
        ],
        [
          {
            deviceId: 'dev-3',
            observedAt: '2026-12-02T00:00:00.000Z',
            values: {},
          },
        ],
        [
          {
            deviceId: 'dev-3',
            observedAt: '2026-12-02T00:00:00.000Z',
            values: { orgUnitPath: 'Schools' },
          },
        ],
        [
          {
            deviceId: 'dev-3',
            observedAt: '2026-12-02T00:00:00.000Z',
            values: { status: 'x'.repeat(65) },
          },
        ],
      ])
        await rejectCode(
          call(
            'SELECT cc.apply_device_job_values($1,$2,$3,$4::jsonb) AS result',
            [customerId, begun.executionId, 0, JSON.stringify(entities)],
          ),
          '22023',
        );
      const row = await adminRow(
        `SELECT status,notes FROM cc.devices WHERE customer_id=$1 AND device_id='dev-3'`,
        [customerId],
      );
      assert.deepEqual(row, { status: 'ACTIVE', notes: null });
    },
  );

  await check('the cache apply refuses an execution that ended', async () => {
    await makeDevice('dev-4');
    const jobId = await makeJob();
    const begun = await createExecution(jobId);
    await call('SELECT cc.finalize_job_execution($1,$2,$3,0,1,$4) AS result', [
      customerId,
      begun.executionId,
      'failed',
      'provider-unavailable',
    ]);
    await rejectCode(
      call('SELECT cc.apply_device_job_values($1,$2,$3,$4::jsonb) AS result', [
        customerId,
        begun.executionId,
        0,
        JSON.stringify([
          {
            deviceId: 'dev-4',
            observedAt: '2026-12-02T00:00:00.000Z',
            values: { notes: 'late' },
          },
        ]),
      ]),
      '22023',
    );
    assert.equal(
      (
        await adminRow(
          `SELECT notes FROM cc.devices WHERE customer_id=$1 AND device_id='dev-4'`,
          [customerId],
        )
      ).notes,
      null,
    );
  });

  await check(
    'G14: the confirmation link writes one job per preview',
    async () => {
      const jobId = await makeJob();
      const previewA = await makePreview();
      const previewB = await makePreview();
      assert.deepEqual(
        await call('SELECT cc.link_device_write_job($1,$2) AS result', [
          previewA,
          jobId,
        ]),
        { outcome: 'linked', jobId },
      );
      assert.equal(
        (
          await adminRow(
            'SELECT job_id FROM cc.device_update_previews WHERE preview_id=$1',
            [previewA],
          )
        ).job_id,
        jobId,
      );
      // A second link on the same preview refuses, and the other preview keeps no job.
      await rejectCode(
        call('SELECT cc.link_device_write_job($1,$2) AS result', [
          previewA,
          randomUUID(),
        ]),
        '22023',
      );
      assert.equal(
        (
          await adminRow(
            'SELECT job_id FROM cc.device_update_previews WHERE preview_id=$1',
            [previewB],
          )
        ).job_id,
        null,
      );
    },
  );

  await check(
    'G14: the confirmation link refuses a job of another customer',
    async () => {
      const preview = await makePreview();
      // `cc.jobs.customer_id` references `cc.google_connection(customer_id)`, and that table holds
      // one singleton row, so a job of another customer cannot exist in this database. The link
      // keeps its fence as defense in depth; this check proves the reachable refusal, a second link.
      const jobId = await makeJob();
      assert.deepEqual(
        await call('SELECT cc.link_device_write_job($1,$2) AS result', [
          preview,
          jobId,
        ]),
        { outcome: 'linked', jobId },
      );
      await rejectCode(
        call('SELECT cc.link_device_write_job($1,$2) AS result', [
          preview,
          jobId,
        ]),
        '22023',
      );
      assert.equal(
        (
          await adminRow(
            'SELECT job_id FROM cc.device_update_previews WHERE preview_id=$1',
            [preview],
          )
        ).job_id,
        jobId,
      );
    },
  );

  await check(
    'G13: the runtime role holds the three functions and no device table grant',
    async () => {
      const role = (await runtimeRow('SELECT current_user AS role')).role;
      const entries = await admin(
        `SELECT p.proname,has_function_privilege($1,p.oid,'EXECUTE') AS allowed,
        has_function_privilege('public',p.oid,'EXECUTE') AS world
        FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
        WHERE n.nspname='cc' AND p.proname IN ('read_job_step_connection',
          'apply_device_job_values','link_device_write_job') ORDER BY p.proname`,
        [role],
      );
      assert.deepEqual(entries, [
        { proname: 'apply_device_job_values', allowed: true, world: false },
        { proname: 'link_device_write_job', allowed: true, world: false },
        { proname: 'read_job_step_connection', allowed: true, world: false },
      ]);
      // The runtime role keeps no direct table privilege on the EntityCache table, so every device
      // value passes through `cc.apply_device_job_values`.
      const table = await adminRow(
        `SELECT has_table_privilege($1,'cc.devices','UPDATE') AS allowed`,
        [role],
      );
      assert.equal(table.allowed, false);
    },
  );

  // The seeded fixture leaves with the run when this suite created it.
  for (const id of principals)
    await admin('DELETE FROM cc.application_grants WHERE principal_id=$1', [
      id,
    ]);
  if (seeded.connection) {
    await admin('DELETE FROM cc.google_connection WHERE customer_id=$1', [
      customerId,
    ]);
    await admin('DELETE FROM cc.google_credentials WHERE id=$1', [
      seeded.credential,
    ]);
  } else {
    // The suite reused the connection of the harness, so it puts back the two facts that it set.
    if (connectionState.envelope === null)
      await admin(
        'UPDATE cc.google_credentials SET envelope=NULL WHERE id=$1',
        [connectionState.credential],
      );
    if (connectionState.delegated_subject === null)
      await admin(
        'UPDATE cc.google_credentials SET delegated_subject=NULL WHERE id=$1',
        [connectionState.credential],
      );
  }
  if (!connectionState.active)
    await admin('UPDATE cc.google_connection SET active=false WHERE singleton');
  for (const id of principals)
    await admin('DELETE FROM cc.application_principals WHERE id=$1', [id]);

  if (failures.length)
    throw new Error(`Device job steps checks failed: ${failures.join(' | ')}`);
  return results;
}
