import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// The status change checks of card B4 (addendum section 5) that run on surviving objects only. The
// overlay rule needs no retired claim, settlement, or verification object: the fixture writes the
// DISABLED status and the 36-hour overlay that a pipeline publication leaves, then syncs two lists.
export async function qualifyDeviceStatusJobs({ runtime, migrator }) {
  const connection = (
    await migrator.query(
      'SELECT customer_id,generation,active FROM cc.google_connection',
    )
  ).rows[0];
  const customer = connection.customer_id;
  const generation = connection.generation;
  const wasActive = connection.active;
  const results = [];
  const failures = [];
  const jobs = [];
  const principals = [];
  const devices = [];
  const admin = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows);
  const adminRow = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows[0]);
  const result = (text, values = []) =>
    runtime.query(text, values).then((answer) => answer.rows[0].result);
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
  /** One test-clock time, relative to the clock that the later SQL calls compare as text. */
  const testTime = async (seconds) =>
    (
      await adminRow(
        `SELECT (clock_timestamp()+($1||' seconds')::interval)::text AS at`,
        [String(seconds)],
      )
    ).at;
  const device = (deviceId, extra = {}) => ({
    deviceId,
    serialNumber: `SN-${deviceId}`,
    model: 'Lenovo 100e Gen 4',
    assetTag: `HS-${deviceId}`,
    orgUnitPath: '/School A',
    lastContact: null,
    annotatedLocation: null,
    notes: null,
    status: 'ACTIVE',
    ...extra,
  });
  const upsert = (rows, at, observation = 'list') =>
    result('SELECT cc.upsert_devices($1,$2,$3,$4) AS result', [
      customer,
      JSON.stringify(rows),
      at,
      observation,
    ]);
  const deviceRow = (deviceId) =>
    adminRow(
      `SELECT status,status_observed_at FROM cc.devices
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
  let actor;
  try {
    await migrator.query('UPDATE cc.google_connection SET active=true');
    actor = randomUUID();
    principals.push(actor);
    await migrator.query(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$3)',
      [actor, 'device-status-jobs', `${randomUUID()}@example.org`],
    );

    await check(
      'B4 a list sync inside 300 s keeps DISABLED and a converging list clears the overlay',
      async () => {
        const deviceId = 'b10d-status-list';
        devices.push(deviceId);
        const lastContact = await testTime(-3600);
        await upsert(
          [{ ...device(deviceId), lastContact }],
          await testTime(-60),
        );
        // A pipeline status job published DISABLED and left its 36-hour overlay, as a batch
        // publication does. The job carries its batch count, so it is a pipeline job.
        const jobId = randomUUID();
        await admin(
          `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,requested_by,
            generation,target_count,correlation_id,batch_size,batch_count)
          VALUES($1,cc.job_display_id('STS',nextval('cc.job_number_sts')),$2,'device-status',
            'devices','running',$3,$4,1,$5,250,1)`,
          [jobId, customer, actor, generation, randomUUID()],
        );
        jobs.push(jobId);
        await admin(
          `UPDATE cc.devices SET status='DISABLED',status_observed_at=clock_timestamp()
            WHERE customer_id=$1 AND device_id=$2`,
          [customer, deviceId],
        );
        await admin(
          `INSERT INTO cc.device_write_overlays(customer_id,device_id,field,value,observed_at,
            source,job_id,operation_number,expires_at)
          VALUES($1,$2,'status','DISABLED',clock_timestamp(),'write-response',$3,1,
            clock_timestamp()+interval '36 hours')`,
          [customer, deviceId, jobId],
        );
        // The mock answers a list inside its 300 s search delay from its before image, so the old
        // status arrives here.
        await upsert(
          [{ ...device(deviceId), lastContact: await testTime(-3600) }],
          await testTime(1),
        );
        const kept = await deviceRow(deviceId);
        assert.equal(kept.status, 'DISABLED');
        assert.equal((await overlayOf(deviceId, 'status')).value, 'DISABLED');
        // A converging list carries the accepted value, so the overlay clears and the status stays.
        await upsert(
          [
            {
              ...device(deviceId, { status: 'DISABLED' }),
              lastContact: await testTime(-3600),
            },
          ],
          await testTime(2),
        );
        const converged = await deviceRow(deviceId);
        assert.equal(converged.status, 'DISABLED');
        assert.equal(await overlayOf(deviceId, 'status'), undefined);
      },
    );
  } finally {
    await migrator.query('UPDATE cc.google_connection SET active=$1', [
      wasActive,
    ]);
    await migrator.query(
      'UPDATE cc.google_connection SET generation=$2 WHERE customer_id=$1',
      [customer, generation],
    );
    for (const deviceId of devices)
      await migrator
        .query(
          'DELETE FROM cc.device_write_overlays WHERE customer_id=$1 AND device_id=$2',
          [customer, deviceId],
        )
        .catch(() => undefined);
    for (const jobId of jobs)
      await migrator
        .query('DELETE FROM cc.jobs WHERE job_id=$1', [jobId])
        .catch(() => undefined);
    for (const id of principals)
      await migrator
        .query('DELETE FROM cc.application_principals WHERE id=$1', [id])
        .catch(() => undefined);
    for (const deviceId of devices)
      await migrator
        .query('DELETE FROM cc.devices WHERE customer_id=$1 AND device_id=$2', [
          customer,
          deviceId,
        ])
        .catch(() => undefined);
  }
  if (failures.length)
    throw new Error(`Device status job checks failed: ${failures.join(' | ')}`);
  return results;
}
