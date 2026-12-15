import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { deviceObservation } from '../../libs/google-connection/src/lib/devices.ts';

export async function qualifyDeviceInventory({ runtime, migrator, issuer }) {
  const connection = (
    await migrator.query('SELECT * FROM cc.google_connection')
  ).rows[0];
  const customer = connection.customer_id;
  const wasActive = connection.active;
  await migrator.query('UPDATE cc.google_connection SET active=true');
  const reader = randomUUID();
  const outsider = randomUUID();
  const otherReader = randomUUID();
  try {
    for (const id of [reader, outsider, otherReader])
      await migrator.query(
        'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$3)',
        [id, issuer, id],
      );
    for (const id of [reader, otherReader])
      await migrator.query(
        'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
        [
          id,
          'devices:read',
          JSON.stringify({ kind: 'district', customerId: customer }),
        ],
      );
    const result = (sql, values) =>
      runtime.query(sql, values).then((r) => r.rows[0].result);
    const role = (await runtime.query('SELECT current_user AS name')).rows[0]
      .name;
    const results = [];
    const failures = [];
    // Every rewritten check reports its own name, so a failing-first run names each one.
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
    const read = (who = reader) =>
      result('SELECT cc.read_device_sync($1,1) AS result', [who]);
    // to_jsonb reads a missing version column as null, so this helper also runs on the parent revision.
    const versions = async (deviceId) => {
      const row = (
        await migrator.query(
          `SELECT to_jsonb(d)->>'record_version' AS record_version,
                  to_jsonb(s)->>'telemetry_version' AS telemetry_version
             FROM cc.devices d LEFT JOIN cc.device_sync_state s ON s.customer_id=d.customer_id
            WHERE d.customer_id=$1 AND d.device_id=$2`,
          [customer, deviceId],
        )
      ).rows[0];
      const number = (value) =>
        value === null || value === undefined ? null : Number(value);
      return row
        ? {
            record: number(row.record_version),
            telemetry: number(row.telemetry_version),
          }
        : null;
    };
    const elementVersion = async (deviceId) => {
      const current = await versions(deviceId);
      return current && current.record !== null && current.telemetry !== null
        ? current.record + current.telemetry
        : null;
    };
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
    const rows = async () =>
      (
        await runtime.query(
          'SELECT device_id,model,last_entity_sync,removed_at,battery_status FROM cc.devices WHERE customer_id=$1 ORDER BY device_id',
          [customer],
        )
      ).rows;
    const detail = (code) => (error) => error.detail === code;
    const now = async () =>
      (await migrator.query('SELECT clock_timestamp()::text AS now')).rows[0]
        .now;
    const completedExecution = async (jobId) => {
      const executionId = randomUUID();
      await migrator.query(
        `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,
           status,folder_path,started_at,finished_at)
         VALUES($1,$2,1,'start',$3,'completed',$4,clock_timestamp(),clock_timestamp())`,
        [
          executionId,
          jobId,
          `kestra-${executionId}`,
          `${jobId}/${executionId}`,
        ],
      );
    };
    const fullSync = async (
      devices,
      failure = null,
      telemetryFailure = null,
      principal = reader,
    ) => {
      const jobId = randomUUID();
      await result(
        'SELECT cc.create_full_sync_job($1,$2,$3,$4,$5,$6,$7,$8) AS result',
        [
          principal,
          1,
          customer,
          jobId,
          'deviceFullSync',
          'job_execution',
          randomUUID(),
          null,
        ],
      );
      let removed = [];
      if (failure === null) {
        const at = await now();
        if (devices.length)
          await result('SELECT cc.upsert_devices($1,$2,$3,$4) AS result', [
            customer,
            JSON.stringify(devices),
            at,
            'list',
          ]);
        const listed = devices.map((item) => item.deviceId);
        const pageIds = await result(
          'SELECT cc.page_cached_entity_ids($1,$2,$3,$4,$5) AS result',
          [customer, 'device', at, '', 1000],
        );
        const absent = pageIds.filter((id) => !listed.includes(id));
        if (absent.length)
          removed = await result(
            'SELECT cc.soft_delete_devices($1,$2,$3) AS result',
            [customer, JSON.stringify(absent), at],
          );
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
             status,folder_path,started_at,finished_at,failure,failure_count)
           VALUES($1,$2,1,'start',$3,'failed',$4,clock_timestamp(),clock_timestamp(),$5,1)`,
          [
            executionId,
            jobId,
            `kestra-${executionId}`,
            `${jobId}/${executionId}`,
            failure,
          ],
        );
      }
      const projection = await read();
      return { ...projection, removed };
    };

    assert.equal((await read()).status, 'never');
    await assert.rejects(read(outsider), (error) => error.code === '42501');

    await check(
      'a running device full sync answers running with no failure',
      async () => {
        const jobId = randomUUID();
        await result(
          'SELECT cc.create_full_sync_job($1,$2,$3,$4,$5,$6,$7,$8) AS result',
          [
            reader,
            1,
            customer,
            jobId,
            'deviceFullSync',
            'job_execution',
            randomUUID(),
            null,
          ],
        );
        const executionId = randomUUID();
        await migrator.query(
          `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,
             status,folder_path,started_at)
           VALUES($1,$2,1,'start',$3,'running',$4,clock_timestamp())`,
          [
            executionId,
            jobId,
            `kestra-${executionId}`,
            `${jobId}/${executionId}`,
          ],
        );
        const running = await read();
        assert.equal(running.status, 'running', JSON.stringify(running));
        assert.equal(running.failure, null, JSON.stringify(running));
        await migrator.query('DELETE FROM cc.jobs WHERE job_id=$1', [jobId]);
      },
    );

    // Full sync: upsert, battery, publication.
    const ready = await fullSync([
      device('d1'),
      device('d2'),
      device('d2', { model: 'HP' }),
    ]);
    assert.equal(ready.status, 'ready');
    assert.equal(ready.deviceCount, 2);
    assert.equal(ready.stale, false);
    assert.equal(
      await result('SELECT cc.upsert_device_batteries($1,$2) AS result', [
        customer,
        JSON.stringify([
          {
            deviceId: 'd1',
            battery: {
              status: 'reported',
              health: 'replace-soon',
              capacityPercent: 78,
              reportedAt: '2026-10-05T13:50:00.000Z',
            },
            reports: [
              {
                reportedAt: '2026-10-05T13:50:00.000Z',
                health: 'replace-soon',
                capacityPercent: 78,
              },
            ],
          },
        ]),
      ]),
      1,
      'The last page entry for a device wins and the count is distinct devices.',
    );
    let current = await rows();
    assert.deepEqual(
      current.map((row) => [
        row.device_id,
        row.model,
        row.battery_status,
        row.removed_at,
      ]),
      [
        ['d1', 'Lenovo 100e Gen 4', 'reported', null],
        ['d2', 'HP', 'no-report', null],
      ],
    );
    assert.ok(current.every((row) => row.last_entity_sync instanceof Date));

    // A full sync without d2 soft-deletes d2 and keeps its row.
    const second = await fullSync([device('d1'), device('d3')]);
    assert.equal(second.deviceCount, 2);
    current = await rows();
    assert.deepEqual(
      current.map((row) => [row.device_id, row.removed_at !== null]),
      [
        ['d1', false],
        ['d2', true],
        ['d3', false],
      ],
    );
    assert.deepEqual(
      second.removed,
      ['d2'],
      'The last full sync names the devices it removed.',
    );
    const again = await fullSync([device('d1'), device('d3')]);
    assert.deepEqual(
      again.removed,
      ['d2'],
      'A repeated full sync names the absence it confirms again and moves the tombstone.',
    );

    // A failed full sync removes nothing and keeps the publication.
    const failed = await fullSync([device('d1')], 'provider-unavailable');
    assert.equal(failed.status, 'failed');
    assert.equal(failed.stale, true);
    assert.equal(failed.deviceCount, 2);
    assert.deepEqual(
      (await rows()).map((row) => row.removed_at !== null),
      [false, true, false],
    );

    // Entity sync job: upsert with an explicit read time and soft delete.
    const syncedAt = new Date(Date.now() + 60_000).toISOString();
    const olderAt = new Date(Date.now() - 60_000).toISOString();
    assert.equal(
      await result('SELECT cc.upsert_devices($1,$2,$3) AS result', [
        customer,
        JSON.stringify([device('d2', { model: 'Acer' })]),
        syncedAt,
      ]),
      1,
    );
    const d2 = (await rows()).find((row) => row.device_id === 'd2');
    assert.equal(d2.removed_at, null, 'An upsert clears removed_at.');
    assert.equal(d2.last_entity_sync.toISOString(), syncedAt);
    assert.equal(
      await result('SELECT cc.upsert_devices($1,$2,$3) AS result', [
        customer,
        JSON.stringify([device('d2', { model: 'Older' })]),
        olderAt,
      ]),
      0,
      'An older read cannot overwrite a newer row.',
    );
    assert.equal(
      (await rows()).find((row) => row.device_id === 'd2').model,
      'Acer',
    );
    assert.deepEqual(
      await result('SELECT cc.soft_delete_devices($1,$2,$3) AS result', [
        customer,
        JSON.stringify(['d3', 'missing']),
        new Date().toISOString(),
      ]),
      ['d3'],
      'The answer names the devices this observation holds removed.',
    );
    const elementRecord = (element) =>
      element && typeof element === 'object' && 'record' in element
        ? element.record
        : element;
    const records = await result(
      'SELECT cc.read_device_records($1,$2) AS result',
      [customer, JSON.stringify(['d1', 'd2', 'd3'])],
    );
    assert.deepEqual(
      records.map((entry) => elementRecord(entry)?.deviceId),
      ['d1', 'd2'],
      'Removed devices stay out of records.',
    );
    assert.equal(elementRecord(records[1])?.model, 'Acer');
    assert.equal(elementRecord(records[1])?.battery.status, 'no-report');
    assert.equal(typeof elementRecord(records[1])?.lastEntitySync, 'string');
    const page = await result(
      'SELECT cc.page_device_records($1,$2,$3) AS result',
      [customer, '', 1],
    );
    assert.deepEqual(
      page.map((entry) => elementRecord(entry)?.deviceId),
      ['d1'],
    );
    assert.deepEqual(
      (
        await result('SELECT cc.page_device_records($1,$2,$3) AS result', [
          customer,
          'd1',
          10,
        ])
      ).map((entry) => elementRecord(entry)?.deviceId),
      ['d2'],
    );

    // P3: the entry versions of section 1.8 and the versioned elements of section 5.11.
    await check(
      'each device writer raises record_version by one and an unchanged update keeps it',
      async () => {
        const id = 'p3ver-a';
        const unchanged = device(id);
        const upsert = (entry, at) =>
          result('SELECT cc.upsert_devices($1,$2,$3,$4) AS result', [
            customer,
            JSON.stringify([entry]),
            at,
            'list',
          ]);
        await upsert(unchanged, '2026-10-01T10:00:00.000Z');
        const first = (await versions(id)).record;
        assert.ok(
          Number.isInteger(first),
          'The record_version column exists after an upsert.',
        );
        await upsert(unchanged, '2026-10-01T10:00:00.000Z');
        assert.equal(
          (await versions(id)).record,
          first,
          'An update without a change keeps the version.',
        );
        await upsert(
          { ...unchanged, serialNumber: 'SN-changed' },
          '2026-10-01T11:00:00.000Z',
        );
        assert.equal((await versions(id)).record, first + 1);
        await result('SELECT cc.soft_delete_devices($1,$2,$3) AS result', [
          customer,
          JSON.stringify([id]),
          '2026-10-01T12:00:00.000Z',
        ]);
        assert.equal((await versions(id)).record, first + 2);
        const removed = await result(
          'SELECT cc.read_device_records($1,$2) AS result',
          [customer, JSON.stringify([id])],
        );
        assert.deepEqual(removed, [], 'A removed device is not an entry.');
      },
    );

    await check(
      'read and page return present entries with the sum of both versions',
      async () => {
        const present = 'p3read-a';
        const removed = 'p3read-b';
        await result('SELECT cc.upsert_devices($1,$2,$3,$4) AS result', [
          customer,
          JSON.stringify([device(present), device(removed)]),
          '2026-10-02T10:00:00.000Z',
          'list',
        ]);
        await result('SELECT cc.soft_delete_devices($1,$2,$3) AS result', [
          customer,
          JSON.stringify([removed]),
          '2026-10-02T11:00:00.000Z',
        ]);
        const records = await result(
          'SELECT cc.read_device_records($1,$2) AS result',
          [customer, JSON.stringify([present, removed])],
        );
        assert.equal(records.length, 1);
        assert.equal(
          records[0].record?.deviceId,
          present,
          'The read returns an entry with its record.',
        );
        assert.equal('removedAt' in records[0].record, false);
        assert.equal(records[0].version, await elementVersion(present));
        const page = await result(
          'SELECT cc.page_device_records($1,$2,$3) AS result',
          [customer, 'p3read-', 1000],
        );
        assert.deepEqual(
          page.map((entry) => entry.record?.deviceId),
          [present],
          'The page returns an entry with its record.',
        );
        assert.equal(page[0].version, await elementVersion(present));
      },
    );

    await check(
      'a telemetry failure raises telemetry_version and a new requester keeps it',
      async () => {
        const id = 'p3tel-a';
        const sync = async (who, telemetry) =>
          fullSync([device(id)], null, telemetry, who);
        await sync(reader, null);
        const before = (await versions(id)).telemetry;
        assert.ok(
          Number.isInteger(before),
          'The telemetry_version column exists after a finish.',
        );
        await sync(reader, 'quota');
        const afterClear = (await versions(id)).telemetry;
        assert.equal(afterClear, before + 1);
        const entry = await result(
          'SELECT cc.read_device_records($1,$2) AS result',
          [customer, JSON.stringify([id])],
        );
        assert.equal(entry[0].version, await elementVersion(id));
        await sync(otherReader, 'quota');
        const stored = (
          await migrator.query(
            'SELECT telemetry_version,telemetry_failure_requested_by FROM cc.device_sync_state WHERE customer_id=$1',
            [customer],
          )
        ).rows[0];
        assert.equal(
          Number(stored.telemetry_version),
          afterClear,
          'Only the failure raises the telemetry version.',
        );
        assert.equal(stored.telemetry_failure_requested_by, otherReader);
        await sync(reader, null);
      },
    );

    await check(
      'an explicit telemetry version on a rewrite never lowers the stored version',
      async () => {
        const current = (await versions('p3tel-a')).telemetry;
        assert.ok(
          Number.isInteger(current),
          'The telemetry_version column exists before the rewrite.',
        );
        await migrator.query(
          'UPDATE cc.device_sync_state SET telemetry_version=0 WHERE customer_id=$1',
          [customer],
        );
        assert.equal(
          (await versions('p3tel-a')).telemetry,
          current,
          'A rewrite without a telemetry failure keeps the stored version.',
        );
      },
    );

    await check(
      'an Asset tag of 1,024 characters and one of 300 supplementary characters store',
      async () => {
        const longTag = 'A'.repeat(1024);
        // A supplementary character is one code point and two UTF-16 units, so
        // length() counts 300 and the contract counts 600.
        const supplementaryTag = '𠮷'.repeat(300);
        const ids = ['asset-long', 'asset-wide'];
        try {
          assert.equal(
            await result('SELECT cc.upsert_devices($1,$2,$3,$4) AS result', [
              customer,
              JSON.stringify([
                device(ids[0], { assetTag: longTag }),
                device(ids[1], { assetTag: supplementaryTag }),
              ]),
              '2026-10-05T12:00:00.000Z',
              'list',
            ]),
            2,
          );
          const stored = (
            await migrator.query(
              'SELECT device_id,asset_tag,length(asset_tag) AS code_points FROM cc.devices WHERE customer_id=$1 AND device_id=ANY($2::text[]) ORDER BY device_id',
              [customer, ids],
            )
          ).rows;
          assert.deepEqual(
            stored.map((row) => [
              row.device_id,
              row.asset_tag,
              row.code_points,
            ]),
            [
              [ids[0], longTag, 1024],
              [ids[1], supplementaryTag, 300],
            ],
          );
          const records = await result(
            'SELECT cc.read_device_records($1,$2) AS result',
            [customer, JSON.stringify(ids)],
          );
          assert.deepEqual(
            records.map((entry) => [
              entry.record.deviceId,
              entry.record.assetTag,
            ]),
            [
              [ids[0], longTag],
              [ids[1], supplementaryTag],
            ],
            'The record that the API publishes carries the whole tag.',
          );
        } finally {
          await migrator.query(
            'DELETE FROM cc.devices WHERE customer_id=$1 AND device_id=ANY($2::text[])',
            [customer, ids],
          );
        }
      },
    );

    const removalOf = async (id) => {
      const row = (
        await runtime.query(
          'SELECT removed_at FROM cc.devices WHERE customer_id=$1 AND device_id=$2',
          [customer, id],
        )
      ).rows[0];
      return row === undefined || row.removed_at === null
        ? null
        : row.removed_at;
    };
    const stampOf = (stamp) => stamp.toISOString();
    const upsertAt = (devices, at, kind = 'read') =>
      result('SELECT cc.upsert_devices($1,$2,$3,$4) AS result', [
        customer,
        JSON.stringify(devices),
        at,
        kind,
      ]);
    const removeAt = (ids, at) =>
      result('SELECT cc.soft_delete_devices($1,$2,$3) AS result', [
        customer,
        JSON.stringify(ids),
        at,
      ]);

    await check(
      'a held older refresh read cannot clear a removal that a newer full sync made',
      async () => {
        const id = 'dfence-held';
        const heldAt = '2026-10-03T10:00:00.000Z';
        assert.equal(await upsertAt([device(id)], heldAt), 1);
        assert.equal(await removalOf(id), null);
        // The full sync enumerates no device, so its absence is later than the held read.
        await fullSync([]);
        const removed = await removalOf(id);
        assert.ok(
          removed instanceof Date,
          'The newer full sync marks the device removed.',
        );
        // The held answer lands with its older stamp.
        assert.equal(
          await upsertAt(
            [device(id, { annotatedLocation: 'Library' })],
            heldAt,
          ),
          1,
          'The older read still stores its field observation.',
        );
        assert.equal(
          stampOf(await removalOf(id)),
          removed.toISOString(),
          'The older read cannot clear the newer removal.',
        );
        assert.deepEqual(
          await result('SELECT cc.read_device_records($1,$2) AS result', [
            customer,
            JSON.stringify([id]),
          ]),
          [],
          'The removed device stays out of the records.',
        );
        assert.equal(
          await upsertAt(
            [device(id)],
            new Date(Date.now() + 1_000).toISOString(),
          ),
          1,
          'A later presence observation restores the device.',
        );
        assert.equal(await removalOf(id), null);
      },
    );

    await check(
      'a 404 refuses an observation older than the newest presence, and a repeated 404 moves the tombstone',
      async () => {
        const id = 'dfence-absent';
        const presentAt = new Date(Date.now() + 2_000).toISOString();
        assert.equal(await upsertAt([device(id)], presentAt), 1);
        assert.deepEqual(
          await removeAt([id], '2026-10-04T10:00:00.000Z'),
          [],
          'An older 404 removes nothing.',
        );
        assert.equal(await removalOf(id), null);
        const newerAt = new Date(Date.now() + 3_000).toISOString();
        assert.deepEqual(
          await removeAt([id], newerAt),
          [id],
          'A 404 newer than the presence observation removes the device.',
        );
        assert.equal(stampOf(await removalOf(id)), newerAt);
        const repeatedAt = new Date(Date.now() + 4_000).toISOString();
        assert.deepEqual(
          await removeAt([id], repeatedAt),
          [id],
          'A repeated 404 names the device again.',
        );
        assert.equal(
          stampOf(await removalOf(id)),
          repeatedAt,
          'A repeated absence moves the tombstone forward.',
        );
        // A presence observation that both absences predate cannot restore the row.
        assert.equal(
          await upsertAt(
            [device(id)],
            new Date(Date.now() + 3_500).toISOString(),
          ),
          1,
        );
        assert.equal(
          stampOf(await removalOf(id)),
          repeatedAt,
          'The newest absence stays.',
        );
      },
    );

    await check(
      'a repeated full-sync absence moves the tombstone, so a presence observation between the two absences cannot restore the device',
      async () => {
        const id = 'dfence-repeat';
        await fullSync([device(id)]);
        assert.equal(await removalOf(id), null);
        await fullSync([]);
        const first = await removalOf(id);
        assert.ok(
          first instanceof Date,
          'The first full sync removes the device.',
        );
        await new Promise((resolve) => setTimeout(resolve, 25));
        await fullSync([]);
        const second = await removalOf(id);
        assert.ok(
          second > first,
          'The repeated full-sync absence moves the tombstone forward.',
        );
        const between = new Date(
          (first.getTime() + second.getTime()) / 2,
        ).toISOString();
        assert.equal(await upsertAt([device(id)], between), 1);
        assert.equal(
          stampOf(await removalOf(id)),
          second.toISOString(),
          'The presence observation between the two absences cannot restore the row.',
        );
        assert.equal(
          await upsertAt(
            [device(id)],
            new Date(Date.now() + 5_000).toISOString(),
          ),
          1,
          'A presence observation newer than both absences restores the row.',
        );
        assert.equal(await removalOf(id), null);
      },
    );

    await check(
      'a removal keeps a live overlay, and the list controls still move and converge it',
      async () => {
        const id = 'dfence-overlay';
        await fullSync([device(id, { annotatedLocation: 'Library' })]);
        const { rows: headers } = await migrator.query(
          'SELECT job_id FROM cc.jobs WHERE customer_id=$1 ORDER BY created_at DESC LIMIT 1',
          [customer],
        );
        await migrator.query(
          `INSERT INTO cc.device_write_overlays(customer_id,device_id,field,value,observed_at,source,
             job_id,expires_at)
           VALUES($1,$2,'annotatedLocation','Library',clock_timestamp(),'write-response',$3,
             clock_timestamp()+interval '36 hours')`,
          [customer, id, headers[0].job_id],
        );
        const overlay = async () =>
          (
            await migrator.query(
              `SELECT value,source,job_id FROM cc.device_write_overlays
               WHERE customer_id=$1 AND device_id=$2 AND field='annotatedLocation'`,
              [customer, id],
            )
          ).rows[0];
        await fullSync([]);
        assert.ok(
          (await removalOf(id)) instanceof Date,
          'The newer full sync removes the device.',
        );
        assert.equal(
          (await overlay())?.value,
          'Library',
          'The removal keeps the accepted write.',
        );
        // A read of the removed device carries an older stamp and still cannot restore the row.
        // The stamp is an hour old, so the moved overlay stays live for the list below.
        assert.equal(
          await upsertAt(
            [device(id, { annotatedLocation: 'Library' })],
            new Date(Date.now() - 3_600_000).toISOString(),
          ),
          1,
        );
        assert.ok(
          (await removalOf(id)) instanceof Date,
          'The stale read keeps the removal.',
        );
        assert.ok(await overlay(), 'The stale read keeps the accepted write.');
        // A list observation that answers the overlay value converges it and restores the device.
        await fullSync([device(id, { annotatedLocation: 'Library' })]);
        assert.equal(await removalOf(id), null);
        assert.equal(
          await overlay(),
          undefined,
          'The list converges the accepted write.',
        );
      },
    );

    // FS2b (review R1): a support date follows every newer observation, whether a full sync or a
    // by-id read, and a full sync that omits the key clears it. The review's three-row table runs
    // through the production parser and repeated `cc.upsert_devices` calls.
    await check(
      'a full sync stores, replaces, and clears the support date, and an older observation keeps it',
      async () => {
        const id = 'fs2b-upsert';
        const at = async () =>
          (
            await migrator.query(
              "SELECT to_char(d.auto_update_through,'YYYY-MM-DD') AS day,pg_typeof(d.auto_update_through)::text AS kind FROM cc.devices d WHERE d.customer_id=$1 AND d.device_id=$2",
              [customer, id],
            )
          ).rows[0];
        // A Google answer as the page mask returns it, through the production parser (E10).
        const answer = (autoUpdateThrough) =>
          deviceObservation({
            deviceId: id,
            serialNumber: `SN-${id}`,
            model: 'Lenovo 100e Gen 4',
            annotatedAssetId: `HS-${id}`,
            orgUnitPath: '/School A',
            lastSync: '2026-10-05T12:00:00.000Z',
            status: 'ACTIVE',
            ...(autoUpdateThrough === undefined ? {} : { autoUpdateThrough }),
          });
        const sync = (autoUpdateThrough) =>
          fullSync([answer(autoUpdateThrough)]);
        await migrator.query(
          'DELETE FROM cc.devices WHERE customer_id=$1 AND device_id=$2',
          [customer, id],
        );
        // The first full sync stores the date that Google answered.
        await sync('2030-06-30');
        assert.deepEqual(await at(), { day: '2030-06-30', kind: 'date' });
        // A later full sync with an RFC 3339 answer replaces it with the date part.
        await sync('2031-07-31T00:00:00.000Z');
        assert.equal((await at()).day, '2031-07-31');
        // A later full sync that omits the key clears the stored date.
        await sync(undefined);
        assert.deepEqual(await at(), { day: null, kind: 'date' });
        // A newer by-id read stores the date again.
        await sync('2032-01-01');
        assert.equal((await at()).day, '2032-01-01');
        // An older observation never changes the stored date, even when its row update lands.
        await upsertAt(
          [answer('2020-01-01')],
          '2026-10-01T10:00:00.000Z',
          'list',
        );
        assert.equal((await at()).day, '2032-01-01');
        // A newer by-id read replaces the stored date.
        await upsertAt(
          [answer('2035-05-05')],
          new Date(Date.now() + 60_000).toISOString(),
          'read',
        );
        assert.equal((await at()).day, '2035-05-05');
        await migrator.query(
          'DELETE FROM cc.devices WHERE customer_id=$1 AND device_id=$2',
          [customer, id],
        );
      },
    );

    // The fence checks leave no device behind, so a later module reads its own inventory only.
    const fenceIds = [
      'dfence-held',
      'dfence-absent',
      'dfence-repeat',
      'dfence-overlay',
    ];
    await migrator.query(
      'DELETE FROM cc.device_write_overlays WHERE customer_id=$1 AND device_id=ANY($2::text[])',
      [customer, fenceIds],
    );
    await migrator.query(
      'DELETE FROM cc.devices WHERE customer_id=$1 AND device_id=ANY($2::text[])',
      [customer, fenceIds],
    );

    await migrator.query(
      'UPDATE cc.application_principals SET permission_version=2 WHERE id=$1',
      [reader],
    );
    await assert.rejects(read(), (error) => error.code === '42501');
    if (failures.length)
      throw new Error(
        `Device inventory checks failed: ${failures.join(' | ')}`,
      );
    return [
      ...results,
      'device inventory reads require current devices:read authority: pass',
      'a full sync soft-deletes devices Google no longer returns and a failed sync removes nothing: pass',
      'the last full sync names the devices it removed: pass',
      'upserts stamp last_entity_sync and clear removed_at: pass',
    ];
  } finally {
    await migrator.query('UPDATE cc.google_connection SET active=$1', [
      wasActive,
    ]);
  }
}
