import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// The status change check of card B4 (addendum section 5) on the surviving objects. The write
// overlay is retired, so a list observation writes the observed status and a list that carries
// the accepted status keeps it.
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
      'B4 a list sync writes the observed status and a later agreeing list keeps it',
      async () => {
        const deviceId = 'b10d-status-list';
        devices.push(deviceId);
        const lastContact = await testTime(-3600);
        await upsert(
          [{ ...device(deviceId), lastContact }],
          await testTime(-60),
        );
        // A status job wrote DISABLED. The stored overlay is retired, so no row guards the value.
        await admin(
          `UPDATE cc.devices SET status='DISABLED',status_observed_at=clock_timestamp()
            WHERE customer_id=$1 AND device_id=$2`,
          [customer, deviceId],
        );
        // The mock answers a list inside its 300 s search delay from its before image, so the old
        // status arrives here and the list observation writes it.
        await upsert(
          [{ ...device(deviceId), lastContact: await testTime(-3600) }],
          await testTime(1),
        );
        const observed = await deviceRow(deviceId);
        assert.equal(observed.status, 'ACTIVE');
        // A converging list carries the accepted value, so the status stays DISABLED.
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
