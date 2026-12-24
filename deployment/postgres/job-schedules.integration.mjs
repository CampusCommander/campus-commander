import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ASSET_ACTIONS,
  securityEventSchema,
} from '@campus/application-contracts';
import { nextRunOfSchedule } from '../../libs/application-contracts/src/lib/job-schedule-rule.ts';
import { clearAccessRows } from './access-cleanup.mjs';
import { clearJobs } from './job-cleanup.mjs';

/** The workspace root, for the production read service and the rule module. */
const workspace = resolve(import.meta.dirname, '../..');
const load = (path) => import(pathToFileURL(resolve(workspace, path)).href);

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
  const grantScope = (action) =>
    JSON.stringify(
      ASSET_ACTIONS.includes(action)
        ? { kind: 'platform' }
        : { kind: 'district', customerId },
    );
  async function grant(id, actions) {
    for (const action of actions)
      await admin(
        'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
        [id, action, grantScope(action)],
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
  // types that 046-export-jobs.sql and 051-user-value-jobs.sql register. FX-6 also requires the
  // confirm-route grants of a device write job (`devices:bulk-actions` and the action grant) and
  // the export coverage actions, so the shared fixtures hold them. The manager holds the manage
  // grant only, so guard G1 can refuse it for want of the start authority.
  await grant(requester, [
    'devices:read',
    'devices:bulk-actions',
    'devices:write',
    'devices:commands',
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
    action,
    requestedBy = requester,
    typed = true,
    targetPaths = null,
  } = {}) => {
    // FX-6: every scheduled or started device update carries action `annotated-location`, which
    // the confirm route requires. Other types keep their explicit action or null.
    const actionForInsert =
      action === undefined
        ? type === 'deviceUpdate' && typed
          ? 'annotated-location'
          : null
        : action;
    const jobId = randomUUID();
    display += 1;
    await admin(
      `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,
        requested_by,generation,correlation_id,target_count,target_org_unit_paths,type,workflow,config_path,action)
       VALUES($1,$2,$3,'device-update','all-devices','device','accepted',$4,1,$5,NULL,$6,$7,$8,$9,$10)`,
      [
        jobId,
        `UPD-${display}`,
        customerId,
        requestedBy,
        randomUUID(),
        targetPaths,
        typed ? type : null,
        typed ? 'device_update' : null,
        typed ? `${jobId}/jobConfig.json` : null,
        actionForInsert,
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
  const change = (actor, job, over = {}, correlation = randomUUID()) => {
    const values = rule(over);
    return call(
      'SELECT cc.change_job_schedule($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) AS result',
      [
        actor,
        over.version ?? 1,
        customerId,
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
  const setEnabled = (actor, job, enabled, correlation = randomUUID()) =>
    call('SELECT cc.set_job_schedule_enabled($1,$2,$3,$4,$5,$6) AS result', [
      actor,
      1,
      customerId,
      job.displayId,
      enabled,
      correlation,
    ]);
  const remove = (actor, job, correlation = randomUUID()) =>
    call('SELECT cc.delete_job_schedule($1,$2,$3,$4,$5) AS result', [
      actor,
      1,
      customerId,
      job.displayId,
      correlation,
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
        'SELECT count(*)::int AS count FROM cc.job_schedules WHERE job_id=$1 AND deleted_at IS NULL',
        [jobId],
      )
    ).count;
  const claim = (
    job,
    scheduleId,
    kestraExecutionId = `kestra-${randomUUID()}`,
    dueAt = '2026-12-15T14:30:00Z',
  ) =>
    call('SELECT cc.claim_job_schedule_run($1,$2,$3,$4,$5) AS result', [
      customerId,
      job.jobId,
      scheduleId,
      kestraExecutionId,
      dueAt,
    ]);
  const begin = (
    job,
    trigger,
    kestraExecutionId = `kestra-${randomUUID()}`,
    steps = ['updateApiData'],
  ) =>
    call('SELECT cc.begin_job_execution($1,$2,$3,$4,$5) AS result', [
      customerId,
      job.jobId,
      trigger,
      kestraExecutionId,
      steps,
    ]);
  const executionCount = async (jobId) =>
    (
      await adminRow(
        'SELECT count(*)::int AS count FROM cc.job_executions WHERE job_id=$1',
        [jobId],
      )
    ).count;
  const executionSubject = (executionId) =>
    adminRow(
      `SELECT trigger,failure,run_subject,begun_at FROM cc.job_executions
        WHERE execution_id=$1`,
      [executionId],
    );

  async function clean() {
    await admin(
      'DELETE FROM cc.customer_time_zone_revisions WHERE customer_id=$1',
      [customerId],
    ).catch(() => undefined);
    for (const jobId of jobs.splice(0))
      await clearJobs(admin, 'job_id=$1', [jobId]).catch(() => undefined);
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

        const account = await makeJob({
          type: 'userAccountAction',
          action: 'suspend',
        });
        await rejectDetail(
          create(requester, account),
          'job-type-unschedulable|userAccountAction|suspend',
        );
        assert.equal(await scheduleCount(account.jobId), 0);
      },
    );

    await check(
      'S4-R1 a password reset takes no schedule from a full platform administrator',
      async () => {
        const jobId = randomUUID();
        const { displayId } = await call(
          'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
          [
            platformAdmin,
            1,
            customerId,
            jobId,
            'userPasswordReset',
            'api_request',
            1,
            ['/'],
            randomUUID(),
            null,
            'reset-password',
          ],
        );
        jobs.push(jobId);
        await rejectDetail(
          create(platformAdmin, { jobId, displayId }),
          'job-type-unschedulable|userPasswordReset|reset-password',
        );
        assert.equal(await scheduleCount(jobId), 0);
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
      'S2B6 a scoped creator schedules a user attribute job, its run marks only outside users, and a lost action pauses the schedule',
      async () => {
        const roleId = randomUUID();
        const roleName = `s2b6-schedule-${roleId}`;
        const collectionId = randomUUID();
        const assignmentId = randomUUID();
        const path = '/OrgUnits/s2b6-schedule-scope';
        const scoped = await principal('s2b6-scoped-schedule');
        const missing = await principal('s2b6-missing-schedule');
        await admin('INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)', [
          roleId,
          roleName,
        ]);
        await admin(
          "INSERT INTO cc.access_role_actions(role_id,action) VALUES($1,'users:write')",
          [roleId],
        );
        await admin(
          'INSERT INTO cc.org_unit_collections(collection_id,customer_id,name) VALUES($1,$2,$3)',
          [collectionId, customerId, roleName],
        );
        await admin(
          'INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id) VALUES($1,$2,$3,$4)',
          [assignmentId, scoped, roleId, collectionId],
        );
        await admin(
          "INSERT INTO cc.access_scope_paths(principal_id,action,org_unit_path,assignment_id) VALUES($1,'users:write',$2,$3)",
          [scoped, path, assignmentId],
        );
        try {
          const job = await makeJob({
            type: 'userAttributeUpdate',
            requestedBy: scoped,
          });
          const created = await create(scoped, job);
          assert.equal(created.schedule.frequency, 'daily');
          assert.equal(await scheduleCount(job.jobId), 1);
          const admitted = await begin(job, 'schedule');
          assert.equal(admitted.failure, undefined, JSON.stringify(admitted));
          const users = [
            ['s2b6-user-in', path],
            ['s2b6-user-out', '/OrgUnits/other'],
          ];
          for (const [id, userPath] of users)
            await admin(
              `INSERT INTO cc.users(customer_id,user_id,primary_email,org_unit_path,suspended,archived,two_step_enrolled,last_entity_sync)
               VALUES($1,$2,$3,$4,false,false,false,clock_timestamp())`,
              [customerId, id, `${id}@example.org`, userPath],
            );
          const screen = await runtime.query(
            'SELECT item_id,outside FROM cc.screen_job_batch_scope($1,$2,$3::jsonb)',
            [
              customerId,
              admitted.executionId,
              JSON.stringify([
                {
                  id: 's2b6-user-in',
                  entity: 'user',
                  actions: ['users:write'],
                  path,
                },
                {
                  id: 's2b6-user-out',
                  entity: 'user',
                  actions: ['users:write'],
                  path: '/OrgUnits/other',
                },
              ]),
            ],
          );
          assert.deepEqual(
            screen.rows.map((row) => [row.item_id, row.outside]),
            [
              ['s2b6-user-in', false],
              ['s2b6-user-out', true],
            ],
          );
          const saved = await call(
            'SELECT cc.save_access_role($1,$2,$3,$4,$5,$6::text[],$7) AS result',
            [
              platformAdmin,
              1,
              roleId,
              1,
              roleName,
              ['devices:read'],
              randomUUID(),
            ],
          );
          assert.equal(saved.affectedPrincipals, 1);
          const refused = await begin(job, 'schedule');
          assert.equal(refused.failure, 'permission-changed');
          assert.deepEqual(
            await adminRow(
              'SELECT enabled,paused_reason FROM cc.job_schedules WHERE schedule_id=$1',
              [created.schedule.scheduleId],
            ),
            { enabled: false, paused_reason: 'permission-changed' },
          );
          const refusedJob = await makeJob({
            type: 'userAttributeUpdate',
            requestedBy: missing,
          });
          await assert.rejects(
            create(missing, refusedJob),
            (error) => error.code === '22023' && error.detail === 'forbidden',
          );
          assert.equal(await scheduleCount(refusedJob.jobId), 0);
        } finally {
          await admin(
            "DELETE FROM cc.users WHERE customer_id=$1 AND user_id IN ('s2b6-user-in','s2b6-user-out')",
            [customerId],
          ).catch(() => undefined);
          await clearAccessRows(
            admin,
            {
              principals: [scoped, missing],
              roles: [roleId],
              collections: [collectionId],
              assignments: [assignmentId],
            },
            { ignoreErrors: true },
          );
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
          `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,folder_path,run_subject)
           VALUES($1,$2,1,'start',$3,$4,(SELECT requested_by FROM cc.jobs WHERE job_id=$2))`,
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

        // Delete stamps the row; the skips stay and the executions stay.
        const executionId = randomUUID();
        await admin(
          `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,status,folder_path,started_at,finished_at,success_count,failure_count)
           VALUES($1,$2,1,'schedule',$3,'completed',$4,clock_timestamp(),clock_timestamp(),1,0)`,
          [executionId, job.jobId, randomUUID(), `${job.jobId}/${executionId}`],
        );
        const removed = await remove(requester, job);
        assert.equal(removed.schedule, null);
        assert.equal(removed.deletedScheduleId, changed.schedule.scheduleId);
        assert.equal(await scheduleCount(job.jobId), 0);
        const stamped = await adminRow(
          'SELECT deleted_at,deleted_by FROM cc.job_schedules WHERE schedule_id=$1',
          [changed.schedule.scheduleId],
        );
        assert.ok(stamped?.deleted_at instanceof Date);
        assert.equal(stamped?.deleted_by, requester);
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::int AS count FROM cc.job_schedules WHERE job_id=$1',
              [job.jobId],
            )
          ).count,
          1,
          'the deleted schedule keeps its row',
        );
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::int AS count FROM cc.job_schedule_skips WHERE schedule_id=$1',
              [changed.schedule.scheduleId],
            )
          ).count,
          1,
          'the skips stay with the stamped schedule',
        );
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
      'C7 S4: a deleted schedule keeps its stamped row and event, and a new schedule saves while earlier runs keep their subject',
      async () => {
        const creator = await principal('c7-schedule-creator', [
          'devices:read',
          'devices:bulk-actions',
          'devices:write',
          'jobs:manage',
        ]);
        const job = await makeJob({ requestedBy: requester });
        const created = await create(creator, job);
        const scheduleId = created.schedule.scheduleId;
        const started = await begin(
          job,
          'schedule',
          `kestra-c7-schedule-${randomUUID()}`,
        );
        assert.equal(started.failure, undefined);
        assert.equal(
          (await executionSubject(started.executionId)).run_subject,
          creator,
        );
        const deletedCorrelation = randomUUID();
        const removed = await remove(creator, job, deletedCorrelation);
        assert.equal(removed.schedule, null);
        assert.equal(removed.deletedScheduleId, scheduleId);
        const stamped = await adminRow(
          'SELECT deleted_at,deleted_by,enabled FROM cc.job_schedules WHERE schedule_id=$1',
          [scheduleId],
        );
        assert.ok(
          stamped?.deleted_at instanceof Date,
          'the deleted schedule keeps deleted_at',
        );
        assert.equal(stamped?.deleted_by, creator);
        assert.equal(
          (
            await adminRow(
              'SELECT detail FROM cc.security_events WHERE correlation_id=$1',
              [deletedCorrelation],
            )
          ).detail,
          'deleted',
        );
        assert.equal(
          await read(reader, job),
          null,
          'a schedule read answers no schedule',
        );
        assert.deepEqual(await claim(job, scheduleId), {
          run: false,
          reason: 'gone',
        });
        await call(
          'SELECT cc.finalize_job_execution($1,$2,$3,$4,$5,$6) AS result',
          [
            customerId,
            started.executionId,
            'failed',
            0,
            0,
            'permission-changed',
          ],
        );
        const next = await create(creator, job);
        assert.notEqual(next.schedule.scheduleId, scheduleId);
        assert.equal(next.schedule.enabled, true);
        const rows = await admin(
          'SELECT schedule_id,deleted_at,deleted_by FROM cc.job_schedules WHERE job_id=$1',
          [job.jobId],
        );
        assert.equal(rows.length, 2);
        assert.equal(rows.filter((row) => row.deleted_at === null).length, 1);
        const oldRun = await executionSubject(started.executionId);
        assert.equal(oldRun.trigger, 'schedule');
        assert.equal(oldRun.run_subject, creator);
      },
    );

    await check(
      'C7 S5: a hard delete of a job that holds an execution fails for the migration role',
      async () => {
        const job = await makeJob({ requestedBy: requester });
        const started = await begin(
          job,
          'start',
          `kestra-c7-delete-${randomUUID()}`,
        );
        assert.equal(started.failure, undefined);
        await assert.rejects(
          admin('DELETE FROM cc.jobs WHERE job_id=$1', [job.jobId]),
          (error) => error.code === '23503',
        );
        assert.equal(
          (
            await adminRow('SELECT job_id FROM cc.jobs WHERE job_id=$1', [
              job.jobId,
            ])
          ).job_id,
          job.jobId,
        );
      },
    );

    await check(
      'C7 S7: a claim of a live schedule on an abandoned job answers gone',
      async () => {
        const job = await makeJob({ requestedBy: requester });
        const created = await create(requester, job);
        const scheduleId = created.schedule.scheduleId;
        assert.deepEqual(await claim(job, scheduleId), { run: true });
        assert.deepEqual(
          await call(
            'SELECT cc.abandon_job($1::uuid,$2::integer,$3::text,$4::uuid) AS result',
            [requester, 1, customerId, job.jobId],
          ),
          { outcome: 'abandoned' },
        );
        const jobRow = await adminRow(
          'SELECT deleted_at,deleted_by FROM cc.jobs WHERE job_id=$1',
          [job.jobId],
        );
        assert.ok(
          jobRow?.deleted_at instanceof Date,
          'the abandoned job keeps deleted_at',
        );
        assert.equal(jobRow?.deleted_by, requester);
        const scheduleRow = await adminRow(
          'SELECT deleted_at FROM cc.job_schedules WHERE schedule_id=$1',
          [scheduleId],
        );
        assert.equal(
          scheduleRow?.deleted_at,
          null,
          'the schedule row keeps no stamp',
        );
        await rejectDetail(read(requester, job), 'job-not-found');
        assert.deepEqual(await claim(job, scheduleId), {
          run: false,
          reason: 'gone',
        });
      },
    );

    await check(
      'C7 S8: the schedule reads exclude the schedule of an abandoned job',
      async () => {
        const { JobScheduleReads } = await load(
          'api/src/app/jobs/job-schedule-reads.ts',
        );
        const database = {
          connection: { query: (text, values) => runtime.query(text, values) },
        };
        const at = new Date('2026-12-13T12:00:00.000Z');
        const scheduleReads = new JobScheduleReads(database, () => at);
        const session = { identity: { id: requester, permissionVersion: 1 } };
        const job = await makeJob({ requestedBy: requester });
        const created = await create(requester, job);
        const scheduleId = created.schedule.scheduleId;
        const liveById = await scheduleReads.readById(
          session,
          customerId,
          scheduleId,
        );
        assert.equal(liveById.scheduleId, scheduleId);
        const liveByScheduleId = await scheduleReads.readByScheduleId(
          session,
          customerId,
          liveById.displayId,
        );
        assert.equal(liveByScheduleId.scheduleId, scheduleId);
        const liveList = await scheduleReads.list(session, customerId, {});
        assert.ok(
          liveList.schedules.some((entry) => entry.scheduleId === scheduleId),
          'the live job schedule stays listed',
        );
        assert.deepEqual(
          await call(
            'SELECT cc.abandon_job($1::uuid,$2::integer,$3::text,$4::uuid) AS result',
            [requester, 1, customerId, job.jobId],
          ),
          { outcome: 'abandoned' },
        );
        const afterList = await scheduleReads.list(session, customerId, {});
        assert.equal(
          afterList.schedules.some((entry) => entry.scheduleId === scheduleId),
          false,
          'the schedule of the abandoned job leaves the list',
        );
        const notFound = (error) =>
          error.getStatus?.() === 404 &&
          error.getResponse?.().error === 'schedule-not-found';
        await assert.rejects(
          scheduleReads.readById(session, customerId, scheduleId),
          notFound,
          'readById answers schedule-not-found',
        );
        await assert.rejects(
          scheduleReads.readByScheduleId(
            session,
            customerId,
            liveById.displayId,
          ),
          notFound,
          'readByScheduleId answers schedule-not-found',
        );
        await assert.rejects(
          scheduleReads.readByJob(session, customerId, job.displayId),
          (error) =>
            error.getStatus?.() === 404 &&
            error.getResponse?.().error === 'job-not-found',
        );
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
      'the runtime role holds each function, the read tables SELECT only, and PUBLIC holds nothing (G17, 11c1 G12)',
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
          'cc.claim_job_schedule_run(text,uuid,uuid,text,timestamptz)',
          'cc.ensure_system_schedules(integer)',
          'cc.lock_job_schedule_flow(text,uuid)',
          'cc.begin_job_execution(text,uuid,text,text,text[])',
          'cc.record_security_event(uuid,uuid,text,uuid,text)',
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
          'cc.security_events',
        ]) {
          assert.equal(
            (
              await adminRow(
                'SELECT has_table_privilege($1,$2,$3) AS granted',
                ['cc-app', table, 'SELECT'],
              )
            ).granted,
            table !== 'cc.customer_time_zone_revisions',
            `${table} SELECT`,
          );
          for (const privilege of ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'])
            assert.equal(
              (
                await adminRow(
                  'SELECT has_table_privilege($1,$2,$3) AS granted',
                  ['cc-app', table, privilege],
                )
              ).granted,
              false,
              `${table} ${privilege}`,
            );
          assert.equal(
            (
              await adminRow(
                'SELECT has_table_privilege($1,$2,$3) AS granted',
                ['cc-kestra', table, 'SELECT'],
              )
            ).granted,
            false,
            `${table} refuses another role`,
          );
        }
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
    await check(
      'the claim gate answers gone, paused, ended, and one overlap skip for a repeated execution ID (Ruling 2, G11)',
      async () => {
        const job = await makeJob();
        const created = await create(requester, job);
        const scheduleId = created.schedule.scheduleId;

        assert.deepEqual(await claim(job, scheduleId, 'kestra-claim-first'), {
          run: true,
        });
        assert.deepEqual(
          await claim(job, randomUUID(), 'kestra-claim-wrong-schedule'),
          { run: false, reason: 'gone' },
        );
        const withoutSchedule = await makeJob();
        assert.deepEqual(
          await claim(withoutSchedule, scheduleId, 'kestra-claim-no-schedule'),
          { run: false, reason: 'gone' },
        );
        assert.equal(await scheduleCount(withoutSchedule.jobId), 0);

        const executionId = randomUUID();
        await admin(
          `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,
            folder_path,run_subject)
           VALUES($1,$2,1,'start',$3,$4,(SELECT requested_by FROM cc.jobs WHERE job_id=$2))`,
          [
            executionId,
            job.jobId,
            `kestra-running-${randomUUID()}`,
            `${job.jobId}/${executionId}`,
          ],
        );
        const overlapId = `kestra-overlap-${randomUUID()}`;
        assert.deepEqual(await claim(job, scheduleId, overlapId), {
          run: false,
          reason: 'overlap',
        });
        assert.deepEqual(await claim(job, scheduleId, overlapId), {
          run: false,
          reason: 'overlap',
        });
        const skips = await admin(
          `SELECT schedule_id,reason,due_at FROM cc.job_schedule_skips
           WHERE schedule_id=$1`,
          [scheduleId],
        );
        assert.equal(skips.length, 1);
        assert.equal(skips[0].reason, 'overlap');
        assert.equal(skips[0].schedule_id, scheduleId);
        assert.equal(skips[0].due_at.toISOString(), '2026-12-15T14:30:00.000Z');

        await call(
          'SELECT cc.finalize_job_execution($1,$2,$3,$4,$5,$6) AS result',
          [customerId, executionId, 'failed', 0, 0, 'permission-changed'],
        );
        assert.deepEqual(
          await claim(job, scheduleId, `kestra-after-${randomUUID()}`),
          { run: true },
        );
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::int AS count FROM cc.job_schedule_skips WHERE schedule_id=$1',
              [scheduleId],
            )
          ).count,
          1,
        );

        await setEnabled(requester, job, false);
        assert.deepEqual(
          await claim(job, scheduleId, `kestra-paused-${randomUUID()}`),
          { run: false, reason: 'paused' },
        );
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::int AS count FROM cc.job_schedule_skips WHERE schedule_id=$1',
              [scheduleId],
            )
          ).count,
          1,
        );

        await setEnabled(requester, job, true);
        await admin(
          `UPDATE cc.job_schedules SET
            start_date=(clock_timestamp() AT TIME ZONE timezone)::date - 10,
            end_date=(clock_timestamp() AT TIME ZONE timezone)::date - 1
           WHERE schedule_id=$1`,
          [scheduleId],
        );
        assert.deepEqual(
          await claim(job, scheduleId, `kestra-ended-${randomUUID()}`),
          { run: false, reason: 'ended' },
        );
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::int AS count FROM cc.job_schedule_skips WHERE schedule_id=$1',
              [scheduleId],
            )
          ).count,
          1,
        );
      },
    );

    await check(
      'a schedule trigger creates one schedule execution; a schedule trigger without a schedule row creates none (Rulings 3, 5, G6)',
      async () => {
        const job = await makeJob();
        const created = await create(requester, job);
        const first = await begin(job, 'schedule', 'kestra-schedule-1');
        assert.equal(first.failure, undefined);
        assert.equal(first.number, 1);
        assert.match(first.executionId, /^[a-f0-9-]{36}$/);
        const row = await adminRow(
          `SELECT trigger,status,failure,folder_path FROM cc.job_executions
           WHERE execution_id=$1`,
          [first.executionId],
        );
        assert.equal(row.trigger, 'schedule');
        assert.equal(row.status, 'queued');
        assert.equal(row.failure, null);
        assert.equal(row.folder_path, `${job.jobId}/${first.executionId}`);
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::int AS count FROM cc.job_execution_steps WHERE execution_id=$1',
              [first.executionId],
            )
          ).count,
          1,
        );
        assert.equal(
          (await read(requester, job)).scheduleId,
          created.schedule.scheduleId,
        );

        const noSchedule = await makeJob();
        await assert.rejects(
          begin(noSchedule, 'schedule', 'kestra-no-schedule'),
          (error) => error.code === '22023',
        );
        assert.equal(await executionCount(noSchedule.jobId), 0);
      },
    );

    await check(
      'scheduled full sync runs ignore a newer one-off job while a one-off start of the older job stays superseded (Ruling 3, G12)',
      async () => {
        for (const type of ['deviceFullSync', 'userFullSync']) {
          const older = await makeJob({ type });
          await create(requester, older);
          await makeJob({ type });
          const scheduled = await begin(
            older,
            'schedule',
            `kestra-${type}-schedule`,
          );
          assert.equal(scheduled.failure, undefined, type);
          assert.ok(scheduled.executionId, type);
          await rejectDetail(
            begin(older, 'start', `kestra-${type}-start`),
            'job-superseded',
          );
        }
      },
    );

    await check(
      'revalidation refuses a revoked grant and a disabled principal, creates the failed row, and pauses the schedule (Rulings 6, 7, 8, G7, G8)',
      async () => {
        // FX-6: the revoked, disabled, and refused fixtures pass create_job_schedule and begin
        // until the named revocation below, so each starts with the confirm-route grants of its
        // device update job (`annotated-location` needs devices:read, bulk-actions, and write).
        const revoked = await principal('revoked-schedule', [
          'devices:read',
          'devices:bulk-actions',
          'devices:write',
        ]);
        const job = await makeJob({ requestedBy: revoked });
        const created = await create(revoked, job);
        const scheduleId = created.schedule.scheduleId;
        await admin(
          'UPDATE cc.job_schedules SET changed_by=$2 WHERE schedule_id=$1',
          [scheduleId, platformAdmin],
        );
        await admin(
          "DELETE FROM cc.application_grants WHERE principal_id=$1 AND action='devices:read'",
          [revoked],
        );
        const refused = await begin(job, 'schedule', 'kestra-revoked-1');
        assert.equal(refused.failure, 'permission-changed');
        const row = await adminRow(
          `SELECT trigger,status,failure,success_count,failure_count,folder_path
           FROM cc.job_executions WHERE execution_id=$1`,
          [refused.executionId],
        );
        assert.equal(row.trigger, 'schedule');
        assert.equal(row.status, 'queued');
        assert.equal(row.failure, 'permission-changed');
        assert.equal(row.success_count, 0);
        assert.equal(row.failure_count, 0);
        assert.equal(row.folder_path, `${job.jobId}/${refused.executionId}`);
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::int AS count FROM cc.job_execution_steps WHERE execution_id=$1',
              [refused.executionId],
            )
          ).count,
          1,
        );
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::int AS count FROM cc.job_execution_batches WHERE execution_id=$1',
              [refused.executionId],
            )
          ).count,
          0,
        );
        const paused = await adminRow(
          'SELECT enabled,paused_reason,changed_by FROM cc.job_schedules WHERE schedule_id=$1',
          [scheduleId],
        );
        assert.deepEqual(paused, {
          enabled: false,
          paused_reason: 'permission-changed',
          changed_by: platformAdmin,
        });
        assert.deepEqual(await claim(job, scheduleId, 'kestra-after-pause'), {
          run: false,
          reason: 'paused',
        });
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::int AS count FROM cc.job_schedule_skips WHERE schedule_id=$1',
              [scheduleId],
            )
          ).count,
          0,
        );
        const replay = await begin(job, 'schedule', 'kestra-revoked-1');
        assert.equal(replay.failure, 'permission-changed');
        assert.equal(replay.executionId, refused.executionId);
        assert.equal(await executionCount(job.jobId), 1);

        const disabled = await principal('disabled-schedule', [
          'devices:read',
          'devices:bulk-actions',
          'devices:write',
        ]);
        const disabledJob = await makeJob({ requestedBy: disabled });
        const disabledSchedule = await create(disabled, disabledJob);
        await admin(
          'UPDATE cc.application_principals SET enabled=false WHERE id=$1',
          [disabled],
        );
        const disabledRefused = await begin(
          disabledJob,
          'schedule',
          'kestra-disabled-1',
        );
        assert.equal(disabledRefused.failure, 'permission-changed');
        assert.equal(
          (
            await adminRow(
              'SELECT enabled,paused_reason FROM cc.job_schedules WHERE job_id=$1',
              [disabledJob.jobId],
            )
          ).paused_reason,
          'permission-changed',
        );
        assert.deepEqual(
          await claim(
            disabledJob,
            disabledSchedule.schedule.scheduleId,
            'kestra-disabled-claim',
          ),
          { run: false, reason: 'paused' },
        );

        const starter = await principal('refused-start', [
          'devices:read',
          'devices:bulk-actions',
          'devices:write',
        ]);
        const startJob = await makeJob({ requestedBy: starter });
        await admin(
          "DELETE FROM cc.application_grants WHERE principal_id=$1 AND action='devices:read'",
          [starter],
        );
        const startRefused = await begin(
          startJob,
          'start',
          'kestra-refused-start',
        );
        assert.equal(startRefused.failure, 'permission-changed');
        assert.equal(
          (
            await adminRow(
              'SELECT trigger,failure FROM cc.job_executions WHERE execution_id=$1',
              [startRefused.executionId],
            )
          ).trigger,
          'start',
        );
        assert.equal(await scheduleCount(startJob.jobId), 0);
      },
    );

    for (const [action, type, permission] of [
      ['annotated-location', 'deviceUpdate', 'devices:write'],
      ['reboot', 'deviceCommand', 'devices:commands'],
      ['wipe-users', 'deviceCommand', 'devices:wipe'],
      ['powerwash', 'deviceCommand', 'devices:wipe'],
      ['disable', 'deviceStatus', 'devices:status'],
      ['reenable', 'deviceStatus', 'devices:status'],
      ['deprovision', 'deviceStatus', 'devices:deprovision'],
    ]) {
      await check(
        `run revalidation requires devices:bulk-actions and ${permission} for ${action} (${type})`,
        async () => {
          const admittedSubject = await principal(`write-${action}-ok`, [
            'devices:read',
            'devices:bulk-actions',
            permission,
          ]);
          const admittedJob = await makeJob({
            type,
            action,
            requestedBy: admittedSubject,
          });
          const admitted = await begin(
            admittedJob,
            'start',
            `kestra-write-ok-${action}-${randomUUID()}`,
          );
          assert.equal(
            admitted.failure,
            undefined,
            `${action}: admitted with devices:bulk-actions and ${permission}`,
          );

          const noActionSubject = await principal(`write-${action}-no-action`, [
            'devices:read',
            'devices:bulk-actions',
          ]);
          const noActionJob = await makeJob({
            type,
            action,
            requestedBy: noActionSubject,
          });
          const noAction = await begin(
            noActionJob,
            'start',
            `kestra-write-no-action-${action}-${randomUUID()}`,
          );
          assert.equal(
            noAction.failure,
            'permission-changed',
            `${action}: refused without ${permission}`,
          );

          const noBulkSubject = await principal(`write-${action}-no-bulk`, [
            'devices:read',
            permission,
          ]);
          const noBulkJob = await makeJob({
            type,
            action,
            requestedBy: noBulkSubject,
          });
          const noBulk = await begin(
            noBulkJob,
            'start',
            `kestra-write-no-bulk-${action}-${randomUUID()}`,
          );
          assert.equal(
            noBulk.failure,
            'permission-changed',
            `${action}: refused without devices:bulk-actions`,
          );
        },
      );
    }

    await check(
      'a scheduled reboot run refuses and pauses its schedule when its creator loses devices:commands',
      async () => {
        const creator = await principal('scheduled-reboot-creator', [
          'devices:read',
          'devices:bulk-actions',
          'devices:commands',
        ]);
        const job = await makeJob({
          type: 'deviceCommand',
          action: 'reboot',
          requestedBy: creator,
        });
        const created = await create(creator, job);
        await admin(
          "DELETE FROM cc.application_grants WHERE principal_id=$1 AND action='devices:commands'",
          [creator],
        );
        const refused = await begin(
          job,
          'schedule',
          `kestra-scheduled-reboot-${randomUUID()}`,
        );
        assert.equal(refused.failure, 'permission-changed');
        assert.deepEqual(
          await adminRow(
            'SELECT enabled,paused_reason FROM cc.job_schedules WHERE schedule_id=$1',
            [created.schedule.scheduleId],
          ),
          { enabled: false, paused_reason: 'permission-changed' },
        );
      },
    );

    await check(
      'a scheduled device update run refuses and pauses its schedule when its creator loses devices:write',
      async () => {
        const creator = await principal('scheduled-update-creator', [
          'devices:read',
          'devices:bulk-actions',
          'devices:write',
        ]);
        const job = await makeJob({
          type: 'deviceUpdate',
          action: 'annotated-location',
          requestedBy: creator,
        });
        const created = await create(creator, job);
        await admin(
          "DELETE FROM cc.application_grants WHERE principal_id=$1 AND action='devices:write'",
          [creator],
        );
        const refused = await begin(
          job,
          'schedule',
          `kestra-scheduled-update-${randomUUID()}`,
        );
        assert.equal(refused.failure, 'permission-changed');
        assert.deepEqual(
          await adminRow(
            'SELECT enabled,paused_reason FROM cc.job_schedules WHERE schedule_id=$1',
            [created.schedule.scheduleId],
          ),
          { enabled: false, paused_reason: 'permission-changed' },
        );
      },
    );

    await check(
      'a scheduled export run refuses and pauses its schedule without devices:bulk-actions coverage',
      async () => {
        const creator = await principal('scheduled-export-creator', [
          'devices:read',
          'devices:bulk-actions',
          'devices:export',
        ]);
        const job = await makeJob({
          type: 'deviceExport',
          requestedBy: creator,
        });
        const created = await create(creator, job);
        await admin(
          "DELETE FROM cc.application_grants WHERE principal_id=$1 AND action='devices:bulk-actions'",
          [creator],
        );
        const refused = await begin(
          job,
          'schedule',
          `kestra-scheduled-export-${randomUUID()}`,
        );
        assert.equal(refused.failure, 'permission-changed');
        assert.deepEqual(
          await adminRow(
            'SELECT enabled,paused_reason FROM cc.job_schedules WHERE schedule_id=$1',
            [created.schedule.scheduleId],
          ),
          { enabled: false, paused_reason: 'permission-changed' },
        );
      },
    );

    await check(
      'create_job_schedule refuses forbidden for a reboot job whose creator lacks devices:commands',
      async () => {
        const creator = await principal('reboot-schedule-no-commands', [
          'devices:read',
          'devices:bulk-actions',
        ]);
        const job = await makeJob({
          type: 'deviceCommand',
          action: 'reboot',
          requestedBy: creator,
        });
        await rejectDetail(create(creator, job), 'forbidden');
        assert.equal(await scheduleCount(job.jobId), 0);
      },
    );

    await check(
      'a system full sync schedule and one unchanged coverage row keep their admission',
      async () => {
        const seeded = await call(
          'SELECT cc.ensure_system_schedules(NULL) AS result',
        );
        assert.equal(seeded.ready, true);
        const deviceEntry = seeded.created.find(
          (entry) => entry.type === 'deviceFullSync',
        );
        assert.ok(deviceEntry);
        for (const entry of seeded.created) jobs.push(entry.jobId);
        const systemRun = await begin(
          { jobId: deviceEntry.jobId },
          'schedule',
          `kestra-system-fence-${randomUUID()}`,
        );
        assert.equal(systemRun.failure, undefined);

        const job = await makeJob({ type: 'deviceFullSync' });
        await create(requester, job);
        const admitted = await begin(
          job,
          'schedule',
          `kestra-coverage-fence-${randomUUID()}`,
        );
        assert.equal(admitted.failure, undefined);

        const row = await adminRow(
          `SELECT requires_write_capable,coverage_all_actions FROM cc.job_type_kinds
           WHERE type='deviceFullSync'`,
        );
        assert.deepEqual(row, {
          requires_write_capable: false,
          coverage_all_actions: null,
        });
        assert.deepEqual(
          (
            await admin(
              `SELECT type FROM cc.job_type_kinds WHERE requires_write_capable
               ORDER BY type`,
            )
          ).map((entry) => entry.type),
          ['deviceCommand', 'deviceStatus', 'deviceUpdate'],
        );
        assert.deepEqual(
          (
            await adminRow(
              "SELECT coverage_all_actions FROM cc.job_type_kinds WHERE type='deviceExport'",
            )
          ).coverage_all_actions,
          ['devices:read', 'devices:bulk-actions', 'devices:export'],
        );
      },
    );

    await check(
      'revalidation reads a scoped target path, the current permission version, and the schedule creator (Rulings 6, 9, 10, G7, G9, G10)',
      async () => {
        const roleId = randomUUID();
        const collectionId = randomUUID();
        const assignmentId = randomUUID();
        const path = '/OrgUnits/fixture-scope';
        const scoped = await principal('scoped-schedule');
        await admin('INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)', [
          roleId,
          `schedule-scope-${roleId}`,
        ]);
        await admin(
          "INSERT INTO cc.access_role_actions(role_id,action) VALUES($1,'devices:read')",
          [roleId],
        );
        await admin(
          'INSERT INTO cc.org_unit_collections(collection_id,customer_id,name) VALUES($1,$2,$3)',
          [collectionId, customerId, `schedule-scope-${collectionId}`],
        );
        await admin(
          'INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id) VALUES($1,$2,$3,$4)',
          [assignmentId, scoped, roleId, collectionId],
        );
        try {
          await admin(
            "INSERT INTO cc.access_scope_paths(principal_id,action,org_unit_path,assignment_id) VALUES($1,'devices:read',$2,$3)",
            [scoped, path, assignmentId],
          );
          const job = await makeJob({
            type: 'deviceFullSync',
            requestedBy: scoped,
          });
          await admin(
            'UPDATE cc.jobs SET target_org_unit_paths=ARRAY[$1]::text[] WHERE job_id=$2',
            [path, job.jobId],
          );
          await create(scoped, job);
          const admitted = await begin(job, 'schedule', 'kestra-scope-ok');
          assert.equal(admitted.failure, undefined);
          await admin(
            'DELETE FROM cc.access_scope_paths WHERE principal_id=$1 AND org_unit_path=$2',
            [scoped, path],
          );
          const refused = await begin(job, 'schedule', 'kestra-scope-refused');
          assert.equal(refused.failure, 'permission-changed');
          assert.equal(
            (
              await adminRow(
                'SELECT paused_reason FROM cc.job_schedules WHERE job_id=$1',
                [job.jobId],
              )
            ).paused_reason,
            'permission-changed',
          );
        } finally {
          await clearAccessRows(
            admin,
            {
              principals: [scoped],
              roles: [roleId],
              collections: [collectionId],
              assignments: [assignmentId],
            },
            { ignoreErrors: true },
          );
        }

        // FX-6: the versioned fixture and the schedule creator start with the confirm-route
        // grants of the device update job (`annotated-location` needs read, bulk-actions, write).
        const versioned = await principal('versioned-schedule', [
          'devices:read',
          'devices:bulk-actions',
          'devices:write',
        ]);
        const versionJob = await makeJob({ requestedBy: versioned });
        await create(versioned, versionJob);
        await admin(
          'UPDATE cc.application_principals SET permission_version=2 WHERE id=$1',
          [versioned],
        );
        const versionRun = await begin(
          versionJob,
          'schedule',
          'kestra-version-2',
        );
        assert.equal(versionRun.failure, undefined);
        assert.ok(versionRun.executionId);

        const owner = await principal('job-owner', ['devices:read']);
        const creator = await principal('schedule-creator', [
          'devices:read',
          'devices:bulk-actions',
          'devices:write',
          'jobs:manage',
        ]);
        const creatorJob = await makeJob({ requestedBy: owner });
        await create(creator, creatorJob);
        await admin(
          "DELETE FROM cc.application_grants WHERE principal_id=$1 AND action='devices:read'",
          [owner],
        );
        const creatorRun = await begin(
          creatorJob,
          'schedule',
          'kestra-creator-ok',
        );
        assert.equal(creatorRun.failure, undefined);
        await admin(
          "DELETE FROM cc.application_grants WHERE principal_id=$1 AND action='devices:read'",
          [creator],
        );
        const creatorRefused = await begin(
          creatorJob,
          'schedule',
          'kestra-creator-refused',
        );
        assert.equal(creatorRefused.failure, 'permission-changed');
      },
    );

    await check(
      'a fresh seed creates no due schedule and no job execution',
      async () => {
        // Earlier suites in the same database leave device and user sync history for this
        // customer, so a projection can start at `ready` here and at `never` on a fresh
        // database. The seed must leave both projections as it found them.
        const deviceBefore = await call(
          'SELECT cc.device_sync_projection($1) AS result',
          [customerId],
        );
        const userBefore = await call(
          'SELECT cc.user_sync_projection($1) AS result',
          [customerId],
        );
        const seeded = await call(
          'SELECT cc.ensure_system_schedules(NULL) AS result',
        );
        assert.equal(seeded.ready, true);
        assert.equal(seeded.created.length, 2);
        const seededIds = seeded.created.map((entry) => entry.jobId);
        for (const id of seededIds) jobs.push(id);
        for (const entry of seeded.created) {
          const created = new Date(entry.createdOn);
          assert.ok(Number.isFinite(created.getTime()));
          const next = nextRunOfSchedule(entry.schedule, created);
          assert.ok(
            next !== null && Date.parse(next) > created.getTime(),
            `the seeded ${entry.type} schedule is not due at seed time`,
          );
        }
        const counts = await adminRow(
          `SELECT
             (SELECT count(*)::int FROM cc.job_executions e
               WHERE e.job_id=ANY($1::uuid[])) AS executions,
             (SELECT count(*)::int FROM cc.job_publications p
               WHERE p.job_id=ANY($1::uuid[])) AS publications,
             (SELECT count(*)::int FROM cc.job_schedule_skips k
               JOIN cc.job_schedules s ON s.schedule_id=k.schedule_id
               WHERE s.job_id=ANY($1::uuid[])) AS skips`,
          [seededIds],
        );
        assert.equal(counts.executions, 0, 'the seed creates no job execution');
        assert.equal(
          counts.publications,
          0,
          'the seed publishes no job change',
        );
        assert.equal(counts.skips, 0, 'the seed records no schedule skip');
        const device = await call(
          'SELECT cc.device_sync_projection($1) AS result',
          [customerId],
        );
        assert.deepEqual(
          device,
          deviceBefore,
          'the seed changes the device sync projection',
        );
        const user = await call(
          'SELECT cc.user_sync_projection($1) AS result',
          [customerId],
        );
        assert.deepEqual(
          user,
          userBefore,
          'the seed changes the user sync projection',
        );
        const jobId = randomUUID();
        const started = await call(
          'SELECT cc.create_full_sync_job($1,$2,$3,$4,$5,$6,$7,$8) AS result',
          [
            requester,
            1,
            customerId,
            jobId,
            'deviceFullSync',
            'job_execution',
            randomUUID(),
            null,
          ],
        );
        jobs.push(started.jobId);
        assert.equal(started.jobId, jobId);

        // A failed operator run stays visible when a seed job is newer than it. The seed job
        // names no failure requester.
        const deviceRun = await begin(
          { jobId },
          'start',
          'kestra-fresh-visible-device',
        );
        await admin(
          `UPDATE cc.job_executions SET status='failed', failure='network-failure',
             finished_at=clock_timestamp() WHERE execution_id=$1`,
          [deviceRun.executionId],
        );
        await admin(
          `UPDATE cc.jobs SET created_at=clock_timestamp()-interval '1 minute'
             WHERE job_id=$1`,
          [jobId],
        );
        const deviceVisible = await call(
          'SELECT cc.read_device_sync($1,$2) AS result',
          [requester, 1],
        );
        assert.equal(deviceVisible.status, 'failed');
        assert.equal(deviceVisible.failure, 'network-failure');

        const userJobId = randomUUID();
        const userStarted = await call(
          'SELECT cc.create_full_sync_job($1,$2,$3,$4,$5,$6,$7,$8) AS result',
          [
            requester,
            1,
            customerId,
            userJobId,
            'userFullSync',
            'job_execution',
            randomUUID(),
            null,
          ],
        );
        jobs.push(userStarted.jobId);
        assert.equal(userStarted.jobId, userJobId);
        const userRun = await begin(
          { jobId: userJobId },
          'start',
          'kestra-fresh-visible-user',
        );
        await admin(
          `UPDATE cc.job_executions SET status='failed', failure='network-failure',
             finished_at=clock_timestamp() WHERE execution_id=$1`,
          [userRun.executionId],
        );
        await admin(
          `UPDATE cc.jobs SET created_at=clock_timestamp()-interval '1 minute'
             WHERE job_id=$1`,
          [userJobId],
        );
        const userVisible = await call(
          'SELECT cc.read_user_sync($1,$2) AS result',
          [requester, 1],
        );
        assert.equal(userVisible.status, 'failed');
        assert.equal(userVisible.failure, 'network-failure');
      },
    );

    await check(
      'the system schedules seed once, reject delete and end dates, pause and resume, and skip the run-time check (Ruling 11)',
      async () => {
        const seeded = await call(
          'SELECT cc.ensure_system_schedules(NULL) AS result',
        );
        assert.equal(seeded.ready, true);
        assert.equal(seeded.created.length, 2);
        const entries = seeded.created.sort((left, right) =>
          left.type.localeCompare(right.type),
        );
        assert.deepEqual(
          entries.map((entry) => entry.type),
          ['deviceFullSync', 'userFullSync'],
        );
        for (const entry of entries) jobs.push(entry.jobId);
        const rows = await admin(
          `SELECT j.type,j.target_org_unit_paths,s.system,s.end_date,
            to_char(s.run_time,'HH24:MI') AS run_time,
            s.timezone,s.enabled,s.start_date
           FROM cc.job_schedules s JOIN cc.jobs j ON j.job_id=s.job_id
           WHERE s.system ORDER BY j.type`,
        );
        assert.equal(rows.length, 2);
        assert.equal(rows[0].type, 'deviceFullSync');
        assert.equal(rows[0].target_org_unit_paths, null);
        assert.equal(rows[0].system, true);
        assert.equal(rows[0].end_date, null);
        assert.equal(rows[0].run_time, '02:00');
        assert.equal(rows[0].timezone, 'America/New_York');
        assert.equal(rows[0].enabled, true);
        assert.equal(rows[1].type, 'userFullSync');
        assert.equal(rows[1].target_org_unit_paths, null);
        assert.equal(rows[1].system, true);
        assert.equal(rows[1].end_date, null);
        assert.equal(rows[1].run_time, '03:00');
        assert.equal(rows[1].timezone, 'America/New_York');
        assert.equal(rows[1].enabled, true);
        const today = await adminRow(
          "SELECT (clock_timestamp() AT TIME ZONE 'America/New_York')::date AS date",
        );
        for (const row of rows)
          assert.ok(
            row.start_date.getTime() === today.date.getTime() ||
              row.start_date.getTime() === today.date.getTime() - 86_400_000,
            'the seed starts on the local install date',
          );

        const again = await call(
          'SELECT cc.ensure_system_schedules(NULL) AS result',
        );
        assert.deepEqual(again, { ready: true, created: [] });
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::int AS count FROM cc.job_schedules WHERE system',
            )
          ).count,
          2,
        );
        const reserved = await adminRow(
          `SELECT id,enabled,permission_version,permissions FROM cc.application_principals
           WHERE issuer='campus-commander' AND subject='reserved-campus-commander'`,
        );
        assert.equal(reserved.enabled, false);
        assert.equal(reserved.permission_version, 1);
        assert.deepEqual(reserved.permissions, []);
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::int AS count FROM cc.application_grants WHERE principal_id=$1',
              [reserved.id],
            )
          ).count,
          0,
        );
        assert.equal(
          (
            await adminRow(
              `SELECT count(*)::int AS count FROM cc.job_schedules s
                 JOIN cc.jobs j ON j.job_id=s.job_id
                WHERE s.system AND j.requested_by=$1 AND s.created_by=$1`,
              [reserved.id],
            )
          ).count,
          2,
        );

        const deviceEntry = entries.find(
          (entry) => entry.type === 'deviceFullSync',
        );
        const deviceJob = { displayId: deviceEntry.displayId };
        await rejectDetail(
          remove(platformAdmin, deviceJob),
          'schedule-protected',
        );
        await rejectDetail(remove(manager, deviceJob), 'schedule-protected');
        await rejectDetail(remove(reader, deviceJob), 'schedule-protected');
        await rejectDetail(change(reader, deviceJob), 'forbidden');
        await rejectDetail(setEnabled(reader, deviceJob, false), 'forbidden');
        await rejectCode(
          change(platformAdmin, deviceJob, { endDate: '2030-01-01' }),
          '22023',
        );
        assert.equal(
          (
            await adminRow(
              'SELECT end_date,enabled FROM cc.job_schedules WHERE job_id=$1',
              [deviceEntry.jobId],
            )
          ).end_date,
          null,
        );

        await setEnabled(platformAdmin, deviceJob, false);
        assert.deepEqual(
          await claim(
            { jobId: deviceEntry.jobId },
            deviceEntry.schedule.scheduleId,
            'kestra-system-paused',
          ),
          { run: false, reason: 'paused' },
        );
        await setEnabled(platformAdmin, deviceJob, true);
        const admitted = await begin(
          { jobId: deviceEntry.jobId },
          'schedule',
          'kestra-system-device',
        );
        assert.equal(admitted.failure, undefined);
        assert.ok(admitted.executionId);
      },
    );

    await check(
      'each schedule takes the next SCH display ID and its identity columns refuse change (G5)',
      async () => {
        const job = await makeJob();
        const created = await create(requester, job);
        const scheduleId = created.schedule.scheduleId;
        const first = await adminRow(
          `SELECT s.display_number, cc.job_display_id('SCH',s.display_number) AS display_id
           FROM cc.job_schedules s WHERE s.schedule_id=$1`,
          [scheduleId],
        );
        assert.ok(Number(first.display_number) >= 1);
        assert.match(first.display_id, /^SCH-\d{3,}$/);
        const nextJob = await makeJob();
        const secondCreated = await create(requester, nextJob);
        const second = await adminRow(
          `SELECT s.display_number, cc.job_display_id('SCH',s.display_number) AS display_id
           FROM cc.job_schedules s WHERE s.schedule_id=$1`,
          [secondCreated.schedule.scheduleId],
        );
        assert.ok(Number(second.display_number) > Number(first.display_number));
        assert.match(second.display_id, /^SCH-\d{3,}$/);
        await rejectCode(
          admin(
            'UPDATE cc.job_schedules SET display_number=display_number+1000 WHERE schedule_id=$1',
            [scheduleId],
          ),
          '22023',
        );
        await rejectCode(
          admin('UPDATE cc.job_schedules SET job_id=$2 WHERE schedule_id=$1', [
            scheduleId,
            nextJob.jobId,
          ]),
          '22023',
        );
        await rejectCode(
          admin(
            'UPDATE cc.job_schedules SET created_by=$2 WHERE schedule_id=$1',
            [scheduleId, platformAdmin],
          ),
          '22023',
        );
        await rejectCode(
          admin(
            "UPDATE cc.job_schedules SET created_at=created_at+interval '1 second' WHERE schedule_id=$1",
            [scheduleId],
          ),
          '22023',
        );
        await rejectCode(
          admin(
            'UPDATE cc.job_schedules SET schedule_id=gen_random_uuid() WHERE schedule_id=$1',
            [scheduleId],
          ),
          '22023',
        );
      },
    );

    await check(
      'a pause records paused_by and paused_at, a resume clears both, and each write publishes one change (G6, G13)',
      async () => {
        const job = await makeJob();
        const revisions = async () =>
          Number(
            (
              await adminRow('SELECT revision FROM cc.jobs WHERE job_id=$1', [
                job.jobId,
              ])
            ).revision,
          );
        const publications = async () =>
          (
            await adminRow(
              'SELECT count(*)::int AS count FROM cc.job_publications WHERE job_id=$1',
              [job.jobId],
            )
          ).count;
        const revisionBefore = await revisions();
        const created = await create(requester, job);
        assert.equal(await publications(), 1, 'create publishes one change');
        assert.equal(await revisions(), revisionBefore + 1);
        await change(requester, job, { runTime: '10:15' });
        assert.equal(await publications(), 2, 'change publishes one change');
        assert.equal(await revisions(), revisionBefore + 2);
        await setEnabled(platformAdmin, job, false);
        let row = await adminRow(
          `SELECT enabled, paused_by, paused_at, changed_by
           FROM cc.job_schedules WHERE schedule_id=$1`,
          [created.schedule.scheduleId],
        );
        assert.equal(row.enabled, false);
        assert.equal(row.paused_by, platformAdmin);
        assert.ok(row.paused_at instanceof Date);
        assert.equal(row.changed_by, platformAdmin);
        assert.equal(await publications(), 3, 'pause publishes one change');
        assert.equal(await revisions(), revisionBefore + 3);
        await setEnabled(platformAdmin, job, true);
        row = await adminRow(
          `SELECT enabled, paused_by, paused_at, changed_by
           FROM cc.job_schedules WHERE schedule_id=$1`,
          [created.schedule.scheduleId],
        );
        assert.equal(row.enabled, true);
        assert.equal(row.paused_by, null);
        assert.equal(row.paused_at, null);
        assert.equal(row.changed_by, platformAdmin);
        assert.equal(await publications(), 4, 'resume publishes one change');
        assert.equal(await revisions(), revisionBefore + 4);
        // The 11b self-pause updates enabled without an actor: paused_by stays null and the
        // trigger stamps paused_at.
        await admin(
          `UPDATE cc.job_schedules SET enabled=false, paused_reason='permission-changed'
           WHERE schedule_id=$1`,
          [created.schedule.scheduleId],
        );
        row = await adminRow(
          `SELECT enabled, paused_by, paused_at FROM cc.job_schedules
           WHERE schedule_id=$1`,
          [created.schedule.scheduleId],
        );
        assert.equal(row.enabled, false);
        assert.equal(row.paused_by, null);
        assert.ok(row.paused_at instanceof Date);
        assert.equal(
          await publications(),
          5,
          'a self-pause publishes one change',
        );
        assert.equal(await revisions(), revisionBefore + 5);
        await remove(requester, job);
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::int AS count FROM cc.job_schedules WHERE job_id=$1 AND deleted_at IS NULL',
              [job.jobId],
            )
          ).count,
          0,
        );
        assert.equal(await publications(), 6, 'delete publishes one change');
        assert.equal(await revisions(), revisionBefore + 6);
      },
    );

    await check(
      'the runtime role reads both schedule tables with reads only, and new or replaced functions refuse another role (G12)',
      async () => {
        assert.equal(
          typeof (
            await runtimeRow(
              'SELECT count(*)::int AS count FROM cc.job_schedules',
            )
          ).count,
          'number',
        );
        assert.equal(
          typeof (
            await runtimeRow(
              'SELECT count(*)::int AS count FROM cc.job_schedule_skips',
            )
          ).count,
          'number',
        );
        await rejectCode(
          runtime.query(
            `INSERT INTO cc.job_schedules(schedule_id,job_id,frequency,run_time,timezone,
               start_date,kestra_flow_id,created_by)
             VALUES(gen_random_uuid(),$1,'daily','00:00','UTC','2020-01-01','x',$2)`,
            [randomUUID(), requester],
          ),
          '42501',
        );
        await rejectCode(
          runtime.query(
            'UPDATE cc.job_schedules SET enabled=enabled WHERE false',
          ),
          '42501',
        );
        await rejectCode(
          runtime.query('DELETE FROM cc.job_schedules WHERE false'),
          '42501',
        );
        await rejectCode(
          runtime.query(
            'UPDATE cc.job_schedule_skips SET reason=reason WHERE false',
          ),
          '42501',
        );
        await rejectCode(
          runtime.query('DELETE FROM cc.job_schedule_skips WHERE false'),
          '42501',
        );
        const names = [
          'enforce_job_schedule_update',
          'record_job_schedule_pause',
          'job_schedule_changed',
          'set_job_schedule_enabled',
          'job_display_id',
        ];
        const privileges = await admin(
          `SELECT p.proname,
             CASE WHEN p.proacl IS NULL THEN true
               ELSE EXISTS(SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee=0) END AS public_exec,
             has_function_privilege('cc-app',p.oid,'EXECUTE') AS app_exec,
             has_function_privilege('cc-kestra',p.oid,'EXECUTE') AS other_exec
           FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
           WHERE n.nspname='cc' AND p.proname=ANY($1::text[])
           ORDER BY p.proname`,
          [names],
        );
        assert.equal(privileges.length, names.length);
        for (const row of privileges) {
          assert.equal(row.public_exec, false, `${row.proname} grants PUBLIC`);
          assert.equal(
            row.app_exec,
            true,
            `${row.proname} grants the runtime role`,
          );
          assert.equal(
            row.other_exec,
            false,
            `${row.proname} refuses another role`,
          );
        }
      },
    );

    await check(
      'a scheduled device confirmation creates its job and schedule in one transaction and a Kestra fault rolls both back (11c2 G2)',
      async () => {
        const [
          { DeviceWriteConfirm },
          { DevicePreviewFiles, devicePreviewJobId },
          { UserPreviewFiles },
          { JobStart },
          { JobSchedulesService },
          { JobScheduleReads },
        ] = await Promise.all([
          load('api/src/app/devices/device-write-confirm.ts'),
          load('api/src/app/devices/device-preview-files.ts'),
          load('api/src/app/users/user-preview-files.ts'),
          load('api/src/app/jobs/job-start.ts'),
          load('api/src/app/jobs/job-schedules.ts'),
          load('api/src/app/jobs/job-schedule-reads.ts'),
        ]);
        const actor = await principal('scheduled-confirm', [
          'devices:read',
          'devices:write',
          'devices:bulk-actions',
          'devices:commands',
          'jobs:read',
        ]);
        const artifactDirectory = await mkdtemp(
          join(tmpdir(), 'cc-jobs-sched-confirm-'),
        );
        try {
          const previews = new DevicePreviewFiles(
            new UserPreviewFiles(artifactDirectory),
          );
          const previewId = randomUUID();
          const digest = 'a'.repeat(64);
          const generation = Number(
            (
              await adminRow(
                'SELECT generation FROM cc.google_connection WHERE customer_id=$1',
                [customerId],
              )
            ).generation,
          );
          const now = new Date();
          const startDate = new Date(now.getTime() + 2 * 86_400_000)
            .toISOString()
            .slice(0, 10);
          const target = {
            ordinal: 0,
            deviceId: 'scheduled-confirm-device',
            serialNumber: 'SN-SCHEDULED',
            orgUnitPath: '/Scheduled',
            observedStatus: 'ACTIVE',
            observedAt: null,
            disposition: 'eligible',
            exclusionReason: null,
          };
          await previews.write(previewId, [target], {
            displayId: 'PV-000001',
            createdBy: actor,
            permissionVersion: 1,
            scopeRevision: 1,
            customerId,
            generation,
            action: 'reboot',
            actionVersion: 1,
            deprovisionReason: null,
            changes: null,
            fieldChanges: 0,
            selected: 1,
            eligible: 1,
            unchanged: 0,
            excluded: 0,
            conflicts: 0,
            oldestObservedAt: null,
            stale: false,
            refreshJobId: null,
            preparedAt: now.toISOString(),
            expiresAt: new Date(now.getTime() + 3_600_000).toISOString(),
            manifestDigest: digest,
          });
          const order = [];
          let failScheduleFlow = true;
          const executionStarts = [];
          const orchestration = {
            async deployJobFlows() {
              order.push('deployJobFlows');
            },
            async putScheduleFlow() {
              order.push('putScheduleFlow');
              if (failScheduleFlow) {
                failScheduleFlow = false;
                throw new Error('Kestra schedule flow upload failed.');
              }
            },
            async deleteScheduleFlow() {
              order.push('deleteScheduleFlow');
            },
            async scheduleFlowMatches() {
              order.push('scheduleFlowMatches');
              return true;
            },
            async startJobExecution(input) {
              executionStarts.push(input);
              return `kestra-${randomUUID()}`;
            },
          };
          const database = {
            connection: {
              query: (text, values) => runtime.query(text, values),
            },
            async transaction(run) {
              await runtime.query('BEGIN');
              try {
                const result = await run(runtime);
                await runtime.query('COMMIT');
                return result;
              } catch (error) {
                await runtime.query('ROLLBACK');
                throw error;
              }
            },
          };
          const jobStart = new JobStart({
            database,
            orchestration,
            location: artifactDirectory,
            installerBatchConcurrency: null,
            workflows: new Map([
              ['deviceUpdate', 'job_execution'],
              ['deviceStatus', 'job_execution'],
              ['deviceCommand', 'job_execution_poll'],
            ]),
          });
          const schedules = new JobSchedulesService(
            { deployment: { phase: 3 } },
            database,
            undefined,
            orchestration,
          );
          const reads = new JobScheduleReads(database);
          const confirmations = new DeviceWriteConfirm(
            database,
            jobStart,
            previews,
            { schedule: { schedules, jobStart }, reads },
          );
          const request = {
            actorId: actor,
            permissionVersion: 1,
            customerId,
            previewId,
            manifestDigest: digest,
            typedPhrase: null,
            schedule: {
              frequency: 'daily',
              runTime: '09:00',
              timeZone: 'America/New_York',
              startDate,
            },
          };
          const baseJobId = devicePreviewJobId(previewId);
          const rowsOf = async (table, key = 'job_id', id = baseJobId) =>
            (
              await adminRow(
                `SELECT count(*)::int AS count FROM cc.${table} WHERE ${key}=$1`,
                [id],
              )
            ).count;
          const configOf = async (id) =>
            JSON.parse(
              await readFile(
                join(artifactDirectory, 'jobs', id, 'jobConfig.json'),
                'utf8',
              ),
            );
          const failed = await confirmations.confirm(request).then(
            () => null,
            (error) => error,
          );
          assert.equal(failed?.getStatus?.(), 503);
          assert.deepEqual(failed?.getResponse?.(), {
            error: 'orchestration-unavailable',
          });
          assert.deepEqual(order, ['deployJobFlows', 'putScheduleFlow']);
          assert.equal(await rowsOf('jobs'), 0, 'no job row after fault');
          assert.equal(
            await rowsOf('job_schedules'),
            0,
            'no schedule row after fault',
          );
          assert.equal(
            await rowsOf('job_executions'),
            0,
            'no execution started',
          );
          assert.ok(
            await previews.summary(previewId),
            'the preview stays visible and unconfirmed',
          );
          const orphanConfig = await configOf(baseJobId);
          assert.equal(orphanConfig.jobId, baseJobId);
          const answer = await confirmations.confirm(request);
          assert.equal(answer.existing, false);
          const committedId = answer.receipt.jobId;
          assert.notEqual(
            committedId,
            baseJobId,
            'the retry creates a new job ID after the rollback',
          );
          assert.equal(
            await rowsOf('jobs', 'job_id', committedId),
            1,
            'one job row under the new ID',
          );
          assert.equal(
            await rowsOf('job_schedules', 'job_id', committedId),
            1,
            'one schedule row under the new ID',
          );
          assert.equal(
            await rowsOf('jobs'),
            0,
            'no row holds the rolled-back job ID',
          );
          assert.equal(
            await rowsOf('job_executions'),
            0,
            'the rolled-back job ID holds no execution',
          );
          assert.equal(
            await rowsOf('job_executions', 'job_id', committedId),
            0,
            'a scheduled confirmation starts no execution',
          );
          assert.equal(executionStarts.length, 0);
          const job = await adminRow(
            `SELECT display_id, kind, type, workflow, status, action, requested_by,
                    correlation_id,
                    to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_on,
                    target_count
               FROM cc.jobs WHERE job_id=$1`,
            [committedId],
          );
          assert.equal(job.kind, 'device-command');
          assert.equal(job.type, 'deviceCommand');
          assert.equal(job.workflow, 'job_execution_poll');
          assert.equal(job.status, 'accepted');
          assert.equal(job.action, 'reboot');
          assert.equal(job.requested_by, actor);
          const schedule = await adminRow(
            `SELECT created_by, frequency, run_time::text AS run_time, timezone,
                    start_date::text AS start_date, enabled, kestra_flow_id
               FROM cc.job_schedules WHERE job_id=$1`,
            [committedId],
          );
          assert.equal(schedule.created_by, actor);
          assert.equal(schedule.frequency, 'daily');
          assert.equal(schedule.run_time, '09:00:00');
          assert.equal(schedule.timezone, 'America/New_York');
          assert.equal(schedule.start_date, startDate);
          assert.equal(schedule.enabled, true);
          assert.match(schedule.kestra_flow_id, /^schedule-/);
          assert.match(answer.receipt.schedule?.displayId ?? '', /^SCH-\d+/);
          assert.equal(answer.receipt.schedule?.job?.displayId, job.display_id);
          const committedConfig = await configOf(committedId);
          assert.equal(committedConfig.jobId, committedId);
          assert.equal(committedConfig.createdBy, actor);
          assert.equal(committedConfig.customerId, customerId);
          assert.equal(committedConfig.type, 'deviceCommand');
          assert.equal(committedConfig.options.action, 'reboot');
          assert.equal(committedConfig.correlationId, job.correlation_id);
          assert.equal(committedConfig.createdOn, job.created_on);
          assert.equal(
            Number(job.target_count),
            committedConfig.data.devices.length,
          );
          assert.deepEqual(Object.keys(committedConfig.data.devices[0]), [
            target.deviceId,
          ]);
          assert.deepEqual(
            await configOf(baseJobId),
            orphanConfig,
            'the rolled-back jobConfig stays unchanged as an orphan',
          );
          const repeat = await confirmations.confirm(request);
          assert.equal(
            repeat.existing,
            true,
            'a repeat answers the stored confirmation',
          );
          assert.equal(repeat.receipt.jobId, committedId);
          assert.equal(
            repeat.receipt.schedule?.displayId,
            answer.receipt.schedule?.displayId,
          );
          // Review R9: expire the preview after the fresh-ID recovery, then replay without the
          // schedule key. The committed candidate must recover before the preview expiry gate and
          // the stored schedule answer must survive.
          const summaryFile = join(
            artifactDirectory,
            'previews',
            previewId,
            'summary.json',
          );
          const summary = JSON.parse(await readFile(summaryFile, 'utf8'));
          summary.expiresAt = new Date(Date.now() - 60_000).toISOString();
          await writeFile(summaryFile, JSON.stringify(summary));
          const { schedule: _omitted, ...keylessRepeat } = request;
          const afterExpiry = await confirmations.confirm(keylessRepeat);
          assert.equal(
            afterExpiry.existing,
            true,
            'a post-expiry replay recovers the committed fresh-ID job',
          );
          assert.equal(afterExpiry.receipt.jobId, committedId);
          assert.equal(
            afterExpiry.receipt.schedule?.displayId,
            answer.receipt.schedule?.displayId,
          );
          assert.equal(
            order.filter((name) => name === 'deployJobFlows').length,
            2,
            'the post-expiry replay uploads no flow',
          );
          assert.ok(
            await previews.summary(previewId),
            'the preview summary file stays readable',
          );
          assert.deepEqual(order.slice(-2), [
            'deployJobFlows',
            'putScheduleFlow',
          ]);
          jobs.push(committedId);
        } finally {
          await rm(artifactDirectory, { recursive: true, force: true });
        }
      },
    );

    await check(
      'S3B2 a scheduled device update move stores the source path and the destination once',
      async () => {
        const [
          { DeviceWriteConfirm },
          { DevicePreviewFiles },
          { UserPreviewFiles },
          { JobStart },
          { JobSchedulesService },
          { JobScheduleReads },
          { previewFreezeSummary },
        ] = await Promise.all([
          load('api/src/app/devices/device-write-confirm.ts'),
          load('api/src/app/devices/device-preview-files.ts'),
          load('api/src/app/users/user-preview-files.ts'),
          load('api/src/app/jobs/job-start.ts'),
          load('api/src/app/jobs/job-schedules.ts'),
          load('api/src/app/jobs/job-schedule-reads.ts'),
          load('api/src/app/devices/device-updates.ts'),
        ]);
        const actor = await principal('scheduled-move', [
          'devices:read',
          'devices:write',
          'devices:bulk-actions',
          'jobs:read',
        ]);
        const artifactDirectory = await mkdtemp(
          join(tmpdir(), 'cc-jobs-sched-move-'),
        );
        try {
          const previews = new DevicePreviewFiles(
            new UserPreviewFiles(artifactDirectory),
          );
          const previewId = randomUUID();
          const digest = 'd'.repeat(64);
          const generation = Number(
            (
              await adminRow(
                'SELECT generation FROM cc.google_connection WHERE customer_id=$1',
                [customerId],
              )
            ).generation,
          );
          const now = new Date();
          const startDate = new Date(now.getTime() + 2 * 86_400_000)
            .toISOString()
            .slice(0, 10);
          const target = {
            ordinal: 0,
            deviceId: 'scheduled-move-device',
            serialNumber: 'SN-MOVE',
            orgUnitPath: '/Schools/Smith',
            observedAt: null,
            disposition: 'eligible',
            exclusionReason: null,
            fields: [
              {
                field: 'orgUnitPath',
                requestedValue: '/Schools/Jones',
                observedValue: '/Schools/Smith',
                baselineValue: '/Schools/Smith',
                disposition: 'eligible',
              },
            ],
          };
          const changes = [
            { field: 'orgUnitPath', mode: 'move', value: '/Schools/Jones' },
          ];
          const summary = previewFreezeSummary({
            displayId: 'PV-000002',
            createdBy: actor,
            permissionVersion: 1,
            customerId: customerId,
            generation,
            scopeRevision: 1,
            action: 'annotated-location',
            actionVersion: 3,
            deprovisionReason: null,
            changes,
            fieldChanges: 1,
            targets: [target],
            outsideAccessCount: 0,
            digest,
            preparedAt: now.toISOString(),
            expiresAt: new Date(now.getTime() + 3_600_000).toISOString(),
            refreshJobId: null,
          });
          await previews.write(previewId, [target], summary);
          const orchestration = {
            async deployJobFlows() {
              return undefined;
            },
            async putScheduleFlow() {
              return undefined;
            },
            async deleteScheduleFlow() {
              return undefined;
            },
            async scheduleFlowMatches() {
              return true;
            },
            async startJobExecution() {
              return `kestra-${randomUUID()}`;
            },
          };
          const database = {
            connection: {
              query: (text, values) => runtime.query(text, values),
            },
            async transaction(run) {
              await runtime.query('BEGIN');
              try {
                const result = await run(runtime);
                await runtime.query('COMMIT');
                return result;
              } catch (error) {
                await runtime.query('ROLLBACK');
                throw error;
              }
            },
          };
          const jobStart = new JobStart({
            database,
            orchestration,
            location: artifactDirectory,
            installerBatchConcurrency: null,
            workflows: new Map([['deviceUpdate', 'job_execution']]),
          });
          const schedules = new JobSchedulesService(
            { deployment: { phase: 3 } },
            database,
            undefined,
            orchestration,
          );
          const reads = new JobScheduleReads(database);
          const confirmations = new DeviceWriteConfirm(
            database,
            jobStart,
            previews,
            { schedule: { schedules, jobStart }, reads },
          );
          const answer = await confirmations.confirm({
            actorId: actor,
            permissionVersion: 1,
            customerId,
            previewId,
            manifestDigest: digest,
            typedPhrase: null,
            schedule: {
              frequency: 'daily',
              runTime: '09:00',
              timeZone: 'America/New_York',
              startDate,
            },
          });
          assert.equal(answer.existing, false);
          jobs.push(answer.receipt.jobId);
          const job = await adminRow(
            'SELECT type,action,target_count,target_org_unit_paths FROM cc.jobs WHERE job_id=$1',
            [answer.receipt.jobId],
          );
          assert.equal(job.type, 'deviceUpdate');
          assert.equal(job.action, 'annotated-location');
          assert.equal(job.target_count, 1);
          assert.deepEqual(job.target_org_unit_paths, [
            '/Schools/Smith',
            '/Schools/Jones',
          ]);
          const config = JSON.parse(
            await readFile(
              join(
                artifactDirectory,
                'jobs',
                answer.receipt.jobId,
                'jobConfig.json',
              ),
              'utf8',
            ),
          );
          assert.deepEqual(config.data.recorded, {
            'scheduled-move-device': {
              orgUnitPath: '/Schools/Smith',
              serialNumber: 'SN-MOVE',
            },
          });
          assert.equal(
            (
              await adminRow(
                'SELECT count(*)::int AS count FROM cc.job_schedules WHERE job_id=$1',
                [answer.receipt.jobId],
              )
            ).count,
            1,
          );
        } finally {
          await rm(artifactDirectory, { recursive: true, force: true });
        }
      },
    );

    await check(
      'a concurrent scheduled export confirmation serializes ownership so one job and one schedule commit (11c2 R6, R8)',
      async () => {
        const [
          { DeviceExports, exportFiles, scheduledExportJobId },
          { JobStart },
          { JobSchedulesService },
          { JobScheduleReads },
          { createJobFileStore },
          { FULL_ACCESS },
        ] = await Promise.all([
          load('api/src/app/devices/device-exports.ts'),
          load('api/src/app/jobs/job-start.ts'),
          load('api/src/app/jobs/job-schedules.ts'),
          load('api/src/app/jobs/job-schedule-reads.ts'),
          load('libs/job-files/src/index.ts'),
          load('api/src/app/entity-kit/entity-scope.ts'),
        ]);
        const actor = await principal('scheduled-export', [
          'devices:read',
          'devices:bulk-actions',
          'devices:export',
          'jobs:read',
        ]);
        const artifactDirectory = await mkdtemp(
          join(tmpdir(), 'cc-jobs-sched-export-'),
        );
        const prefix = `export-concurrent-${randomUUID().slice(0, 8)}`;
        const devices = [`${prefix}-a`, `${prefix}-b`];
        const savedSyncState =
          (await adminRow(
            'SELECT generation, observed_at FROM cc.device_sync_state WHERE customer_id=$1',
            [customerId],
          )) ?? null;
        const connectionRow = await adminRow(
          'SELECT generation FROM cc.google_connection WHERE customer_id=$1',
          [customerId],
        );
        const generation = Number(connectionRow.generation);
        const databaseOf = (client) => ({
          connection: {
            query: (text, values) => client.query(text, values),
          },
          async transaction(run) {
            await client.query('BEGIN');
            try {
              const result = await run(client);
              await client.query('COMMIT');
              return result;
            } catch (error) {
              await client.query('ROLLBACK');
              throw error;
            }
          },
        });
        const files = exportFiles(artifactDirectory, async (location) =>
          createJobFileStore({ location }),
        );
        const cache = {
          async get() {
            return JSON.stringify({
              terms: [],
              groups: [],
              additions: devices,
              exceptions: [],
              changedAt: new Date().toISOString(),
            });
          },
        };
        const current = { customerId, generation };
        const session = {
          identity: {
            id: actor,
            displayName: 'Scheduled export person',
            permissions: [],
            permissionVersion: 1,
            grants: [],
            preferences: {},
          },
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          csrfToken: 'a'.repeat(64),
        };
        const now = new Date();
        const startDate = new Date(now.getTime() + 2 * 86_400_000)
          .toISOString()
          .slice(0, 10);
        const scheduledInput = (tabId, purpose = 'edit') => ({
          gridId: 'devices',
          tabId,
          purpose,
          format: 'csv',
          sort: { field: 'serialNumber', direction: 'asc' },
          columns:
            purpose === 'report' ? ['serialNumber', 'status', 'model'] : [],
          schedule: {
            frequency: 'daily',
            runTime: '09:00',
            timeZone: 'America/New_York',
            startDate,
          },
        });
        const serviceOf = (client, orchestration, launches) => {
          const database = databaseOf(client);
          const jobStart = new JobStart({
            database,
            orchestration,
            location: artifactDirectory,
            installerBatchConcurrency: null,
            workflows: new Map([['deviceExport', 'job_execution']]),
          });
          const schedules = new JobSchedulesService(
            { deployment: { phase: 3 } },
            database,
            undefined,
            orchestration,
          );
          const reads = new JobScheduleReads(database);
          return new DeviceExports(
            database,
            cache,
            files,
            {
              async launch() {
                if (launches) {
                  launches.push('launch');
                  return;
                }
                throw new Error('A scheduled export starts no execution.');
              },
            },
            {
              async sheetExportSubject() {
                throw new Error('The CSV export reads no Sheet.');
              },
            },
            { schedule: { schedules, jobStart }, reads },
          );
        };
        let firstPromise;
        let secondPromise;
        let releasePut;
        try {
          for (const device of devices) {
            await admin(
              `INSERT INTO cc.devices(customer_id,device_id,serial_number,model,org_unit_path,
                last_contact,auto_update_through,status,battery_status,battery_health,battery_reported_at,
                last_entity_sync,removed_at)
                VALUES($1,$2,$3,'Chromebook','/Concurrent',clock_timestamp(),NULL,'ACTIVE',
                'no-report',NULL,NULL,clock_timestamp(),NULL)`,
              [customerId, device, `SN-${device}`],
            );
          }
          await admin(
            `INSERT INTO cc.device_sync_state(customer_id,generation,observed_at)
             VALUES($1,$2,clock_timestamp())
             ON CONFLICT(customer_id) DO UPDATE SET generation=EXCLUDED.generation,
               observed_at=EXCLUDED.observed_at`,
            [customerId, generation],
          );
          const tabId = randomUUID();
          const input = scheduledInput(tabId);
          const baseJobId = scheduledExportJobId(actor, customerId, input);
          let enterPut;
          const entered = new Promise((resolve) => {
            enterPut = resolve;
          });
          const gate = new Promise((resolve) => {
            releasePut = resolve;
          });
          const callsA = [];
          const orchestrationA = {
            async deployJobFlows() {
              callsA.push('deployJobFlows');
            },
            async putScheduleFlow() {
              callsA.push('putScheduleFlow');
              enterPut();
              await gate;
            },
            async deleteScheduleFlow() {
              callsA.push('deleteScheduleFlow');
            },
            async scheduleFlowMatches() {
              return true;
            },
            async startJobExecution() {
              throw new Error('A scheduled export starts no execution.');
            },
          };
          const callsB = [];
          const orchestrationB = {
            async deployJobFlows() {
              callsB.push('deployJobFlows');
            },
            async putScheduleFlow() {
              callsB.push('putScheduleFlow');
            },
            async deleteScheduleFlow() {
              callsB.push('deleteScheduleFlow');
            },
            async scheduleFlowMatches() {
              return true;
            },
            async startJobExecution() {
              throw new Error('A scheduled export starts no execution.');
            },
          };
          const first = serviceOf(runtime, orchestrationA);
          const secondService = serviceOf(second, orchestrationB);
          const runtimePid = (
            await runtime.query('SELECT pg_backend_pid() AS pid')
          ).rows[0].pid;
          const secondPid = (
            await second.query('SELECT pg_backend_pid() AS pid')
          ).rows[0].pid;
          let firstError = null;
          firstPromise = first
            .request(
              session,
              current,
              FULL_ACCESS,
              input,
              '11111111-1111-4111-8111-111111111111',
            )
            .catch((error) => {
              firstError = error;
              return null;
            });
          await Promise.race([entered, firstPromise]);
          if (firstError) throw firstError;
          let secondError = null;
          secondPromise = secondService
            .request(
              session,
              current,
              FULL_ACCESS,
              input,
              '22222222-2222-4222-8222-222222222222',
            )
            .catch((error) => {
              secondError = error;
              return null;
            });
          let blocked = false;
          for (let index = 0; index < 400; index += 1) {
            const row = await adminRow(
              'SELECT $2::int = ANY(pg_blocking_pids($1::int)) AS blocked',
              [secondPid, runtimePid],
            );
            if (row.blocked) {
              blocked = true;
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          assert.equal(
            blocked,
            true,
            'the second confirmation waits on the confirmation identity lock',
          );
          assert.equal(
            (
              await adminRow(
                "SELECT count(*)::int AS count FROM cc.jobs WHERE kind='device-export' AND requested_by=$1",
                [actor],
              )
            ).count,
            0,
            'the held first transaction commits no export job before its upload',
          );
          assert.deepEqual(callsB, [], 'the waiting request creates no flow');
          releasePut();
          const firstAnswer = await firstPromise;
          const secondAnswer = await secondPromise;
          assert.equal(secondError, null);
          assert.equal(firstAnswer.existing, false);
          assert.equal(secondAnswer.existing, true);
          assert.equal(firstAnswer.receipt.jobId, baseJobId);
          assert.equal(secondAnswer.receipt.jobId, firstAnswer.receipt.jobId);
          assert.equal(
            secondAnswer.receipt.displayId,
            firstAnswer.receipt.displayId,
          );
          assert.deepEqual(
            secondAnswer.receipt.schedule,
            firstAnswer.receipt.schedule,
          );
          assert.equal(
            (
              await adminRow(
                "SELECT count(*)::int AS count FROM cc.jobs WHERE kind='device-export' AND requested_by=$1",
                [actor],
              )
            ).count,
            1,
            'one committed export job',
          );
          assert.equal(
            (
              await adminRow(
                'SELECT count(*)::int AS count FROM cc.job_schedules WHERE job_id=$1',
                [firstAnswer.receipt.jobId],
              )
            ).count,
            1,
            'one committed schedule',
          );
          assert.deepEqual(callsA, ['deployJobFlows', 'putScheduleFlow']);
          assert.deepEqual(callsB, []);

          // R8: the same committed confirmation replays without the schedule key and answers the
          // stored job and schedule without another job, schedule, or flow.
          const { schedule: _omitted, ...keyless } = input;
          const keylessReplay = await secondService.request(
            session,
            current,
            FULL_ACCESS,
            keyless,
            '33333333-3333-4333-8333-333333333333',
          );
          assert.equal(keylessReplay.existing, true);
          assert.equal(keylessReplay.receipt.jobId, firstAnswer.receipt.jobId);
          assert.deepEqual(
            keylessReplay.receipt.schedule,
            firstAnswer.receipt.schedule,
          );
          assert.equal(
            (
              await adminRow(
                "SELECT count(*)::int AS count FROM cc.jobs WHERE kind='device-export' AND requested_by=$1",
                [actor],
              )
            ).count,
            1,
            'the keyless replay creates no job',
          );
          assert.deepEqual(callsB, []);

          // Review R10: a keyless repeat that arrives while the first scheduled export upload is
          // held must wait on the confirmation identity lock, then answer the stored job and
          // schedule without a second job, config, flow, or launch. Both export purposes share
          // this branch.
          for (const purpose of ['edit', 'report']) {
            const scenarioTab = randomUUID();
            const scenarioInput = scheduledInput(scenarioTab, purpose);
            const scenarioBase = scheduledExportJobId(
              actor,
              customerId,
              scenarioInput,
            );
            const scenarioJobsBefore = (
              await adminRow(
                "SELECT count(*)::int AS count FROM cc.jobs WHERE kind='device-export' AND requested_by=$1",
                [actor],
              )
            ).count;
            let enterScenario;
            const scenarioEntered = new Promise((resolve) => {
              enterScenario = resolve;
            });
            let releaseScenario;
            const scenarioGate = new Promise((resolve) => {
              releaseScenario = resolve;
            });
            const scenarioCallsA = [];
            const orchestrationScenarioA = {
              async deployJobFlows() {
                scenarioCallsA.push('deployJobFlows');
              },
              async putScheduleFlow() {
                scenarioCallsA.push('putScheduleFlow');
                enterScenario();
                await scenarioGate;
              },
              async deleteScheduleFlow() {
                scenarioCallsA.push('deleteScheduleFlow');
              },
              async scheduleFlowMatches() {
                return true;
              },
              async startJobExecution() {
                throw new Error('A scheduled export starts no execution.');
              },
            };
            const scenarioCallsB = [];
            const orchestrationScenarioB = {
              async deployJobFlows() {
                scenarioCallsB.push('deployJobFlows');
              },
              async putScheduleFlow() {
                scenarioCallsB.push('putScheduleFlow');
              },
              async deleteScheduleFlow() {
                scenarioCallsB.push('deleteScheduleFlow');
              },
              async scheduleFlowMatches() {
                return true;
              },
              async startJobExecution() {
                throw new Error('A scheduled export starts no execution.');
              },
            };
            const launchesA = [];
            const launchesB = [];
            const scenarioFirst = serviceOf(
              runtime,
              orchestrationScenarioA,
              launchesA,
            );
            const scenarioSecond = serviceOf(
              second,
              orchestrationScenarioB,
              launchesB,
            );
            const { schedule: _scenarioOmitted, ...scenarioKeyless } =
              scenarioInput;
            let firstScenarioPromise;
            let secondScenarioPromise;
            let firstScenarioError = null;
            let secondScenarioError = null;
            let secondSettled = false;
            try {
              firstScenarioPromise = scenarioFirst
                .request(
                  session,
                  current,
                  FULL_ACCESS,
                  scenarioInput,
                  randomUUID(),
                )
                .catch((error) => {
                  firstScenarioError = error;
                  return null;
                });
              await Promise.race([scenarioEntered, firstScenarioPromise]);
              if (firstScenarioError) throw firstScenarioError;
              secondScenarioPromise = scenarioSecond
                .request(
                  session,
                  current,
                  FULL_ACCESS,
                  scenarioKeyless,
                  randomUUID(),
                )
                .catch((error) => {
                  secondScenarioError = error;
                  return null;
                })
                .finally(() => {
                  secondSettled = true;
                });
              let scenarioBlocked = false;
              for (let index = 0; index < 400; index += 1) {
                if (secondSettled) break;
                const row = await adminRow(
                  'SELECT $2::int = ANY(pg_blocking_pids($1::int)) AS blocked',
                  [secondPid, runtimePid],
                );
                if (row.blocked) {
                  scenarioBlocked = true;
                  break;
                }
                await new Promise((resolve) => setTimeout(resolve, 25));
              }
              assert.equal(
                scenarioBlocked,
                true,
                `${purpose} keyless repeat waits on the confirmation identity lock`,
              );
              assert.equal(
                (
                  await adminRow(
                    'SELECT count(*)::int AS count FROM cc.jobs WHERE job_id=$1',
                    [scenarioBase],
                  )
                ).count,
                0,
                `${purpose} held first transaction commits no export job before its upload`,
              );
              assert.deepEqual(
                launchesA,
                [],
                `${purpose} scheduled first launches no execution`,
              );
              assert.deepEqual(
                launchesB,
                [],
                `${purpose} keyless repeat launches no execution`,
              );
              assert.deepEqual(
                scenarioCallsB,
                [],
                `${purpose} waiting keyless repeat creates no flow`,
              );
              releaseScenario();
              const [firstScenarioAnswer, secondScenarioAnswer] =
                await Promise.all([
                  firstScenarioPromise,
                  secondScenarioPromise,
                ]);
              assert.equal(firstScenarioError, null);
              assert.equal(secondScenarioError, null);
              assert.ok(firstScenarioAnswer);
              assert.ok(secondScenarioAnswer);
              assert.equal(firstScenarioAnswer.existing, false);
              assert.equal(secondScenarioAnswer.existing, true);
              assert.equal(firstScenarioAnswer.receipt.jobId, scenarioBase);
              assert.equal(
                secondScenarioAnswer.receipt.jobId,
                firstScenarioAnswer.receipt.jobId,
              );
              assert.equal(
                secondScenarioAnswer.receipt.displayId,
                firstScenarioAnswer.receipt.displayId,
              );
              assert.deepEqual(
                secondScenarioAnswer.receipt.schedule,
                firstScenarioAnswer.receipt.schedule,
              );
              assert.equal(
                (
                  await adminRow(
                    'SELECT count(*)::int AS count FROM cc.jobs WHERE job_id=$1',
                    [scenarioBase],
                  )
                ).count,
                1,
                `${purpose} creates one export job at the confirmation identity`,
              );
              assert.equal(
                (
                  await adminRow(
                    "SELECT count(*)::int AS count FROM cc.jobs WHERE kind='device-export' AND requested_by=$1",
                    [actor],
                  )
                ).count,
                scenarioJobsBefore + 1,
                `${purpose} keyless repeat creates no second export job`,
              );
              assert.equal(
                (
                  await adminRow(
                    'SELECT count(*)::int AS count FROM cc.job_schedules WHERE job_id=$1',
                    [scenarioBase],
                  )
                ).count,
                1,
                `${purpose} creates one schedule`,
              );
              assert.deepEqual(launchesA, []);
              assert.deepEqual(launchesB, []);
              assert.deepEqual(scenarioCallsA, [
                'deployJobFlows',
                'putScheduleFlow',
              ]);
              assert.deepEqual(scenarioCallsB, []);
            } finally {
              releaseScenario();
              await Promise.allSettled([
                firstScenarioPromise,
                secondScenarioPromise,
              ]);
            }
          }

          // The genuine rolled-back-orphan control: a failing export upload keeps its base
          // jobConfig orphan, and the retry commits under a fresh attempt ID.
          const retryInput = scheduledInput(randomUUID());
          const retryBase = scheduledExportJobId(actor, customerId, retryInput);
          let failOnce = true;
          const retryCalls = [];
          const orchestrationRetry = {
            async deployJobFlows() {
              retryCalls.push('deployJobFlows');
            },
            async putScheduleFlow() {
              retryCalls.push('putScheduleFlow');
              if (failOnce) {
                failOnce = false;
                throw new Error('Kestra upload refused.');
              }
            },
            async deleteScheduleFlow() {
              retryCalls.push('deleteScheduleFlow');
            },
            async scheduleFlowMatches() {
              return true;
            },
            async startJobExecution() {
              throw new Error('A scheduled export starts no execution.');
            },
          };
          const retryService = serviceOf(runtime, orchestrationRetry);
          const failed = await retryService
            .request(
              session,
              current,
              FULL_ACCESS,
              retryInput,
              '44444444-4444-4444-8444-444444444444',
            )
            .then(
              () => null,
              (error) => error,
            );
          assert.equal(failed?.getStatus?.(), 503);
          assert.deepEqual(failed?.getResponse?.(), {
            error: 'orchestration-unavailable',
          });
          assert.equal(
            (
              await adminRow(
                'SELECT count(*)::int AS count FROM cc.jobs WHERE job_id=$1',
                [retryBase],
              )
            ).count,
            0,
          );
          const orphan = await readFile(
            join(artifactDirectory, 'jobs', retryBase, 'jobConfig.json'),
            'utf8',
          );
          const retried = await retryService.request(
            session,
            current,
            FULL_ACCESS,
            retryInput,
            '55555555-5555-4555-8555-555555555555',
          );
          assert.equal(retried.existing, false);
          assert.notEqual(retried.receipt.jobId, retryBase);
          assert.equal(
            (
              await adminRow(
                'SELECT count(*)::int AS count FROM cc.jobs WHERE job_id=$1',
                [retried.receipt.jobId],
              )
            ).count,
            1,
          );
          assert.equal(
            (
              await adminRow(
                'SELECT count(*)::int AS count FROM cc.job_schedules WHERE job_id=$1',
                [retried.receipt.jobId],
              )
            ).count,
            1,
          );
          assert.equal(
            await readFile(
              join(artifactDirectory, 'jobs', retryBase, 'jobConfig.json'),
              'utf8',
            ),
            orphan,
            'the rolled-back jobConfig stays unchanged as an orphan',
          );
          const retryKeyless = await retryService.request(
            session,
            current,
            FULL_ACCESS,
            (({ schedule: _key, ...rest }) => rest)(retryInput),
            '66666666-6666-4666-8666-666666666666',
          );
          assert.equal(retryKeyless.existing, true);
          assert.equal(retryKeyless.receipt.jobId, retried.receipt.jobId);
          assert.deepEqual(
            retryKeyless.receipt.schedule,
            retried.receipt.schedule,
          );
        } finally {
          releasePut?.();
          await Promise.allSettled([firstPromise, secondPromise]);
          await clearJobs(admin, 'requested_by=$1', [actor]).catch(
            () => undefined,
          );
          for (const device of devices) {
            await admin(
              'DELETE FROM cc.devices WHERE customer_id=$1 AND device_id=$2',
              [customerId, device],
            ).catch(() => undefined);
          }
          if (savedSyncState) {
            await admin(
              'UPDATE cc.device_sync_state SET generation=$2, observed_at=$3 WHERE customer_id=$1',
              [
                customerId,
                savedSyncState.generation,
                savedSyncState.observed_at,
              ],
            ).catch(() => undefined);
          } else {
            await admin(
              'DELETE FROM cc.device_sync_state WHERE customer_id=$1',
              [customerId],
            ).catch(() => undefined);
          }
          await rm(artifactDirectory, { recursive: true, force: true });
        }
      },
    );

    await check(
      'the runtime schedule list applies cc.job_visible and answers own schedules, seeded rows, and the newest run (G1, G2, G7, G8)',
      async () => {
        const { JobScheduleReads } = await load(
          'api/src/app/jobs/job-schedule-reads.ts',
        );
        const database = {
          connection: { query: (text, values) => runtime.query(text, values) },
        };
        const at = new Date('2026-12-13T12:00:00.000Z');
        const scheduleReads = new JobScheduleReads(database, () => at);
        const sessionOf = (id) => ({
          identity: { id, permissionVersion: 1 },
        });
        const job = await makeJob();
        await create(requester, job);
        const firstRun = await begin(job, 'schedule', 'kestra-11c1-read-1');
        const secondRun = await begin(job, 'schedule', 'kestra-11c1-read-2');
        assert.ok(firstRun.executionId);
        assert.ok(secondRun.executionId);
        const newestRun = await adminRow(
          `SELECT number, status FROM cc.job_executions
           WHERE job_id=$1 ORDER BY number DESC LIMIT 1`,
          [job.jobId],
        );
        const ownJob = await makeJob({ requestedBy: outsider });
        await admin(
          `INSERT INTO cc.job_schedules(schedule_id,job_id,frequency,run_time,timezone,
             start_date,enabled,kestra_flow_id,created_by)
           VALUES($1,$2,'daily','09:00','America/New_York','2026-12-01',true,'schedule-own',$3)`,
          [randomUUID(), ownJob.jobId, outsider],
        );
        const seeded = await call(
          'SELECT cc.ensure_system_schedules(NULL) AS result',
        );
        for (const entry of seeded.created) jobs.push(entry.jobId);
        const systemIds = (
          await admin(
            `SELECT cc.job_display_id('SCH',s.display_number) AS display_id
             FROM cc.job_schedules s WHERE s.system ORDER BY s.display_number`,
          )
        ).map((row) => row.display_id);
        assert.ok(systemIds.length >= 2, 'the two seeded rows hold SCH IDs');
        const readerPage = await scheduleReads.list(
          sessionOf(reader),
          customerId,
          {},
        );
        assert.ok(
          readerPage.schedules.some(
            (entry) => entry.job.displayId === ownJob.displayId,
          ),
          'a jobs:read holder sees another person schedule',
        );
        for (const id of systemIds)
          assert.ok(
            readerPage.schedules.some((entry) => entry.displayId === id),
          );
        for (const [label, id] of [
          ['platform admin', platformAdmin],
          ['jobs:manage holder', manager],
        ]) {
          const page = await scheduleReads.list(sessionOf(id), customerId, {});
          const ids = page.schedules.map((entry) => entry.displayId);
          assert.ok(
            page.schedules.some(
              (entry) => entry.job.displayId === ownJob.displayId,
            ),
            `${label} sees another person schedule`,
          );
          for (const displayId of systemIds)
            assert.ok(
              ids.includes(displayId),
              `${label} sees system schedules`,
            );
        }
        const mine = readerPage.schedules.find(
          (entry) => entry.job.displayId === job.displayId,
        );
        assert.ok(mine);
        const expectedDisplay = (
          await adminRow(
            `SELECT cc.job_display_id('SCH',s.display_number) AS display_id
             FROM cc.job_schedules s JOIN cc.jobs j ON j.job_id=s.job_id
             WHERE j.job_id=$1`,
            [job.jobId],
          )
        ).display_id;
        assert.equal(mine.displayId, expectedDisplay);
        assert.match(mine.displayId, /^SCH-\d{3,}$/);
        assert.equal(mine.nextRunAt, '2026-12-13T14:30:00.000Z');
        assert.equal(mine.status, 'active');
        assert.equal(mine.lastRun.number, Number(newestRun.number));
        assert.equal(mine.lastRun.status, newestRun.status);
        assert.ok(Number(newestRun.number) >= 2);
        const outsiderPage = await scheduleReads.list(
          sessionOf(outsider),
          customerId,
          {},
        );
        assert.deepEqual(
          outsiderPage.schedules.map((entry) => entry.job.displayId),
          [ownJob.displayId],
          'a person without a jobs grant sees own schedules only',
        );
        const requesterPage = await scheduleReads.list(
          sessionOf(requester),
          customerId,
          {},
        );
        assert.ok(
          !requesterPage.schedules.some(
            (entry) => entry.job.displayId === ownJob.displayId,
          ),
        );
        const selfRow = await adminRow(
          `SELECT s.schedule_id, cc.job_display_id('SCH',s.display_number) AS display_id
           FROM cc.job_schedules s JOIN cc.jobs j ON j.job_id=s.job_id
           WHERE j.job_id=$1`,
          [ownJob.jobId],
        );
        const outsiderById = await scheduleReads
          .readByScheduleId(
            sessionOf(requester),
            customerId,
            selfRow.display_id,
          )
          .then(
            () => null,
            (error) => error,
          );
        assert.equal(outsiderById?.getStatus?.(), 404);
        assert.equal(outsiderById.getResponse?.().error, 'schedule-not-found');
      },
    );

    await check(
      'an audit:read holder sees another person job and the four schedule writers refuse it',
      async () => {
        const auditor = await principal('auditor');
        await admin(
          `INSERT INTO cc.application_grants(principal_id,action,scope)
           VALUES($1,'audit:read','{"kind":"platform"}'::jsonb)`,
          [auditor],
        );
        const job = await makeJob();
        await create(requester, job);
        assert.equal(
          (
            await adminRow(
              'SELECT cc.job_visible($1,$2,$3,$4,NULL::text[]) AS visible',
              [auditor, 1, customerId, requester],
            )
          ).visible,
          true,
          'The audit grant sees the job of another person.',
        );
        await rejectDetail(change(auditor, job), 'forbidden');
        await rejectDetail(setEnabled(auditor, job, false), 'forbidden');
        await rejectDetail(remove(auditor, job), 'forbidden');
        const unscheduled = await makeJob();
        await rejectDetail(create(auditor, unscheduled), 'forbidden');
        assert.equal(
          await scheduleCount(job.jobId),
          1,
          'The schedule row stays.',
        );
        assert.equal(
          await scheduleCount(unscheduled.jobId),
          0,
          'No schedule row is created.',
        );
      },
    );

    await check(
      'a start run records the job requester as its run subject and holds a begin time',
      async () => {
        const job = await makeJob({ requestedBy: requester });
        const started = await begin(
          job,
          'start',
          `kestra-start-subject-${randomUUID()}`,
        );
        assert.equal(started.failure, undefined);
        const row = await executionSubject(started.executionId);
        assert.equal(row.trigger, 'start');
        assert.equal(row.run_subject, requester);
        assert.ok(row.begun_at instanceof Date, 'begun_at is recorded');
      },
    );

    await check(
      'a schedule run records the schedule creator as its run subject and holds a begin time',
      async () => {
        const creator = await principal('subject-schedule-creator', [
          'devices:read',
          'devices:bulk-actions',
          'devices:write',
          'jobs:manage',
        ]);
        const job = await makeJob({ requestedBy: requester });
        assert.notEqual(creator, requester);
        await create(creator, job);
        const started = await begin(
          job,
          'schedule',
          `kestra-schedule-subject-${randomUUID()}`,
        );
        assert.equal(started.failure, undefined);
        const row = await executionSubject(started.executionId);
        assert.equal(row.trigger, 'schedule');
        assert.equal(row.run_subject, creator);
        assert.ok(row.begun_at instanceof Date, 'begun_at is recorded');
      },
    );

    await check(
      'a system schedule run records a null run subject and holds a begin time',
      async () => {
        const seeded = await call(
          'SELECT cc.ensure_system_schedules(NULL) AS result',
        );
        assert.equal(seeded.ready, true);
        const deviceEntry = seeded.created.find(
          (entry) => entry.type === 'deviceFullSync',
        );
        assert.ok(deviceEntry, 'the system device schedule is seeded');
        for (const entry of seeded.created) jobs.push(entry.jobId);
        const started = await begin(
          { jobId: deviceEntry.jobId },
          'schedule',
          `kestra-system-subject-${randomUUID()}`,
        );
        assert.equal(started.failure, undefined);
        const row = await executionSubject(started.executionId);
        assert.equal(row.trigger, 'schedule');
        assert.equal(row.run_subject, null);
        assert.ok(row.begun_at instanceof Date, 'begun_at is recorded');
      },
    );

    await check(
      'a refused schedule run records the schedule creator as its run subject',
      async () => {
        const creator = await principal('subject-refused-creator', [
          'devices:read',
          'devices:bulk-actions',
          'devices:write',
          'jobs:manage',
        ]);
        const job = await makeJob({ requestedBy: requester });
        assert.notEqual(creator, requester);
        await create(creator, job);
        await admin(
          "DELETE FROM cc.application_grants WHERE principal_id=$1 AND action='devices:read'",
          [creator],
        );
        const refused = await begin(
          job,
          'schedule',
          `kestra-refused-subject-${randomUUID()}`,
        );
        assert.equal(refused.failure, 'permission-changed');
        const row = await executionSubject(refused.executionId);
        assert.equal(row.trigger, 'schedule');
        assert.equal(row.failure, 'permission-changed');
        assert.equal(row.run_subject, creator);
        assert.ok(row.begun_at instanceof Date, 'begun_at is recorded');
      },
    );

    await check(
      'a schedule delete keeps the run subject on its earlier execution',
      async () => {
        const creator = await principal('subject-delete-creator', [
          'devices:read',
          'devices:bulk-actions',
          'devices:write',
          'jobs:manage',
        ]);
        const job = await makeJob({ requestedBy: requester });
        assert.notEqual(creator, requester);
        await create(creator, job);
        const started = await begin(
          job,
          'schedule',
          `kestra-delete-subject-${randomUUID()}`,
        );
        assert.equal(started.failure, undefined);
        assert.equal(
          (await executionSubject(started.executionId)).run_subject,
          creator,
        );
        const removed = await remove(creator, job);
        assert.equal(removed.schedule, null);
        assert.equal(await scheduleCount(job.jobId), 0);
        const row = await executionSubject(started.executionId);
        assert.equal(row.trigger, 'schedule');
        assert.equal(row.run_subject, creator);
        assert.ok(row.begun_at instanceof Date, 'begun_at is recorded');
      },
    );

    await check(
      'each schedule writer records one job-schedule-changed event with its detail, actor, target, and district scope',
      async () => {
        const job = await makeJob({ requestedBy: requester });
        const created = randomUUID();
        await create(requester, job, {}, customerId, created);
        const changed = randomUUID();
        await change(requester, job, {}, changed);
        const paused = randomUUID();
        await setEnabled(requester, job, false, paused);
        const resumed = randomUUID();
        await setEnabled(requester, job, true, resumed);
        const deleted = randomUUID();
        await remove(requester, job, deleted);
        for (const [detail, correlation] of [
          ['created', created],
          ['changed', changed],
          ['paused', paused],
          ['resumed', resumed],
          ['deleted', deleted],
        ]) {
          const rows = await admin(
            'SELECT event,actor_id,target_id,resource_scope,detail FROM cc.security_events WHERE correlation_id=$1',
            [correlation],
          );
          assert.deepEqual(
            rows,
            [
              {
                event: 'job-schedule-changed',
                actor_id: requester,
                target_id: job.jobId,
                resource_scope: { kind: 'district', customerId },
                detail,
              },
            ],
            detail,
          );
        }
      },
    );

    await check(
      'a refused schedule run pauses the schedule and records one event with a null actor and the refused execution correlation',
      async () => {
        const subject = await principal('audit-refused-pause', [
          'devices:read',
          'devices:bulk-actions',
          'devices:write',
          'jobs:manage',
        ]);
        const job = await makeJob({ requestedBy: requester });
        await create(subject, job);
        await admin(
          "DELETE FROM cc.application_grants WHERE principal_id=$1 AND action='devices:read'",
          [subject],
        );
        const refused = await begin(
          job,
          'schedule',
          `kestra-refused-audit-${randomUUID()}`,
        );
        assert.equal(refused.failure, 'permission-changed');
        assert.deepEqual(
          await adminRow(
            'SELECT enabled,paused_reason FROM cc.job_schedules WHERE job_id=$1',
            [job.jobId],
          ),
          { enabled: false, paused_reason: 'permission-changed' },
        );
        assert.deepEqual(
          await admin(
            'SELECT event,actor_id,target_id,resource_scope,detail FROM cc.security_events WHERE correlation_id=$1',
            [refused.executionId],
          ),
          [
            {
              event: 'job-schedule-changed',
              actor_id: null,
              target_id: job.jobId,
              resource_scope: { kind: 'district', customerId },
              detail: 'paused:permission-changed',
            },
          ],
        );
      },
    );

    await check(
      'a refused or invalid schedule write and a repeated cancel write no event',
      async () => {
        const job = await makeJob({ requestedBy: requester });
        await create(requester, job);
        const count = async () =>
          (
            await adminRow(
              "SELECT count(*)::int AS count FROM cc.security_events WHERE event='job-schedule-changed' AND target_id=$1",
              [job.jobId],
            )
          ).count;
        assert.equal(await count(), 1);
        const forbidden = randomUUID();
        await rejectDetail(change(reader, job, {}, forbidden), 'forbidden');
        const invalid = randomUUID();
        await rejectCode(
          change(
            requester,
            job,
            { frequency: 'monthly-day', monthEdge: null },
            invalid,
          ),
          '23514',
        );
        const duplicate = randomUUID();
        await rejectDetail(
          create(requester, job, {}, customerId, duplicate),
          'schedule-exists',
        );
        const refusedPause = randomUUID();
        await rejectDetail(
          setEnabled(reader, job, false, refusedPause),
          'forbidden',
        );
        const refusedDelete = randomUUID();
        await rejectDetail(remove(reader, job, refusedDelete), 'forbidden');
        for (const correlation of [
          forbidden,
          invalid,
          duplicate,
          refusedPause,
          refusedDelete,
        ])
          assert.equal(
            (
              await adminRow(
                'SELECT count(*)::int AS count FROM cc.security_events WHERE correlation_id=$1',
                [correlation],
              )
            ).count,
            0,
            correlation,
          );
        assert.equal(await count(), 1);

        const cancelJob = await makeJob();
        const executionId = randomUUID();
        await admin(
          `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,folder_path,run_subject)
           VALUES($1,$2,1,'start',$3,$4,(SELECT requested_by FROM cc.jobs WHERE job_id=$2))`,
          [
            executionId,
            cancelJob.jobId,
            `kestra-${randomUUID()}`,
            `${cancelJob.jobId}/${executionId}`,
          ],
        );
        const cancelCorrelation = randomUUID();
        const cancelled = await call(
          'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
          [requester, 1, customerId, cancelJob.displayId, cancelCorrelation],
        );
        assert.deepEqual(cancelled, { outcome: 'requested', executionId });
        assert.deepEqual(
          await admin(
            'SELECT event,actor_id,target_id,resource_scope,detail FROM cc.security_events WHERE correlation_id=$1',
            [cancelCorrelation],
          ),
          [
            {
              event: 'job-cancel-requested',
              actor_id: requester,
              target_id: cancelJob.jobId,
              resource_scope: { kind: 'district', customerId },
              detail: 'execution:1',
            },
          ],
        );
        const repeatedCorrelation = randomUUID();
        const repeated = await call(
          'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
          [requester, 1, customerId, cancelJob.displayId, repeatedCorrelation],
        );
        assert.equal(repeated.outcome, 'repeated');
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::int AS count FROM cc.security_events WHERE correlation_id=$1',
              [repeatedCorrelation],
            )
          ).count,
          0,
        );
        assert.equal(
          (
            await adminRow(
              "SELECT count(*)::int AS count FROM cc.security_events WHERE event='job-cancel-requested' AND target_id=$1",
              [cancelJob.jobId],
            )
          ).count,
          1,
        );
      },
    );

    await check(
      'the runtime role cannot insert an event directly and cc.record_security_event writes one row under the unchanged checks',
      async () => {
        const denied = (error) =>
          error.code === '42501' && /permission denied/.test(error.message);
        const id = randomUUID();
        const correlation = randomUUID();
        await assert.rejects(
          runtime.query(
            "INSERT INTO cc.security_events(id,actor_id,event,correlation_id,detail) VALUES($1,$2,'login-started',$3,NULL)",
            [id, requester, correlation],
          ),
          denied,
        );
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::int AS count FROM cc.security_events WHERE id=$1',
              [id],
            )
          ).count,
          0,
        );
        await runtime.query('SELECT cc.record_security_event($1,$2,$3,$4,$5)', [
          id,
          requester,
          'job-schedule-changed',
          correlation,
          'recorded',
        ]);
        assert.deepEqual(
          await adminRow(
            'SELECT id,actor_id,event,correlation_id,detail,target_id,resource_scope FROM cc.security_events WHERE id=$1',
            [id],
          ),
          {
            id,
            actor_id: requester,
            event: 'job-schedule-changed',
            correlation_id: correlation,
            detail: 'recorded',
            target_id: null,
            resource_scope: null,
          },
        );
        const nullId = randomUUID();
        await runtime.query(
          'SELECT cc.record_security_event($1,NULL,$2,$3,NULL)',
          [nullId, 'logout', randomUUID()],
        );
        assert.deepEqual(
          await adminRow(
            'SELECT actor_id,event,detail FROM cc.security_events WHERE id=$1',
            [nullId],
          ),
          { actor_id: null, event: 'logout', detail: null },
        );
        await rejectCode(
          runtime.query('SELECT cc.record_security_event($1,$2,$3,$4,$5)', [
            randomUUID(),
            requester,
            'not-an-event',
            randomUUID(),
            'detail',
          ]),
          '23514',
        );
        await rejectCode(
          runtime.query('SELECT cc.record_security_event($1,$2,$3,$4,$5)', [
            randomUUID(),
            requester,
            'job-schedule-changed',
            randomUUID(),
            'x'.repeat(101),
          ]),
          '23514',
        );
      },
    );

    await check(
      'UPDATE, DELETE, and TRUNCATE of cc.security_events raise for the migration role and are refused for the runtime role',
      async () => {
        const id = randomUUID();
        await admin(
          "INSERT INTO cc.security_events(id,event,correlation_id) VALUES($1,'login-started',$2)",
          [id, randomUUID()],
        );
        await rejectCode(
          admin("UPDATE cc.security_events SET detail='changed' WHERE id=$1", [
            id,
          ]),
          '22023',
        );
        await rejectCode(
          admin('DELETE FROM cc.security_events WHERE id=$1', [id]),
          '22023',
        );
        await rejectCode(admin('TRUNCATE cc.security_events'), '22023');
        assert.deepEqual(
          await adminRow(
            'SELECT id,detail FROM cc.security_events WHERE id=$1',
            [id],
          ),
          { id, detail: null },
        );
        const denied = (error) =>
          error.code === '42501' && /permission denied/.test(error.message);
        await assert.rejects(
          runtime.query(
            "UPDATE cc.security_events SET detail='changed' WHERE id=$1",
            [id],
          ),
          denied,
        );
        await assert.rejects(
          runtime.query('DELETE FROM cc.security_events WHERE id=$1', [id]),
          denied,
        );
        await assert.rejects(
          runtime.query('TRUNCATE cc.security_events'),
          denied,
        );
      },
    );

    await check(
      'securityEventSchema holds every event name of the SQL check',
      async () => {
        const definition = (
          await adminRow(
            `SELECT pg_get_constraintdef(c.oid) AS definition FROM pg_constraint c
              WHERE c.conrelid='cc.security_events'::regclass AND
                c.conname='security_events_event_check'`,
          )
        ).definition;
        const sqlNames = [...definition.matchAll(/'([a-z0-9-]+)'/g)]
          .map((match) => match[1])
          .sort();
        assert.deepEqual([...securityEventSchema.options].sort(), sqlNames);
      },
    );

    // OU access S2-B5: a partly lost scope runs, a lost action pauses, a manager change keeps
    // the creator as the run subject, and a scheduled run after an OrgUnit rename keeps its
    // devices (design sections 3.7 and 3.15 row 3.7).
    {
      const access = {
        principals: [],
        roles: [],
        collections: [],
        assignments: [],
      };
      const savedUnits = await adminRow(
        "SELECT COALESCE(jsonb_agg(to_jsonb(u)),'[]'::jsonb) AS rows FROM cc.org_units u WHERE u.customer_id=$1",
        [customerId],
      );
      const savedHierarchy =
        (
          await adminRow(
            'SELECT to_jsonb(h) AS row FROM cc.org_unit_hierarchy h WHERE h.customer_id=$1',
            [customerId],
          )
        )?.row ?? null;
      const savedEntries = await adminRow(
        "SELECT COALESCE(jsonb_agg(to_jsonb(e)),'[]'::jsonb) AS rows FROM cc.org_unit_collection_entries e JOIN cc.org_unit_collections c ON c.collection_id=e.collection_id WHERE c.customer_id=$1",
        [customerId],
      );
      const savedDevices = await adminRow(
        "SELECT COALESCE(jsonb_agg(to_jsonb(d)),'[]'::jsonb) AS rows FROM cc.devices d WHERE d.customer_id=$1 AND d.device_id='s2b5-rename-device'",
        [customerId],
      );
      const generation = (
        await adminRow(
          'SELECT generation FROM cc.google_connection WHERE customer_id=$1',
          [customerId],
        )
      ).generation;
      const baseUnits = [
        {
          orgUnitId: '03ph8a2z1root',
          name: 'example.org',
          orgUnitPath: '/',
          parentOrgUnitId: null,
        },
        {
          orgUnitId: '03ph8a2z1district',
          name: 'District Office',
          orgUnitPath: '/District Office',
          parentOrgUnitId: '03ph8a2z1root',
        },
        {
          orgUnitId: '03ph8a2z1schools',
          name: 'Schools',
          orgUnitPath: '/Schools',
          parentOrgUnitId: '03ph8a2z1root',
        },
        {
          orgUnitId: '03ph8a2z1smith',
          name: 'Smith',
          orgUnitPath: '/Schools/Smith',
          parentOrgUnitId: '03ph8a2z1schools',
        },
        {
          orgUnitId: '03ph8a2z1students',
          name: 'Students',
          orgUnitPath: '/Schools/Smith/Students',
          parentOrgUnitId: '03ph8a2z1smith',
        },
        {
          orgUnitId: '03ph8a2z1staff',
          name: 'Staff',
          orgUnitPath: '/Schools/Smith/Staff',
          parentOrgUnitId: '03ph8a2z1smith',
        },
        {
          orgUnitId: '03ph8a2z1jones',
          name: 'Jones',
          orgUnitPath: '/Schools/Jones',
          parentOrgUnitId: '03ph8a2z1schools',
        },
        {
          orgUnitId: '03ph8a2z1jstudents',
          name: 'Jones Students',
          orgUnitPath: '/Schools/Jones/Students',
          parentOrgUnitId: '03ph8a2z1jones',
        },
      ];
      const publishUnits = (units) =>
        admin('SELECT cc.publish_org_units($1,$2,$3::jsonb,$4) AS result', [
          customerId,
          generation,
          JSON.stringify(units),
          platformAdmin,
        ]);
      const addRole = async (name, actions) => {
        const id = randomUUID();
        await admin('INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)', [
          id,
          name,
        ]);
        access.roles.push(id);
        for (const action of actions)
          await admin(
            'INSERT INTO cc.access_role_actions(role_id,action) VALUES($1,$2)',
            [id, action],
          );
        return id;
      };
      const addCollection = async (name, entries) => {
        const id = randomUUID();
        await admin(
          'INSERT INTO cc.org_unit_collections(collection_id,customer_id,name) VALUES($1,$2,$3)',
          [id, customerId, name],
        );
        access.collections.push(id);
        for (const [unitId, includeDescendants] of entries)
          await admin(
            `INSERT INTO cc.org_unit_collection_entries(collection_id,org_unit_id,include_descendants,last_known_path)
             VALUES($1,$2,$3,(SELECT org_unit_path FROM cc.org_units WHERE customer_id=$4 AND org_unit_id=$2))`,
            [id, unitId, includeDescendants, customerId],
          );
        return id;
      };
      const addAssignee = async (label, roleId, collectionId) => {
        const id = await principal(`s2b5 ${label}`);
        access.principals.push(id);
        const assignmentId = randomUUID();
        await admin(
          'INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id) VALUES($1,$2,$3,$4)',
          [assignmentId, id, roleId, collectionId],
        );
        access.assignments.push(assignmentId);
        await admin('SELECT cc.recompute_access_scope($1::uuid[])', [[id]]);
        return id;
      };
      const saveCollection = (collectionId, revision, entries) =>
        call(
          'SELECT cc.save_org_unit_collection($1,$2,$3,$4,$5,$6::jsonb,$7) AS result',
          [
            platformAdmin,
            1,
            collectionId,
            revision,
            'S2B5 Schedule Collection',
            JSON.stringify(entries),
            randomUUID(),
          ],
        );
      const saveRole = (roleId, revision, name, permissions) =>
        call(
          'SELECT cc.save_access_role($1,$2,$3,$4,$5,$6::text[],$7) AS result',
          [platformAdmin, 1, roleId, revision, name, permissions, randomUUID()],
        );
      const createApiJob = async (actor, type, targetPaths) => {
        const jobId = randomUUID();
        const answer = await call(
          'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8::text[],$9,NULL,NULL) AS result',
          [
            actor,
            1,
            customerId,
            jobId,
            type,
            'job_execution',
            null,
            targetPaths,
            randomUUID(),
          ],
        );
        jobs.push(jobId);
        return answer;
      };
      try {
        await publishUnits(baseUnits);
        await check(
          'S2B5 a partly lost scope runs, and a lost action pauses its schedule',
          async () => {
            const roleId = await addRole('S2B5 Schedule Role', [
              'devices:read',
              'devices:bulk-actions',
              'devices:write',
            ]);
            const collectionId = await addCollection(
              'S2B5 Schedule Collection',
              [
                ['03ph8a2z1smith', true],
                ['03ph8a2z1jones', true],
              ],
            );
            const creator = await addAssignee(
              'partly-lost',
              roleId,
              collectionId,
            );
            const job = await makeJob({
              action: 'annotated-location',
              requestedBy: creator,
              targetPaths: [
                '/Schools/Smith/Students',
                '/Schools/Jones/Students',
              ],
            });
            const created = await create(creator, job);
            await saveCollection(collectionId, 1, [
              { orgUnitId: '03ph8a2z1smith', includeDescendants: true },
            ]);
            const afterNarrow = await adminRow(
              'SELECT permission_version,scope_revision FROM cc.application_principals WHERE id=$1',
              [creator],
            );
            assert.equal(afterNarrow.permission_version, 2);
            assert.ok(afterNarrow.scope_revision > 1);
            const admitted = await begin(job, 'schedule');
            assert.equal(admitted.failure, undefined, JSON.stringify(admitted));
            const execution = await adminRow(
              'SELECT trigger,failure,run_subject FROM cc.job_executions WHERE execution_id=$1',
              [admitted.executionId],
            );
            assert.deepEqual(execution, {
              trigger: 'schedule',
              failure: null,
              run_subject: creator,
            });
            await saveRole(roleId, 1, 'S2B5 Schedule Role', [
              'devices:read',
              'devices:bulk-actions',
            ]);
            const refused = await begin(job, 'schedule');
            assert.equal(refused.failure, 'permission-changed');
            assert.deepEqual(
              await adminRow(
                'SELECT enabled,paused_reason FROM cc.job_schedules WHERE schedule_id=$1',
                [created.schedule.scheduleId],
              ),
              { enabled: false, paused_reason: 'permission-changed' },
            );
          },
        );
        await check(
          'S2B5 a manager change or resume keeps the scoped creator as the run subject',
          async () => {
            const roleId = await addRole('S2B5 Manager Role', [
              'devices:read',
              'devices:bulk-actions',
              'devices:write',
            ]);
            const collectionId = await addCollection(
              'S2B5 Manager Collection',
              [['03ph8a2z1smith', true]],
            );
            const creator = await addAssignee(
              'manager-creator',
              roleId,
              collectionId,
            );
            const job = await makeJob({
              action: 'annotated-location',
              requestedBy: creator,
              targetPaths: ['/Schools/Smith/Students'],
            });
            const created = await create(creator, job);
            await change(manager, job, { runTime: '10:15' });
            await setEnabled(manager, job, false);
            await setEnabled(manager, job, true);
            const scheduleRow = await adminRow(
              'SELECT enabled,created_by,changed_by FROM cc.job_schedules WHERE schedule_id=$1',
              [created.schedule.scheduleId],
            );
            assert.equal(scheduleRow.enabled, true);
            assert.equal(scheduleRow.created_by, creator);
            assert.equal(scheduleRow.changed_by, manager);
            const admitted = await begin(job, 'schedule');
            assert.equal(admitted.failure, undefined, JSON.stringify(admitted));
            assert.equal(
              (
                await adminRow(
                  'SELECT run_subject,failure FROM cc.job_executions WHERE execution_id=$1',
                  [admitted.executionId],
                )
              ).run_subject,
              creator,
            );
          },
        );
        await check(
          'S2B5 a scoped manager over the job paths changes, pauses, resumes, and deletes another schedule; a manager over another school cannot',
          async () => {
            const roleId = await addRole('S2B5 Other Schedule Role', [
              'devices:read',
              'devices:bulk-actions',
              'devices:write',
            ]);
            const collectionId = await addCollection('S2B5 Other Collection', [
              ['03ph8a2z1smith', true],
            ]);
            const creator = await addAssignee(
              'schedule-owner',
              roleId,
              collectionId,
            );
            const job = await makeJob({
              action: 'annotated-location',
              requestedBy: creator,
              targetPaths: ['/Schools/Smith/Students'],
            });
            const created = await create(creator, job);
            const managerRole = await addRole('S2B5 Scoped Manager Role', [
              'devices:read',
              'jobs:manage',
            ]);
            const managerCollection = await addCollection(
              'S2B5 Scoped Manager Collection',
              [['03ph8a2z1smith', true]],
            );
            const other = await addAssignee(
              'scoped-manager',
              managerRole,
              managerCollection,
            );
            const jonesRole = await addRole('S2B5 Jones Manager Role', [
              'jobs:manage',
            ]);
            const jonesCollection = await addCollection(
              'S2B5 Jones Manager Collection',
              [['03ph8a2z1jones', true]],
            );
            const jonesManager = await addAssignee(
              'jones-manager',
              jonesRole,
              jonesCollection,
            );
            await rejectDetail(
              change(jonesManager, job, { runTime: '10:20' }),
              'job-not-found',
            );
            await rejectDetail(
              setEnabled(jonesManager, job, false),
              'job-not-found',
            );
            await rejectDetail(remove(jonesManager, job), 'job-not-found');
            await change(other, job, { runTime: '10:20' });
            await setEnabled(other, job, false);
            await setEnabled(other, job, true);
            let row = await adminRow(
              'SELECT enabled,created_by,changed_by,run_time FROM cc.job_schedules WHERE schedule_id=$1',
              [created.schedule.scheduleId],
            );
            assert.equal(row.enabled, true);
            assert.equal(row.created_by, creator);
            assert.equal(row.changed_by, other);
            assert.equal(String(row.run_time), '10:20:00');
            await remove(other, job);
            row = await adminRow(
              'SELECT deleted_at FROM cc.job_schedules WHERE schedule_id=$1',
              [created.schedule.scheduleId],
            );
            assert.ok(row.deleted_at);
          },
        );
        await check(
          'S3B3 a scoped manager creates on another person job only with the start authority, and a manager change or resume keeps the creator',
          async () => {
            const roleId = await addRole('S3B3 Start Role', ['devices:read']);
            const collectionId = await addCollection('S3B3 Start Collection', [
              ['03ph8a2z1smith', true],
            ]);
            const requesterScoped = await addAssignee(
              'start-requester',
              roleId,
              collectionId,
            );
            const job = await makeJob({
              action: 'annotated-location',
              requestedBy: requesterScoped,
              targetPaths: ['/Schools/Smith/Students'],
            });
            const manageOnlyRole = await addRole('S3B3 Manage Only Role', [
              'jobs:manage',
            ]);
            const manageOnlyCollection = await addCollection(
              'S3B3 Manage Only Collection',
              [['03ph8a2z1smith', true]],
            );
            const manageOnly = await addAssignee(
              'manage-only',
              manageOnlyRole,
              manageOnlyCollection,
            );
            await rejectDetail(create(manageOnly, job), 'forbidden');
            const managerRole = await addRole('S3B3 Manager Role', [
              'jobs:manage',
              'devices:read',
              'devices:bulk-actions',
              'devices:write',
            ]);
            const managerCollection = await addCollection(
              'S3B3 Manager Collection',
              [['03ph8a2z1smith', true]],
            );
            const scopedManager = await addAssignee(
              'scoped-manager',
              managerRole,
              managerCollection,
            );
            const made = await create(scopedManager, job);
            let row = await adminRow(
              'SELECT created_by FROM cc.job_schedules WHERE schedule_id=$1',
              [made.schedule.scheduleId],
            );
            assert.equal(row.created_by, scopedManager);
            const first = await begin(job, 'schedule');
            assert.equal(first.failure, undefined, JSON.stringify(first));
            assert.equal(
              (
                await adminRow(
                  'SELECT run_subject FROM cc.job_executions WHERE execution_id=$1',
                  [first.executionId],
                )
              ).run_subject,
              scopedManager,
            );
            await change(manageOnly, job, { runTime: '10:25' });
            await setEnabled(manageOnly, job, false);
            await setEnabled(manageOnly, job, true);
            row = await adminRow(
              'SELECT created_by,changed_by,enabled FROM cc.job_schedules WHERE schedule_id=$1',
              [made.schedule.scheduleId],
            );
            assert.equal(row.created_by, scopedManager);
            assert.equal(row.changed_by, manageOnly);
            assert.equal(row.enabled, true);
            const second = await begin(job, 'schedule');
            assert.equal(second.failure, undefined, JSON.stringify(second));
            assert.equal(
              (
                await adminRow(
                  'SELECT run_subject FROM cc.job_executions WHERE execution_id=$1',
                  [second.executionId],
                )
              ).run_subject,
              scopedManager,
            );
          },
        );
        await check(
          'S3B3 a root collection, an Asset Super Admin, and a platform grant manage another person schedule',
          async () => {
            const roleId = await addRole('S3B3 Requester Role', [
              'devices:read',
            ]);
            const collectionId = await addCollection(
              'S3B3 Requester Collection',
              [['03ph8a2z1smith', true]],
            );
            const requesterScoped = await addAssignee(
              'manager-requester',
              roleId,
              collectionId,
            );
            const managers = [];
            const rootRole = await addRole('S3B3 Root Manager Role', [
              'jobs:manage',
              'devices:read',
              'devices:bulk-actions',
              'devices:write',
            ]);
            const rootCollection = await addCollection('S3B3 Root Collection', [
              ['03ph8a2z1root', true],
            ]);
            managers.push({
              label: 'root',
              id: await addAssignee('root-manager', rootRole, rootCollection),
            });
            const superRole = (
              await adminRow(
                "SELECT role_id FROM cc.access_roles WHERE builtin='asset-super-admin'",
              )
            ).role_id;
            const superId = await principal('s3b3 super admin');
            access.principals.push(superId);
            const superAssignment = randomUUID();
            await admin(
              'INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id) VALUES($1,$2,$3,NULL)',
              [superAssignment, superId, superRole],
            );
            access.assignments.push(superAssignment);
            managers.push({ label: 'super', id: superId });
            const grantId = await principal('s3b3 platform manager', [
              'jobs:manage',
              'devices:read',
              'devices:bulk-actions',
              'devices:write',
            ]);
            access.principals.push(grantId);
            managers.push({ label: 'grant', id: grantId });
            for (const manager of managers) {
              const job = await makeJob({
                action: 'annotated-location',
                requestedBy: requesterScoped,
                targetPaths: ['/Schools/Smith/Students'],
              });
              const made = await create(manager.id, job);
              let row = await adminRow(
                'SELECT created_by FROM cc.job_schedules WHERE schedule_id=$1',
                [made.schedule.scheduleId],
              );
              assert.equal(
                row.created_by,
                manager.id,
                `${manager.label} create`,
              );
              await change(manager.id, job, { runTime: '10:30' });
              await setEnabled(manager.id, job, false);
              await setEnabled(manager.id, job, true);
              await remove(manager.id, job);
              row = await adminRow(
                'SELECT deleted_at,created_by FROM cc.job_schedules WHERE schedule_id=$1',
                [made.schedule.scheduleId],
              );
              assert.ok(row.deleted_at, `${manager.label} delete`);
              assert.equal(
                row.created_by,
                manager.id,
                `${manager.label} creator`,
              );
            }
            // The requester who did not create the schedule, a jobs:read holder, and Audit
            // cannot manage it, though all three see it.
            const readerRole = await addRole('S3B3 Read Only Role', [
              'jobs:read',
              'devices:read',
            ]);
            const readerCollection = await addCollection(
              'S3B3 Read Only Collection',
              [['03ph8a2z1smith', true]],
            );
            const reader = await addAssignee(
              'read-only',
              readerRole,
              readerCollection,
            );
            const auditor = await principal('s3b3 auditor');
            access.principals.push(auditor);
            await admin(
              'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,\'audit:read\',\'{"kind":"platform"}\'::jsonb)',
              [auditor],
            );
            const job = await makeJob({
              action: 'annotated-location',
              requestedBy: requesterScoped,
              targetPaths: ['/Schools/Smith/Students'],
            });
            const made = await create(grantId, job);
            for (const actor of [requesterScoped, reader, auditor]) {
              await rejectDetail(
                change(actor, job, { runTime: '10:35' }),
                'forbidden',
              );
              await rejectDetail(setEnabled(actor, job, false), 'forbidden');
              await rejectDetail(remove(actor, job), 'forbidden');
            }
            await rejectDetail(create(reader, job), 'forbidden');
            const readSchedule = await runtimeRow(
              'SELECT cc.read_job_schedule($1,$2,$3,$4) AS answer',
              [auditor, 1, customerId, job.displayId],
            );
            assert.equal(
              readSchedule.answer.scheduleId,
              made.schedule.scheduleId,
            );
          },
        );
        await check(
          'S3B3 a schedule with no manager pauses, and only whole-domain jobs:manage resumes or deletes it',
          async () => {
            const roleId = await addRole('S3B3 No Manager Role', [
              'devices:read',
              'devices:bulk-actions',
              'devices:write',
            ]);
            const collectionId = await addCollection(
              'S3B3 No Manager Collection',
              [['03ph8a2z1jones', true]],
            );
            const creator = await addAssignee(
              'no-manager-creator',
              roleId,
              collectionId,
            );
            const job = await makeJob({
              action: 'annotated-location',
              requestedBy: creator,
              targetPaths: ['/Schools/Jones/Students'],
            });
            const created = await create(creator, job);
            await admin(
              'UPDATE cc.application_principals SET enabled=false WHERE id=$1',
              [creator],
            );
            await call(
              'SELECT cc.save_org_unit_collection($1,$2,$3,$4,$5,$6::jsonb,$7) AS result',
              [
                platformAdmin,
                1,
                collectionId,
                1,
                'S3B3 No Manager Collection',
                JSON.stringify([
                  { orgUnitId: '03ph8a2z1smith', includeDescendants: true },
                ]),
                randomUUID(),
              ],
            );
            const refused = await begin(job, 'schedule');
            assert.equal(refused.failure, 'permission-changed');
            assert.deepEqual(
              await adminRow(
                'SELECT enabled,paused_reason FROM cc.job_schedules WHERE schedule_id=$1',
                [created.schedule.scheduleId],
              ),
              { enabled: false, paused_reason: 'permission-changed' },
            );
            const smithManagerRole = await addRole('S3B3 Smith Manager Role', [
              'jobs:manage',
            ]);
            const smithManagerCollection = await addCollection(
              'S3B3 Smith Manager Collection',
              [['03ph8a2z1smith', true]],
            );
            const smithManager = await addAssignee(
              'smith-manager',
              smithManagerRole,
              smithManagerCollection,
            );
            await rejectDetail(
              change(smithManager, job, { runTime: '10:40' }),
              'job-not-found',
            );
            await change(manager, job, { runTime: '10:40' });
            await setEnabled(manager, job, true);
            let row = await adminRow(
              'SELECT enabled,created_by,paused_reason FROM cc.job_schedules WHERE schedule_id=$1',
              [created.schedule.scheduleId],
            );
            assert.equal(row.enabled, true);
            assert.equal(row.created_by, creator);
            assert.equal(row.paused_reason, null);
            const again = await begin(job, 'schedule');
            assert.equal(again.failure, 'permission-changed');
            row = await adminRow(
              'SELECT enabled,paused_reason FROM cc.job_schedules WHERE schedule_id=$1',
              [created.schedule.scheduleId],
            );
            assert.deepEqual(row, {
              enabled: false,
              paused_reason: 'permission-changed',
            });
            await remove(manager, job);
            row = await adminRow(
              'SELECT deleted_at FROM cc.job_schedules WHERE schedule_id=$1',
              [created.schedule.scheduleId],
            );
            assert.ok(row.deleted_at);
          },
        );
        await check(
          'S3B3 a category job and an import job are refused to a manager who sees the job and to the requester',
          async () => {
            const managerRole = await addRole('S3B3 Category Manager Role', [
              'jobs:manage',
              'devices:read',
            ]);
            const managerCollection = await addCollection(
              'S3B3 Category Manager Collection',
              [['03ph8a2z1smith', true]],
            );
            const scopedManager = await addAssignee(
              'category-manager',
              managerRole,
              managerCollection,
            );
            const category = await createApiJob(
              platformAdmin,
              'userSchemaChange',
              null,
            );
            await admin(
              "UPDATE cc.jobs SET scope_name='/Schools/Smith' WHERE job_id=$1",
              [category.jobId],
            );
            await rejectDetail(
              create(platformAdmin, category),
              'job-type-unschedulable|userSchemaChange|',
            );
            await rejectDetail(
              create(manager, category),
              'job-type-unschedulable|userSchemaChange|',
            );
            await rejectDetail(
              create(scopedManager, category),
              'job-not-found',
            );
            const importJob = await createApiJob(
              requester,
              'deviceImportValidate',
              null,
            );
            await rejectDetail(
              create(requester, importJob),
              'job-type-unschedulable|deviceImportValidate|',
            );
            await rejectDetail(
              create(manager, importJob),
              'job-type-unschedulable|deviceImportValidate|',
            );
            await rejectDetail(
              create(scopedManager, importJob),
              'job-not-found',
            );
          },
        );
        await check(
          'S3B3 a save that narrows the manager while change waits on the job row commits, and the writer answers job-not-found and writes nothing',
          async () => {
            const roleId = await addRole('S3B3 Race Role', [
              'devices:read',
              'devices:bulk-actions',
              'devices:write',
              'jobs:manage',
            ]);
            const collectionId = await addCollection('S3B3 Race Collection', [
              ['03ph8a2z1smith', true],
              ['03ph8a2z1jones', true],
            ]);
            const creator = await addAssignee(
              'race-creator',
              roleId,
              collectionId,
            );
            const job = await makeJob({
              action: 'annotated-location',
              requestedBy: requester,
              targetPaths: ['/Schools/Smith/Students'],
            });
            const created = await create(creator, job);
            const before = await adminRow(
              'SELECT enabled,created_by,changed_by,changed_at FROM cc.job_schedules WHERE schedule_id=$1',
              [created.schedule.scheduleId],
            );
            const eventsBefore = (
              await adminRow(
                "SELECT count(*)::int AS count FROM cc.security_events WHERE event='job-schedule-changed' AND target_id=$1",
                [job.jobId],
              )
            ).count;
            await admin('BEGIN');
            let pending;
            try {
              await adminRow(
                'SELECT job_id FROM cc.jobs WHERE job_id=$1 FOR UPDATE',
                [job.jobId],
              );
              const pid = (await second.query('SELECT pg_backend_pid() AS pid'))
                .rows[0].pid;
              pending = second
                .query(
                  'SELECT cc.change_job_schedule($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) AS result',
                  [
                    creator,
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
                    '10:45',
                    'America/New_York',
                    '2026-01-01',
                    null,
                  ],
                )
                .catch((error) => error);
              let blocked = false;
              for (let index = 0; index < 200; index += 1) {
                const row = await adminRow(
                  'SELECT $2::int = ANY(pg_blocking_pids($1::int)) AS blocked',
                  [pid, (await admin('SELECT pg_backend_pid() AS pid'))[0].pid],
                );
                if (row.blocked) {
                  blocked = true;
                  break;
                }
                await new Promise((resolveDelay) =>
                  setTimeout(resolveDelay, 25),
                );
              }
              assert.equal(
                blocked,
                true,
                'the writer did not wait on the job row',
              );
              await saveRole(roleId, 1, 'S3B3 Race Role', ['devices:read']);
            } finally {
              await admin('COMMIT');
              await pending?.catch(() => undefined);
            }
            const failure = await pending;
            assert.equal(failure.code, '22023');
            assert.equal(failure.detail, 'job-not-found');
            const after = await adminRow(
              'SELECT enabled,created_by,changed_by,changed_at FROM cc.job_schedules WHERE schedule_id=$1',
              [created.schedule.scheduleId],
            );
            assert.deepEqual(after, before);
            const eventsAfter = (
              await adminRow(
                "SELECT count(*)::int AS count FROM cc.security_events WHERE event='job-schedule-changed' AND target_id=$1",
                [job.jobId],
              )
            ).count;
            assert.equal(eventsAfter, eventsBefore);
          },
        );
        await check(
          'S2B5 a scheduled run after an OrgUnit rename keeps its devices',
          async () => {
            const roleId = await addRole('S2B5 Rename Role', [
              'devices:read',
              'devices:bulk-actions',
              'devices:write',
            ]);
            const collectionId = await addCollection('S2B5 Rename Collection', [
              ['03ph8a2z1smith', true],
            ]);
            const creator = await addAssignee(
              'rename-creator',
              roleId,
              collectionId,
            );
            const job = await makeJob({
              action: 'annotated-location',
              requestedBy: creator,
              targetPaths: ['/Schools/Smith/Students'],
            });
            await create(creator, job);
            const renamed = baseUnits.map((unit) => ({
              ...unit,
              orgUnitPath: unit.orgUnitPath.startsWith('/Schools/Smith')
                ? `/Schools/Smith Elementary${unit.orgUnitPath.slice('/Schools/Smith'.length)}`
                : unit.orgUnitPath,
            }));
            await publishUnits(renamed);
            const paths = (
              await admin(
                "SELECT org_unit_path FROM cc.access_scope_paths WHERE principal_id=$1 AND action='devices:read' ORDER BY org_unit_path",
                [creator],
              )
            ).map((row) => row.org_unit_path);
            assert.ok(paths.includes('/Schools/Smith Elementary/Students'));
            assert.equal(paths.includes('/Schools/Smith/Students'), false);
            const admitted = await begin(job, 'schedule');
            assert.equal(admitted.failure, undefined, JSON.stringify(admitted));
            await admin(
              `INSERT INTO cc.devices(customer_id,device_id,serial_number,org_unit_path,last_entity_sync)
               VALUES($1,'s2b5-rename-device','SN-s2b5-rename','/Schools/Smith Elementary/Students',clock_timestamp())`,
              [customerId],
            );
            const screen = await runtime.query(
              'SELECT item_id,outside FROM cc.screen_job_batch_scope($1,$2,$3::jsonb)',
              [
                customerId,
                admitted.executionId,
                JSON.stringify([
                  {
                    id: 's2b5-rename-device',
                    entity: 'device',
                    actions: ['devices:bulk-actions', 'devices:write'],
                    path: '/Schools/Smith/Students',
                  },
                ]),
              ],
            );
            assert.deepEqual(
              screen.rows.map((row) => [row.item_id, row.outside]),
              [['s2b5-rename-device', false]],
            );
          },
        );
      } finally {
        await admin(
          "DELETE FROM cc.devices WHERE customer_id=$1 AND device_id='s2b5-rename-device'",
          [customerId],
        ).catch(() => undefined);
        await clearAccessRows(admin, access, { ignoreErrors: true });
        await admin(
          'DELETE FROM cc.org_unit_collection_entries e USING cc.org_unit_collections c WHERE c.collection_id=e.collection_id AND c.customer_id=$1',
          [customerId],
        ).catch(() => undefined);
        if (savedEntries.rows.length)
          await admin(
            'INSERT INTO cc.org_unit_collection_entries SELECT * FROM jsonb_populate_recordset(NULL::cc.org_unit_collection_entries,$1::jsonb)',
            [JSON.stringify(savedEntries.rows)],
          ).catch(() => undefined);
        await admin('DELETE FROM cc.org_units WHERE customer_id=$1', [
          customerId,
        ]).catch(() => undefined);
        await admin('DELETE FROM cc.org_unit_hierarchy WHERE customer_id=$1', [
          customerId,
        ]).catch(() => undefined);
        if (savedUnits.rows.length)
          await admin(
            'INSERT INTO cc.org_units SELECT * FROM jsonb_populate_recordset(NULL::cc.org_units,$1::jsonb)',
            [JSON.stringify(savedUnits.rows)],
          ).catch(() => undefined);
        if (savedHierarchy)
          await admin(
            'INSERT INTO cc.org_unit_hierarchy SELECT * FROM jsonb_populate_record(NULL::cc.org_unit_hierarchy,$1::jsonb)',
            [JSON.stringify(savedHierarchy)],
          ).catch(() => undefined);
        if (savedDevices.rows.length)
          await admin(
            'INSERT INTO cc.devices SELECT * FROM jsonb_populate_recordset(NULL::cc.devices,$1::jsonb)',
            [JSON.stringify(savedDevices.rows)],
          ).catch(() => undefined);
      }
    }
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
      // Audit card 3: security events stay, and so do the principals they name (eng-lead ruling
      // P4).
      await admin(
        `DELETE FROM cc.application_principals p
          WHERE p.id=$1 AND NOT EXISTS (
            SELECT 1 FROM cc.security_events e
              WHERE e.actor_id=p.id OR e.target_id=p.id)`,
        [id],
      ).catch(() => undefined);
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
