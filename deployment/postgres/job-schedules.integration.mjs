import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

/**
 * The schedule rows, the writers, the reads, and the customer time zone setting of design
 * section 14 slice 11a (Rulings 3 to 8, guards G1 to G7, G13 to G17).
 *
 * The suite runs as `cc-app` for every function call and as `cc-migrator` for the fixture rows.
 * A two-session check covers guard G4 through the production access functions.
 */
export async function qualifyJobSchedules({
  runtime,
  migrator,
  second,
  issuer,
}) {
  const results = [];
  const failures = [];
  const jobs = [];
  const principals = [];
  const seededKinds = [];
  const seeded = { connection: false, credential: null, principal: null };
  const admin = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows);
  const adminRow = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows[0]);
  const runtimeRow = (text, values = []) =>
    runtime.query(text, values).then((answer) => answer.rows[0]);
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
  const rejectDetail = (promise, detail) =>
    assert.rejects(promise, (error) => {
      assert.equal(error.code, '22023', `expected 22023, got ${error.code}`);
      assert.equal(error.detail, detail);
      return true;
    });

  let connection = (
    await adminRow('SELECT customer_id FROM cc.google_connection LIMIT 1')
  )?.customer_id;
  const requester = await principal('requester');
  if (!connection) {
    connection = 'C0jobschedfixture';
    const credential = randomUUID();
    await admin(
      'INSERT INTO cc.google_credentials(id,generation,customer_id,envelope,client_id,delegated_subject) VALUES($1,7001,$2,NULL,$3,$4)',
      [credential, connection, '123456', 'admin@example.org'],
    );
    seeded.credential = credential;
    await admin(
      `INSERT INTO cc.google_connection(customer_id,credential_id,generation,observation,observed_at,confirmed_by,encryption_key_id)
       VALUES($1,$2,7001,$3::jsonb,clock_timestamp(),$4,'fixture-key')`,
      [
        connection,
        credential,
        JSON.stringify({
          customerId: connection,
          primaryDomain: 'example.org',
          domains: [
            {
              name: 'example.org',
              primary: true,
              verified: true,
              aliases: [],
            },
          ],
        }),
        requester,
      ],
    );
    seeded.connection = true;
  }
  const customerId = connection;
  const connectionState = await adminRow(
    'SELECT active FROM cc.google_connection WHERE singleton',
  );
  if (connectionState?.active !== true)
    await admin('UPDATE cc.google_connection SET active=true WHERE singleton');
  const district = (action) => JSON.stringify({ kind: 'district', customerId });
  async function grant(id, actions) {
    for (const action of actions)
      await admin(
        'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
        [id, action, district(action)],
      );
  }
  async function principal(label, actions = []) {
    const id = randomUUID();
    await admin(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
      [id, issuer, id, `Job schedule ${label}`],
    );
    principals.push(id);
    if (!seeded.principal) seeded.principal = id;
    await grant(id, actions);
    return id;
  }
  // The type rows of the repeatable types that no merged slice registers at this head. A row
  // that a merged migration adds stays, and the fixture keeps no copy of it: `deviceExport` is
  // registered by 046-export-jobs.sql:20-23, which names `devices:export` as its coverage action.
  for (const [type, entity, permissions, coverage] of [
    ['deviceCommand', 'device', ['devices:read'], 'devices:read'],
    ['deviceFullSync', 'device', ['devices:read'], 'devices:read'],
    ['userFullSync', 'user', ['users:read'], 'users:read'],
  ]) {
    const inserted = await admin(
      `INSERT INTO cc.job_type_kinds(type,kind,entity_type,display_prefix,number_sequence,
        start_permissions,cancel_permission,coverage_action)
       VALUES($1,'device-update',$2,'UPD','cc.job_number_ref',$3::text[],'jobs:manage',$4)
       ON CONFLICT (type) DO NOTHING RETURNING type`,
      [type, entity, permissions, coverage],
    );
    if (inserted.length) seededKinds.push(type);
  }
  // The requester holds the start authority of every fixture type, and of the export and value
  // types that 046-export-jobs.sql and 050-user-value-jobs.sql register. The manager holds the
  // manage grant only, so guard G1 can refuse it for want of the start authority.
  await grant(requester, [
    'devices:read',
    'devices:export',
    'users:read',
    'users:write',
  ]);
  const manager = await principal('manager', ['jobs:manage']);
  const reader = await principal('reader', ['jobs:read']);
  const outsider = await principal('outsider');
  const customerWriter = await principal('customer-writer', ['customer:write']);
  const customerReader = await principal('customer-reader', ['customer:read']);
  const platformAdmin = await principal('platform-admin');
  await admin(
    `INSERT INTO cc.application_grants(principal_id,action,scope)
     SELECT $1,action,'{"kind":"platform"}'::jsonb FROM cc.application_actions`,
    [platformAdmin],
  );
  // A second administrator revokes the first during a time zone save (B3), and a third
  // administrator saves while that revocation commits.
  const raceAdmin = await principal('race-admin');
  const revokerAdmin = await principal('race-revoker');
  for (const id of [raceAdmin, revokerAdmin])
    await admin(
      `INSERT INTO cc.application_grants(principal_id,action,scope)
       SELECT $1,action,'{"kind":"platform"}'::jsonb FROM cc.application_actions`,
      [id],
    );

  // The display numbers continue above the newest fixture row of an earlier run, so a repeated
  // run in the same database takes fresh numbers.
  let display = Number(
    (
      await adminRow(
        `SELECT COALESCE(max(substring(display_id from '^UPD-([0-9]+)$')::int),880000) AS value
           FROM cc.jobs`,
      )
    ).value,
  );
  const makeJob = async ({
    type = 'deviceUpdate',
    action = null,
    requestedBy = requester,
    typed = true,
  } = {}) => {
    const jobId = randomUUID();
    display += 1;
    await admin(
      `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,
        requested_by,generation,correlation_id,target_count,type,workflow,config_path,action)
       VALUES($1,$2,$3,'device-update','all-devices','device','accepted',$4,1,$5,NULL,$6,$7,$8,$9)`,
      [
        jobId,
        `UPD-${display}`,
        customerId,
        requestedBy,
        randomUUID(),
        typed ? type : null,
        typed ? 'device_update' : null,
        typed ? `${jobId}/jobConfig.json` : null,
        action,
      ],
    );
    jobs.push(jobId);
    return { jobId, displayId: `UPD-${display}` };
  };

  const rule = (over = {}) => ({
    frequency: over.frequency ?? 'daily',
    weekdays: over.weekdays ?? null,
    weekInterval: over.weekInterval ?? null,
    monthEdge: over.monthEdge ?? null,
    monthWeekday: over.monthWeekday ?? null,
    monthWeekdayPosition: over.monthWeekdayPosition ?? null,
    runTime: over.runTime ?? '09:30',
    timeZone: over.timeZone ?? 'America/New_York',
    startDate: over.startDate ?? '2026-12-01',
    endDate: over.endDate ?? null,
  });
  const create = (
    actor,
    job,
    over = {},
    customer = customerId,
    correlation = randomUUID(),
  ) => {
    const values = rule(over);
    return call(
      'SELECT cc.create_job_schedule($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) AS result',
      [
        actor,
        over.version ?? 1,
        customer,
        job.displayId,
        correlation,
        values.frequency,
        values.weekdays,
        values.weekInterval,
        values.monthEdge,
        values.monthWeekday,
        values.monthWeekdayPosition,
        values.runTime,
        values.timeZone,
        values.startDate,
        values.endDate,
      ],
    );
  };
  const change = (actor, job, over = {}) => {
    const values = rule(over);
    return call(
      'SELECT cc.change_job_schedule($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) AS result',
      [
        actor,
        over.version ?? 1,
        customerId,
        job.displayId,
        randomUUID(),
        values.frequency,
        values.weekdays,
        values.weekInterval,
        values.monthEdge,
        values.monthWeekday,
        values.monthWeekdayPosition,
        values.runTime,
        values.timeZone,
        values.startDate,
        values.endDate,
      ],
    );
  };
  const setEnabled = (actor, job, enabled) =>
    call('SELECT cc.set_job_schedule_enabled($1,$2,$3,$4,$5,$6) AS result', [
      actor,
      1,
      customerId,
      job.displayId,
      enabled,
      randomUUID(),
    ]);
  const remove = (actor, job) =>
    call('SELECT cc.delete_job_schedule($1,$2,$3,$4,$5) AS result', [
      actor,
      1,
      customerId,
      job.displayId,
      randomUUID(),
    ]);
  const read = (actor, job) =>
    call('SELECT cc.read_job_schedule($1,$2,$3,$4) AS result', [
      actor,
      1,
      customerId,
      job.displayId,
    ]);
  const readZone = (actor = customerReader, version = 1) =>
    call('SELECT cc.read_customer_time_zone($1,$2) AS result', [
      actor,
      version,
    ]);
  const saveZone = (
    actor = platformAdmin,
    version = 1,
    expected = 0,
    zone = 'America/Chicago',
    request = randomUUID(),
    customer = customerId,
  ) =>
    call('SELECT cc.save_customer_time_zone($1,$2,$3,$4,$5,$6,$7) AS result', [
      actor,
      version,
      customer,
      expected,
      request,
      zone,
      randomUUID(),
    ]);
  const scheduleCount = async (jobId) =>
    (
      await adminRow(
        'SELECT count(*)::int AS count FROM cc.job_schedules WHERE job_id=$1',
        [jobId],
      )
    ).count;

  async function clean() {
    await admin(
      'DELETE FROM cc.customer_time_zone_revisions WHERE customer_id=$1',
      [customerId],
    ).catch(() => undefined);
    for (const jobId of jobs.splice(0))
      await admin('DELETE FROM cc.jobs WHERE job_id=$1', [jobId]).catch(
        () => undefined,
      );
  }

  try {
    await check(
      'the time zone read answers the built-in zone with its default flag (G7)',
      async () => {
        const state = await readZone();
        assert.equal(state.customerId, customerId);
        assert.equal(state.timeZone, 'America/New_York');
        assert.equal(state.isDefault, true);
        assert.equal(state.revision, 0);
        assert.equal(state.lastRequestId, null);
        assert.equal(state.savedAt, null);
        await assert.rejects(
          readZone(outsider),
          (error) => error.code === '42501',
        );
      },
    );

    await check(
      'only a platform administrator writes the time zone, with one revision and one event (G7)',
      async () => {
        // A customer:write holder who is not a platform administrator is refused.
        for (const actor of [customerWriter, customerReader, requester]) {
          await assert.rejects(
            saveZone(actor),
            (error) => error.code === '42501',
            'a non-admin write is refused',
          );
        }
        const request = randomUUID();
        const saved = await saveZone(
          platformAdmin,
          1,
          0,
          'America/Chicago',
          request,
        );
        assert.equal(saved.requestId, request);
        assert.equal(saved.revision, 1);
        assert.equal(saved.timeZone, 'America/Chicago');
        // The same request answers its receipt and writes nothing.
        assert.deepEqual(
          await saveZone(platformAdmin, 1, 0, 'America/Chicago', request),
          saved,
        );
        // Another zone under the same request is a request conflict.
        await assert.rejects(
          saveZone(platformAdmin, 1, 0, 'America/Denver', request),
          (error) =>
            error.code === 'P0001' && error.detail === 'request-conflict',
        );
        // A stale revision is a revision conflict.
        await assert.rejects(
          saveZone(platformAdmin, 1, 0, 'America/Denver'),
          (error) =>
            error.code === 'P0001' && error.detail === 'revision-conflict',
        );
        // The `posix/` copy and an unknown zone are refused with 22023.
        for (const zone of [
          'posix/America/New_York',
          'right/America/New_York',
          'Mars/Olympus',
        ])
          await rejectCode(saveZone(platformAdmin, 1, 1, zone), '22023');
        const state = await readZone();
        assert.equal(state.timeZone, 'America/Chicago');
        assert.equal(state.isDefault, false);
        assert.equal(state.revision, 1);
        assert.equal(state.lastRequestId, request);
        assert.ok(state.savedAt);
        const event = await adminRow(
          "SELECT count(*)::int AS count FROM cc.security_events WHERE event='customer-time-zone-changed' AND target_id=$1",
          [request],
        );
        assert.equal(event.count, 1);
        // A disabled administrator cannot write.
        await admin(
          'UPDATE cc.application_principals SET enabled=false WHERE id=$1',
          [platformAdmin],
        );
        await assert.rejects(
          saveZone(platformAdmin, 1, 1, 'America/Denver'),
          (error) => error.code === '42501',
        );
        await admin(
          'UPDATE cc.application_principals SET enabled=true WHERE id=$1',
          [platformAdmin],
        );
      },
    );

    await check(
      'two time zone writes serialize and the later one answers the revision conflict (G7)',
      async () => {
        await runtime.query('BEGIN');
        let pending;
        try {
          const request = randomUUID();
          await runtime.query(
            'SELECT cc.save_customer_time_zone($1,$2,$3,$4,$5,$6,$7) AS result',
            [
              platformAdmin,
              1,
              customerId,
              0,
              request,
              'America/Denver',
              randomUUID(),
            ],
          );
          const pid = (await second.query('SELECT pg_backend_pid() AS pid'))
            .rows[0].pid;
          pending = second.query(
            'SELECT cc.save_customer_time_zone($1,$2,$3,$4,$5,$6,$7) AS result',
            [
              platformAdmin,
              1,
              customerId,
              0,
              randomUUID(),
              'America/Los_Angeles',
              randomUUID(),
            ],
          );
          for (let index = 0; index < 200; index += 1) {
            const blocked = await adminRow(
              'SELECT $2::int = ANY(pg_blocking_pids($1::int)) AS blocked',
              [pid, (await admin('SELECT pg_backend_pid() AS pid'))[0].pid],
            );
            if (blocked.blocked) break;
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
        } finally {
          await runtime.query('COMMIT');
        }
        await assert.rejects(
          pending,
          (error) =>
            error.code === 'P0001' && error.detail === 'revision-conflict',
        );
      },
    );

    await check(
      'a time zone save refuses a revoked administrator after the setting lock (B3)',
      async () => {
        const request = randomUUID();
        await second.query('BEGIN');
        let pending;
        try {
          await second.query(
            "SELECT pg_advisory_xact_lock(hashtext('customer-time-zone:'||$1::text))",
            [customerId],
          );
          const pid = (await runtime.query('SELECT pg_backend_pid() AS pid'))
            .rows[0].pid;
          const blocker = (await second.query('SELECT pg_backend_pid() AS pid'))
            .rows[0].pid;
          pending = runtime
            .query(
              'SELECT cc.save_customer_time_zone($1,$2,$3,$4,$5,$6,$7) AS result',
              [
                raceAdmin,
                1,
                customerId,
                0,
                request,
                'America/Chicago',
                randomUUID(),
              ],
            )
            .catch((error) => error);
          for (let index = 0; index < 200; index += 1) {
            const blocked = await adminRow(
              'SELECT $2::int = ANY(pg_blocking_pids($1::int)) AS blocked',
              [pid, blocker],
            );
            if (blocked.blocked) break;
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          // The revocation commits while the save waits on the setting lock.
          await admin(
            'SELECT cc.change_platform_access($1,$2,$3,$4,$5,$6::jsonb,$7,$8::jsonb,$9::jsonb)',
            [
              revokerAdmin,
              1,
              raceAdmin,
              1,
              true,
              '[]',
              randomUUID(),
              '[]',
              '[]',
            ],
          );
        } finally {
          await second.query('COMMIT');
        }
        const failure = await pending;
        assert.equal(failure.code, '42501');
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::int AS count FROM cc.customer_time_zone_revisions WHERE request_id=$1',
              [request],
            )
          ).count,
          0,
        );
      },
    );

    await check(
      'a job requester without jobs:read reads and writes an own schedule (B4)',
      async () => {
        assert.equal(
          await call('SELECT cc.job_schedule_customer($1,$2) AS result', [
            requester,
            1,
          ]),
          customerId,
        );
        assert.equal(
          await call('SELECT cc.job_schedule_time_zone($1,$2) AS result', [
            requester,
            1,
          ]),
          'America/New_York',
        );
        const job = await makeJob({ type: 'userAttributeUpdate' });
        const created = await create(requester, job);
        assert.equal(created.schedule.frequency, 'daily');
        assert.deepEqual(await read(requester, job), created.schedule);
        assert.equal(
          (await change(requester, job, { runTime: '10:00' })).schedule.runTime,
          '10:00',
        );
        // The lookup refuses a stale session, so it still checks the principal.
        const stale = await principal('stale-requester', ['users:read']);
        await admin(
          'UPDATE cc.application_principals SET permission_version=2 WHERE id=$1',
          [stale],
        );
        await rejectCode(
          call('SELECT cc.job_schedule_customer($1,$2) AS result', [stale, 1]),
          '42501',
        );
      },
    );

    await check(
      'a platform administrator reads the zone and a schedule (B5)',
      async () => {
        assert.equal((await readZone(platformAdmin)).customerId, customerId);
        assert.equal(
          await call('SELECT cc.job_schedule_customer($1,$2) AS result', [
            platformAdmin,
            1,
          ]),
          customerId,
        );
        const job = await makeJob();
        await create(requester, job);
        assert.equal((await read(platformAdmin, job)).frequency, 'daily');
        assert.equal(
          (await change(platformAdmin, job, { runTime: '11:15' })).schedule
            .runTime,
          '11:15',
        );
      },
    );

    await check(
      'a requester creates one schedule and the read answers the rule (G1)',
      async () => {
        const job = await makeJob();
        const created = await create(requester, job);
        assert.equal(created.jobId, job.jobId);
        assert.equal(created.schedule.frequency, 'daily');
        assert.equal(created.schedule.runTime, '09:30');
        assert.equal(created.schedule.timeZone, 'America/New_York');
        assert.equal(created.schedule.startDate, '2026-12-01');
        assert.equal(created.schedule.endDate, null);
        assert.equal(created.schedule.enabled, true);
        assert.equal(created.schedule.pausedReason, null);
        assert.equal(created.schedule.lastSkip, null);
        assert.equal(created.settings.jobBatchSize, 500);
        const row = await adminRow(
          'SELECT kestra_flow_id,created_by FROM cc.job_schedules WHERE job_id=$1',
          [job.jobId],
        );
        assert.equal(
          row.kestra_flow_id,
          `schedule-${created.schedule.scheduleId}`,
        );
        assert.equal(row.created_by, requester);
        const answer = await read(reader, job);
        assert.deepEqual(answer, created.schedule);
        assert.equal(await scheduleCount(job.jobId), 1);
      },
    );

    await check(
      'a jobs:read holder and a manager without the start authority create no schedule (G1)',
      async () => {
        const job = await makeJob();
        await rejectDetail(create(reader, job), 'forbidden');
        await rejectDetail(create(manager, job), 'forbidden');
        await rejectDetail(create(outsider, job), 'job-not-found');
        assert.equal(await scheduleCount(job.jobId), 0);
      },
    );

    await check(
      'an old-model job and a type that is not repeatable take no schedule (G13)',
      async () => {
        const old = await makeJob({ typed: false });
        await rejectDetail(create(requester, old), 'job-type-unavailable');
        assert.equal(await scheduleCount(old.jobId), 0);

        const status = await makeJob({ type: 'deviceStatus' });
        await rejectDetail(
          create(requester, status),
          'job-type-unschedulable|deviceStatus|',
        );
        assert.equal(await scheduleCount(status.jobId), 0);

        const wipe = await makeJob({
          type: 'deviceCommand',
          action: 'wipe-users',
        });
        await rejectDetail(
          create(requester, wipe),
          'job-type-unschedulable|deviceCommand|wipe-users',
        );
        assert.equal(await scheduleCount(wipe.jobId), 0);

        const powerwash = await makeJob({
          type: 'deviceCommand',
          action: 'powerwash',
        });
        await rejectDetail(
          create(requester, powerwash),
          'job-type-unschedulable|deviceCommand|powerwash',
        );
        assert.equal(await scheduleCount(powerwash.jobId), 0);

        // The production create accepts a null action (B6); the writer must refuse the schedule.
        const nullJobId = randomUUID();
        const nullCommand = await call(
          'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
          [
            requester,
            1,
            customerId,
            nullJobId,
            'deviceCommand',
            'device_command',
            1,
            ['/'],
            randomUUID(),
            null,
            null,
          ],
        );
        jobs.push(nullJobId);
        assert.equal(nullCommand.displayId === null, false);
        await rejectDetail(
          create(requester, {
            jobId: nullJobId,
            displayId: nullCommand.displayId,
          }),
          'job-type-unschedulable|deviceCommand|',
        );
        assert.equal(await scheduleCount(nullJobId), 0);
      },
    );

    await check(
      'a reboot command, the export and user attribute types, and both full syncs schedule (G13, G14)',
      async () => {
        for (const [type, action] of [
          ['deviceCommand', 'reboot'],
          ['deviceExport', null],
          ['userAttributeUpdate', null],
          ['deviceFullSync', null],
          ['userFullSync', null],
        ]) {
          const job = await makeJob({ type, action });
          const created = await create(requester, job);
          assert.equal(created.schedule.frequency, 'daily', type);
          assert.equal(await scheduleCount(job.jobId), 1, type);
        }
      },
    );

    await check(
      'a second create and a running execution are refused (Ruling 5)',
      async () => {
        const job = await makeJob();
        await create(requester, job);
        await rejectDetail(create(requester, job), 'schedule-exists');
        assert.equal(await scheduleCount(job.jobId), 1);

        const busy = await makeJob();
        const busyExecution = randomUUID();
        await admin(
          `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,folder_path)
           VALUES($1,$2,1,'start',$3,$4)`,
          [
            busyExecution,
            busy.jobId,
            randomUUID(),
            `${busy.jobId}/${busyExecution}`,
          ],
        );
        await rejectDetail(create(requester, busy), 'job-busy');
        assert.equal(await scheduleCount(busy.jobId), 0);
      },
    );

    await check(
      'the change, pause, resume, and delete rules answer their refusals (G2, G3, G16)',
      async () => {
        const job = await makeJob();
        await create(requester, job);

        // The job requester who did not create this schedule and holds no jobs:manage grant is
        // refused (G2). The platform admin created the schedule on a job that person requested.
        const requested = await makeJob({ requestedBy: requester });
        await create(platformAdmin, requested);
        await rejectDetail(change(requester, requested), 'forbidden');
        await rejectDetail(
          setEnabled(requester, requested, false),
          'forbidden',
        );
        await rejectDetail(remove(requester, requested), 'forbidden');
        assert.equal((await read(requester, requested)).enabled, true);

        const other = await makeJob({ requestedBy: manager });
        await create(platformAdmin, other);

        await rejectDetail(change(reader, job), 'forbidden');
        await rejectDetail(change(outsider, job), 'job-not-found');
        await rejectDetail(setEnabled(reader, job, false), 'forbidden');
        await rejectDetail(remove(reader, job), 'forbidden');
        await rejectDetail(remove(outsider, job), 'job-not-found');

        const changed = await change(requester, job, {
          frequency: 'weekly',
          weekdays: [1, 3],
          weekInterval: 2,
          runTime: '18:45',
          startDate: '2026-12-02',
        });
        assert.equal(changed.schedule.frequency, 'weekly');
        assert.deepEqual(changed.schedule.weekdays, [1, 3]);
        assert.equal(changed.schedule.weekInterval, 2);
        assert.equal(changed.schedule.runTime, '18:45');
        const row = await adminRow(
          'SELECT changed_by FROM cc.job_schedules WHERE job_id=$1',
          [job.jobId],
        );
        assert.equal(row.changed_by, requester);

        // A manager changes another person's schedule.
        assert.equal(
          (await change(manager, other)).schedule.frequency,
          'daily',
        );

        const paused = await setEnabled(requester, job, false);
        assert.equal(paused.schedule.enabled, false);
        assert.equal(paused.schedule.pausedReason, null);
        // Resume clears the self-pause reason that part b writes.
        await admin(
          "UPDATE cc.job_schedules SET enabled=false,paused_reason='permission-changed' WHERE job_id=$1",
          [job.jobId],
        );
        const selfPaused = await read(reader, job);
        assert.equal(selfPaused.enabled, false);
        assert.equal(selfPaused.pausedReason, 'permission-changed');
        const resumed = await setEnabled(requester, job, true);
        assert.equal(resumed.schedule.enabled, true);
        assert.equal(resumed.schedule.pausedReason, null);

        // The read answers the newest skip row.
        await admin(
          `INSERT INTO cc.job_schedule_skips(schedule_id,kestra_execution_id,due_at,reason)
           SELECT schedule_id,$1,'2026-12-13T14:30:00Z','overlap' FROM cc.job_schedules WHERE job_id=$2`,
          [randomUUID(), job.jobId],
        );
        const withSkip = await read(reader, job);
        assert.equal(withSkip.lastSkip.reason, 'overlap');
        assert.equal(withSkip.lastSkip.dueAt, '2026-12-13T14:30:00+00:00');

        // Delete removes the row and its skips; the executions stay.
        const executionId = randomUUID();
        await admin(
          `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,status,folder_path,started_at,finished_at,success_count,failure_count)
           VALUES($1,$2,1,'schedule',$3,'completed',$4,clock_timestamp(),clock_timestamp(),1,0)`,
          [executionId, job.jobId, randomUUID(), `${job.jobId}/${executionId}`],
        );
        await remove(requester, job);
        assert.equal(await scheduleCount(job.jobId), 0);
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::int AS count FROM cc.job_schedule_skips WHERE schedule_id NOT IN (SELECT schedule_id FROM cc.job_schedules)',
            )
          ).count,
          0,
        );
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::int AS count FROM cc.job_executions WHERE job_id=$1',
              [job.jobId],
            )
          ).count,
          1,
        );
        await rejectDetail(remove(requester, job), 'schedule-not-found');
      },
    );

    await check(
      'an invalid rule refuses the write and leaves the row unchanged (G5, Ruling 1)',
      async () => {
        const job = await makeJob();
        await create(requester, job);
        const before = await adminRow(
          'SELECT frequency,run_time,timezone,changed_at FROM cc.job_schedules WHERE job_id=$1',
          [job.jobId],
        );
        await rejectCode(
          create(requester, await makeJob(), {
            frequency: 'weekly',
            weekdays: null,
            weekInterval: 2,
          }),
          '23514',
        );
        await rejectCode(
          change(requester, job, {
            frequency: 'monthly-day',
            monthEdge: null,
          }),
          '23514',
        );
        // The table CHECK is the last guard for an ordinal outside 1 to 7.
        await rejectCode(
          change(requester, job, {
            frequency: 'monthly-weekday',
            monthWeekday: 9,
            monthWeekdayPosition: '1',
          }),
          '23514',
        );
        await rejectCode(
          change(requester, job, { timeZone: 'Mars/Olympus' }),
          '23514',
        );
        assert.deepEqual(
          await adminRow(
            'SELECT frequency,run_time,timezone,changed_at FROM cc.job_schedules WHERE job_id=$1',
            [job.jobId],
          ),
          before,
        );
      },
    );

    await check(
      'the read answers null without a row and refuses a person who cannot see the job (G3)',
      async () => {
        const job = await makeJob();
        assert.equal(await read(reader, job), null);
        await rejectDetail(read(outsider, job), 'job-not-found');
        // A write on a job without a schedule answers the same refusal, never `schedule-not-found`.
        await rejectDetail(change(outsider, job), 'job-not-found');
        await rejectDetail(remove(outsider, job), 'job-not-found');
      },
    );

    await check(
      'the runtime role holds each function, no table grant, and PUBLIC holds nothing (G17)',
      async () => {
        const granted = [
          'cc.read_customer_time_zone(uuid,integer)',
          'cc.save_customer_time_zone(uuid,integer,text,integer,uuid,text,uuid)',
          'cc.job_schedule_customer(uuid,integer)',
          'cc.job_schedule_time_zone(uuid,integer)',
          'cc.read_job_schedule(uuid,integer,text,text)',
          'cc.create_job_schedule(uuid,integer,text,text,uuid,text,smallint[],integer,text,smallint,text,time,text,date,date)',
          'cc.change_job_schedule(uuid,integer,text,text,uuid,text,smallint[],integer,text,smallint,text,time,text,date,date)',
          'cc.set_job_schedule_enabled(uuid,integer,text,text,boolean,uuid)',
          'cc.delete_job_schedule(uuid,integer,text,text,uuid)',
        ];
        for (const signature of granted) {
          assert.equal(
            (
              await adminRow(
                'SELECT has_function_privilege($1,$2,$3) AS granted',
                ['cc-app', signature, 'EXECUTE'],
              )
            ).granted,
            true,
            signature,
          );
          assert.equal(
            (
              await adminRow(
                'SELECT has_function_privilege($1,$2,$3) AS granted',
                ['cc-kestra', signature, 'EXECUTE'],
              )
            ).granted,
            false,
            `${signature} refuses another role`,
          );
        }
        assert.equal(
          (
            await adminRow(
              'SELECT has_function_privilege($1,$2,$3) AS granted',
              ['cc-app', 'cc.job_schedule_answer(uuid)', 'EXECUTE'],
            )
          ).granted,
          false,
        );
        for (const table of [
          'cc.job_schedules',
          'cc.job_schedule_skips',
          'cc.customer_time_zone_revisions',
        ])
          assert.equal(
            (
              await adminRow(
                'SELECT has_table_privilege($1,$2,$3) AS granted',
                ['cc-app', table, 'SELECT'],
              )
            ).granted,
            false,
            table,
          );
        for (const signature of [...granted, 'cc.job_schedule_answer(uuid)']) {
          const row = await adminRow(
            `SELECT COALESCE(bool_or(a.grantee=0),false) AS public_grant
              FROM pg_proc p LEFT JOIN aclexplode(p.proacl) a ON true
              WHERE p.oid=to_regprocedure($1)`,
            [signature],
          );
          assert.equal(row.public_grant, false, `${signature} grants PUBLIC`);
        }
      },
    );

    await check(
      'a grant revoked while a writer waits on the job row refuses the authority check (G4)',
      async () => {
        const job = await makeJob();
        await create(requester, job);
        const revoked = await principal('revoked-manager', [
          'jobs:read',
          'jobs:manage',
        ]);
        await admin('BEGIN');
        // The promise lives outside the block, so the check can await it after COMMIT.
        let pending;
        try {
          await admin('SELECT 1 FROM cc.jobs WHERE job_id=$1 FOR UPDATE', [
            job.jobId,
          ]);
          const pid = (await second.query('SELECT pg_backend_pid() AS pid'))
            .rows[0].pid;
          pending = second
            .query(
              'SELECT cc.change_job_schedule($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) AS result',
              [
                revoked,
                1,
                customerId,
                job.displayId,
                randomUUID(),
                'daily',
                null,
                null,
                null,
                null,
                null,
                '11:00',
                'America/New_York',
                '2026-12-01',
                null,
              ],
            )
            .catch((error) => error);
          for (let index = 0; index < 200; index += 1) {
            const blocked = await adminRow(
              'SELECT $2::int = ANY(pg_blocking_pids($1::int)) AS blocked',
              [pid, (await admin('SELECT pg_backend_pid() AS pid'))[0].pid],
            );
            if (blocked.blocked) break;
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          // The grant leaves and the permission version stays, so the visible predicate passes
          // and the authority check after the lock is the one that must refuse.
          await admin(
            "DELETE FROM cc.application_grants WHERE principal_id=$1 AND action='jobs:manage'",
            [revoked],
          );
        } finally {
          await admin('COMMIT');
          // Settle the waiting statement, so no statement is in flight when the fixture cleans.
          await pending?.catch(() => undefined);
        }
        const failure = await pending;
        assert.equal(failure.code, '22023');
        assert.equal(failure.detail, 'forbidden');
      },
    );

    await check(
      'a principal disabled while a writer waits on the job row refuses the change (G4)',
      async () => {
        const job = await makeJob();
        await create(requester, job);
        const disabled = await principal('disabled-manager', [
          'jobs:read',
          'jobs:manage',
        ]);
        await admin('BEGIN');
        // The promise lives outside the block, so the check can await it after COMMIT.
        let pending;
        try {
          await admin('SELECT 1 FROM cc.jobs WHERE job_id=$1 FOR UPDATE', [
            job.jobId,
          ]);
          const pid = (await second.query('SELECT pg_backend_pid() AS pid'))
            .rows[0].pid;
          pending = second
            .query(
              'SELECT cc.change_job_schedule($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) AS result',
              [
                disabled,
                1,
                customerId,
                job.displayId,
                randomUUID(),
                'daily',
                null,
                null,
                null,
                null,
                null,
                '11:00',
                'America/New_York',
                '2026-12-01',
                null,
              ],
            )
            .catch((error) => error);
          for (let index = 0; index < 200; index += 1) {
            const blocked = await adminRow(
              'SELECT $2::int = ANY(pg_blocking_pids($1::int)) AS blocked',
              [pid, (await admin('SELECT pg_backend_pid() AS pid'))[0].pid],
            );
            if (blocked.blocked) break;
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          await admin(
            'SELECT cc.change_platform_access($1,$2,$3,$4,$5,$6::jsonb,$7,$8::jsonb,$9::jsonb)',
            [
              platformAdmin,
              1,
              disabled,
              1,
              false,
              '[]',
              randomUUID(),
              '[]',
              '[]',
            ],
          );
        } finally {
          await admin('COMMIT');
        }
        const failure = await pending;
        assert.equal(failure.code, '22023');
        assert.equal(failure.detail, 'job-not-found');
      },
    );

    await check(
      'a valid manager waits on the job row and changes the schedule (G4 control)',
      async () => {
        const job = await makeJob();
        await create(requester, job);
        const control = await principal('control-manager', [
          'jobs:read',
          'jobs:manage',
        ]);
        await admin('BEGIN');
        let pending;
        try {
          await admin('SELECT 1 FROM cc.jobs WHERE job_id=$1 FOR UPDATE', [
            job.jobId,
          ]);
          const pid = (await second.query('SELECT pg_backend_pid() AS pid'))
            .rows[0].pid;
          pending = second.query(
            'SELECT cc.change_job_schedule($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) AS result',
            [
              control,
              1,
              customerId,
              job.displayId,
              randomUUID(),
              'daily',
              null,
              null,
              null,
              null,
              null,
              '11:00',
              'America/New_York',
              '2026-12-01',
              null,
            ],
          );
          for (let index = 0; index < 200; index += 1) {
            const blocked = await adminRow(
              'SELECT $2::int = ANY(pg_blocking_pids($1::int)) AS blocked',
              [pid, (await admin('SELECT pg_backend_pid() AS pid'))[0].pid],
            );
            if (blocked.blocked) break;
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
        } finally {
          await admin('COMMIT');
          // Settle the waiting statement, so no statement is in flight when the fixture cleans.
          await pending?.catch(() => undefined);
        }
        const answer = (await pending).rows[0].result;
        assert.equal(answer.schedule.runTime, '11:00');
      },
    );
  } finally {
    await clean();
    if (seededKinds.length)
      await admin('DELETE FROM cc.job_type_kinds WHERE type=ANY($1::text[])', [
        seededKinds,
      ]).catch(() => undefined);
    if (seeded.connection) {
      await admin('DELETE FROM cc.google_connection WHERE customer_id=$1', [
        customerId,
      ]).catch(() => undefined);
      await admin('DELETE FROM cc.google_credentials WHERE id=$1', [
        seeded.credential,
      ]).catch(() => undefined);
    } else if (connectionState?.active !== true) {
      await admin(
        'UPDATE cc.google_connection SET active=false WHERE singleton',
      ).catch(() => undefined);
    }
    for (const id of principals.splice(0).reverse()) {
      await admin('DELETE FROM cc.application_grants WHERE principal_id=$1', [
        id,
      ]).catch(() => undefined);
      await admin('DELETE FROM cc.application_principals WHERE id=$1', [
        id,
      ]).catch(() => undefined);
    }
    if (failures.length > 0)
      process.stderr.write(
        `job schedules: ${failures.length} failing checks\n`,
      );
  }
  if (failures.length > 0) {
    process.stderr.write(
      `job schedules: ${failures.length} failing checks: ${failures.join(', ')}\n`,
    );
    throw new Error(
      `job schedules: ${failures.length} failing checks: ${failures.join(', ')}`,
    );
  }
  return results;
}
