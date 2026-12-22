import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { clearJobs } from './job-cleanup.mjs';
import { clearAccessRows } from './access-cleanup.mjs';

/**
 * Slice 6c1: the stateless device preview functions of migration 054.
 * `cc.open_device_preview` takes the display number under the global access lock and writes no row.
 * `cc.begin_device_preview_confirm` keeps the order of the released begin checks on the summary
 * values that the API passes. `cc.finish_device_preview_confirm` repeats the permission and
 * connection checks on the job row that the API created in the same transaction.
 */
export async function qualifyDevicePreviewConfirm({
  runtime,
  migrator,
  connect,
  close,
}) {
  const connection = (
    await migrator.query('SELECT * FROM cc.google_connection')
  ).rows[0];
  assert.ok(
    connection,
    'The preview confirmation suite needs a Google connection.',
  );
  const customer = connection.customer_id;
  const generation = connection.generation;
  const wasActive = connection.active;
  const role = (await runtime.query('SELECT current_user AS name')).rows[0]
    .name;
  const principals = [];
  const accessIds = {
    principals: [],
    roles: [],
    collections: [],
    assignments: [],
  };
  const createdJobs = [];
  const results = [];
  const failures = [];
  const sleep = (milliseconds) =>
    new Promise((resolve) => setTimeout(resolve, milliseconds));
  const result = (text, values = []) =>
    runtime.query(text, values).then((rows) => rows.rows[0]?.result);
  const resultOn = (client, text, values = []) =>
    client.query(text, values).then((rows) => rows.rows[0]?.result);
  const adminRow = (text, values = []) =>
    migrator.query(text, values).then((rows) => rows.rows[0]);
  const rejects = async (promise, code) => {
    try {
      await promise;
    } catch (error) {
      if (code && error.code !== code)
        throw new Error(
          `error ${error.code} instead of ${code}: ${error.message}`,
        );
      return error;
    }
    throw new Error(`expected a rejection ${code ?? ''}`);
  };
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
  const complete = () => {
    if (failures.length)
      throw new Error(
        `Device preview confirmation checks failed: ${failures.join(' | ')}`,
      );
    return results;
  };
  const createPrincipal = async (label, grants = []) => {
    const id = randomUUID();
    await migrator.query(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
      [
        id,
        'preview-confirm-suite',
        `preview-${label}-${id}`,
        `Preview ${label}`,
      ],
    );
    for (const action of grants)
      await migrator.query(
        'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
        [
          id,
          action,
          JSON.stringify({ kind: 'district', customerId: customer }),
        ],
      );
    principals.push(id);
    return id;
  };
  const allGrants = [
    'devices:read',
    'devices:write',
    'devices:bulk-actions',
    'devices:commands',
    'devices:wipe',
    'devices:status',
    'devices:deprovision',
  ];
  const clockOf = async () => {
    const row = await adminRow(
      `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS now,
        to_char((clock_timestamp()+interval '15 minutes') AT TIME ZONE 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS later,
        to_char((clock_timestamp()-interval '1 minute') AT TIME ZONE 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS past`,
    );
    return row;
  };
  const previewOf = async (actorId, extra = {}) => {
    const clock = await clockOf();
    return {
      createdBy: actorId,
      permissionVersion: 1,
      scopeRevision: 1,
      customerId: customer,
      generation,
      action: 'annotated-location',
      actionVersion: 3,
      deprovisionReason: null,
      changes: [{ field: 'notes', mode: 'replace', value: 'Room 1' }],
      fieldChanges: 1,
      selected: 1,
      eligible: 1,
      unchanged: 0,
      excluded: 0,
      conflicts: 0,
      oldestObservedAt: null,
      stale: false,
      refreshJobId: null,
      preparedAt: clock.now,
      expiresAt: clock.later,
      manifestDigest: 'a'.repeat(64),
      targetFiles: [
        {
          ordinal: 0,
          count: 1,
          eligible: 1,
          unchanged: 0,
          excluded: 0,
          conflicts: 0,
        },
      ],
      ...extra,
    };
  };
  const open = (
    actorId,
    version,
    action = 'annotated-location',
    minutes = 15,
  ) =>
    result('SELECT cc.open_device_preview($1,$2,$3,$4,$5) AS result', [
      actorId,
      version,
      customer,
      action,
      minutes,
    ]);
  const openOn = (
    client,
    actorId,
    version,
    action = 'annotated-location',
    minutes = 15,
  ) =>
    resultOn(
      client,
      'SELECT cc.open_device_preview($1,$2,$3,$4,$5) AS result',
      [actorId, version, customer, action, minutes],
    );
  const beginOn = (
    client,
    actorId,
    version,
    jobId,
    preview,
    digestMatches = true,
    phrase = null,
  ) =>
    resultOn(
      client,
      'SELECT cc.begin_device_preview_confirm($1,$2,$3,$4,$5::jsonb,$6,$7) AS result',
      [
        actorId,
        version,
        customer,
        jobId,
        JSON.stringify(preview),
        digestMatches,
        phrase,
      ],
    );
  const begin = (...args) => beginOn(runtime, ...args);
  const finishOn = (client, actorId, version, jobId, preview) =>
    resultOn(
      client,
      'SELECT cc.finish_device_preview_confirm($1,$2,$3,$4,$5::jsonb) AS result',
      [actorId, version, customer, jobId, JSON.stringify(preview)],
    );
  const finish = (...args) => finishOn(runtime, ...args);
  const createJobOn = (
    client,
    actorId,
    version,
    jobId,
    type = 'deviceUpdate',
    action = 'annotated-location',
  ) =>
    resultOn(
      client,
      'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
      [
        actorId,
        version,
        customer,
        jobId,
        type,
        'job_execution',
        1,
        ['/Example School'],
        randomUUID(),
        null,
        action,
      ],
    ).then((created) => {
      createdJobs.push(jobId);
      return created;
    });
  const jobCount = async (jobId) =>
    Number(
      (
        await migrator.query(
          'SELECT count(*)::integer AS count FROM cc.jobs WHERE job_id=$1',
          [jobId],
        )
      ).rows[0].count,
    );
  const waitForBlock = async (waiterPid, holderPid) => {
    for (let round = 0; round < 200; round += 1) {
      const held = (
        await migrator.query(
          'SELECT pg_blocking_pids($1::int) && $2::int[] AS held',
          [waiterPid, [holderPid]],
        )
      ).rows[0].held;
      if (held === true) return;
      await sleep(25);
    }
    throw new Error('The call never waited on the global access lock.');
  };
  const closeClient = async (client) => {
    if (!client) return;
    await client.query('ROLLBACK').catch(() => undefined);
    if (close) await close(client).catch(() => undefined);
    else await client.end().catch(() => undefined);
  };
  const priorHierarchy =
    (
      await migrator.query(
        'SELECT * FROM cc.org_unit_hierarchy WHERE customer_id=$1',
        [customer],
      )
    ).rows[0] ?? null;
  try {
    await migrator.query('UPDATE cc.google_connection SET active=true');
    const writer = await createPrincipal('writer', allGrants);
    const reader = await createPrincipal('reader', ['devices:read']);

    await check(
      'open keeps its checks, advances one PV number, and writes no preview row',
      async () => {
        const first = await open(writer, 1);
        const second = await open(writer, 1, 'reboot', 1);
        assert.equal(first.outcome, 'opened', JSON.stringify(first));
        assert.match(first.displayId, /^PV-\d{3,}$/);
        assert.match(
          first.preparedAt,
          /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
        );
        assert.match(
          first.expiresAt,
          /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
        );
        const span = Date.parse(first.expiresAt) - Date.parse(first.preparedAt);
        assert.ok(
          span >= 899_000 && span <= 901_000,
          `The 15-minute span was ${span} ms.`,
        );
        assert.ok(
          Number(second.displayId.slice(3)) > Number(first.displayId.slice(3)),
          'The next preview takes the next PV number.',
        );
        assert.equal(first.outcome, 'opened');
        assert.equal(second.outcome, 'opened');
        assert.deepEqual(await open(reader, 1), { outcome: 'forbidden' });
        assert.deepEqual(await open(writer, 2), { outcome: 'forbidden' });
        await migrator.query(
          'UPDATE cc.application_principals SET enabled=false WHERE id=$1',
          [writer],
        );
        assert.deepEqual(await open(writer, 1), { outcome: 'forbidden' });
        await migrator.query(
          'UPDATE cc.application_principals SET enabled=true WHERE id=$1',
          [writer],
        );
        await rejects(open(writer, 1, 'not-an-action'), '22023');
        await rejects(open(writer, 1, 'annotated-location', 0), '22023');
        await rejects(open(writer, 1, 'annotated-location', 1441), '22023');
      },
    );

    await check(
      'open takes the global access lock before reading the person',
      async () => {
        const holder = await connect('cc-app', 'cc-app');
        const waiter = await connect('cc-app', 'cc-app');
        try {
          const holderPid = (
            await holder.query('SELECT pg_backend_pid() AS pid')
          ).rows[0].pid;
          const waiterPid = (
            await waiter.query('SELECT pg_backend_pid() AS pid')
          ).rows[0].pid;
          await holder.query('BEGIN');
          await holder.query('SELECT pg_advisory_xact_lock(7240173008)');
          const pending = openOn(waiter, writer, 1);
          await waitForBlock(waiterPid, holderPid);
          await holder.query('ROLLBACK');
          const answer = await pending;
          assert.equal(answer.outcome, 'opened', JSON.stringify(answer));
        } finally {
          await closeClient(waiter);
          await closeClient(holder);
        }
      },
    );

    await check(
      'G8 begin checks current authority before an existing receipt and keeps the outcome order',
      async () => {
        const existingJob = randomUUID();
        const created = await createJobOn(runtime, writer, 1, existingJob);
        assert.equal(created.jobId, existingJob);
        const existingPreview = await previewOf(writer);
        const existingReceipt = (
          await migrator.query(
            'SELECT cc.device_update_receipt($1) AS result',
            [existingJob],
          )
        ).rows[0].result;
        assert.deepEqual(
          await begin(writer, 1, existingJob, existingPreview),
          {
            outcome: 'existing',
            receipt: existingReceipt,
          },
          'A replayed confirmation finds its job receipt.',
        );
        // A disabled person and a revoked grant never receive the existing receipt.
        await migrator.query(
          'UPDATE cc.application_principals SET enabled=false WHERE id=$1',
          [writer],
        );
        assert.deepEqual(await begin(writer, 1, existingJob, existingPreview), {
          outcome: 'permission-changed',
        });
        await migrator.query(
          'UPDATE cc.application_principals SET enabled=true WHERE id=$1',
          [writer],
        );
        await migrator.query(
          'DELETE FROM cc.application_grants WHERE principal_id=$1 AND action=$2',
          [writer, 'devices:write'],
        );
        assert.deepEqual(await begin(writer, 1, existingJob, existingPreview), {
          outcome: 'permission-changed',
        });
        await migrator.query(
          'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
          [
            writer,
            'devices:write',
            JSON.stringify({ kind: 'district', customerId: customer }),
          ],
        );
        await migrator.query(
          'UPDATE cc.application_principals SET permission_version=2 WHERE id=$1',
          [writer],
        );
        assert.deepEqual(await begin(writer, 1, existingJob, existingPreview), {
          outcome: 'permission-changed',
        });
        await migrator.query(
          'UPDATE cc.application_principals SET permission_version=1 WHERE id=$1',
          [writer],
        );
        // A conflict preview refuses before the existing check.
        const conflicted = await previewOf(writer, {
          conflicts: 1,
          eligible: 0,
        });
        assert.deepEqual(await begin(writer, 1, existingJob, conflicted), {
          outcome: 'preview-conflict',
        });
        // The existing check comes before the expiry check.
        const clock = await clockOf();
        const expiredExisting = await previewOf(writer, {
          expiresAt: clock.past,
        });
        const receipt = await begin(writer, 1, existingJob, expiredExisting);
        assert.equal(receipt.outcome, 'existing');

        const refuse = async (jobId, preview, expected, options = {}) => {
          const answer = await begin(
            options.actor ?? writer,
            options.version ?? 1,
            jobId,
            preview,
            options.digestMatches ?? true,
            options.phrase ?? null,
          );
          assert.deepEqual(
            answer,
            expected,
            `Got ${JSON.stringify(answer)} instead of ${JSON.stringify(expected)}.`,
          );
          assert.equal(
            await jobCount(jobId),
            0,
            `No job row exists after ${JSON.stringify(expected)}.`,
          );
        };
        const base = await previewOf(writer);
        const clock2 = await clockOf();
        await refuse(
          randomUUID(),
          await previewOf(writer, { actionVersion: 2 }),
          {
            outcome: 'preview-changed',
          },
        );
        await refuse(randomUUID(), await previewOf(writer, { eligible: 0 }), {
          outcome: 'nothing-to-update',
        });
        await refuse(
          randomUUID(),
          await previewOf(writer, { expiresAt: clock2.past }),
          {
            outcome: 'preview-expired',
            expiresAt: clock2.past,
          },
        );
        await refuse(
          randomUUID(),
          base,
          { outcome: 'preview-changed' },
          {
            digestMatches: false,
          },
        );
        await refuse(
          randomUUID(),
          await previewOf(writer, { action: 'wipe-users', actionVersion: 1 }),
          { outcome: 'phrase-mismatch' },
          { phrase: 'Wipe' },
        );
        await refuse(
          randomUUID(),
          await previewOf(writer, { generation: generation + 1 }),
          { outcome: 'connection-changed' },
        );
        await migrator.query('UPDATE cc.google_connection SET active=false');
        try {
          await refuse(randomUUID(), await previewOf(writer), {
            outcome: 'connection-changed',
          });
        } finally {
          await migrator.query('UPDATE cc.google_connection SET active=true');
        }
        await refuse(randomUUID(), await previewOf(reader), {
          outcome: 'not-found',
        });
        await refuse(
          randomUUID(),
          await previewOf(reader),
          {
            outcome: 'permission-changed',
          },
          { actor: reader },
        );
        await refuse(
          randomUUID(),
          await previewOf(writer),
          {
            outcome: 'not-found',
          },
          { actor: reader },
        );
        const readyJob = randomUUID();
        assert.deepEqual(await begin(writer, 1, readyJob, base), {
          outcome: 'ready',
        });
        assert.equal(await jobCount(readyJob), 0);
        await rejects(begin(null, 1, randomUUID(), base), '22023');
        await rejects(
          begin(writer, 1, randomUUID(), { ...base, expiresAt: 'not-a-time' }),
          '22023',
        );
        await rejects(
          finish(writer, 1, randomUUID(), { ...base, expiresAt: 'not-a-time' }),
          '22023',
        );
      },
    );

    await check(
      'G9 two concurrent confirms race the global lock and create one job with one receipt',
      async () => {
        const first = await connect('cc-app', 'cc-app');
        const second = await connect('cc-app', 'cc-app');
        try {
          const preview = await previewOf(writer);
          const jobId = randomUUID();
          const firstPid = (await first.query('SELECT pg_backend_pid() AS pid'))
            .rows[0].pid;
          const secondPid = (
            await second.query('SELECT pg_backend_pid() AS pid')
          ).rows[0].pid;
          await first.query('BEGIN');
          assert.deepEqual(await beginOn(first, writer, 1, jobId, preview), {
            outcome: 'ready',
          });
          const created = await createJobOn(first, writer, 1, jobId);
          assert.equal(created.jobId, jobId);
          const finished = await finishOn(first, writer, 1, jobId, preview);
          assert.equal(finished.outcome, 'created', JSON.stringify(finished));
          const pending = beginOn(second, writer, 1, jobId, preview);
          await waitForBlock(secondPid, firstPid);
          await first.query('COMMIT');
          const replay = await pending;
          assert.deepEqual(
            replay,
            { outcome: 'existing', receipt: finished.receipt },
            'The waiting confirmation finds the committed receipt.',
          );
          assert.equal(await jobCount(jobId), 1);
          const row = await adminRow(
            'SELECT kind,status,requested_by FROM cc.jobs WHERE job_id=$1',
            [jobId],
          );
          assert.deepEqual(row, {
            kind: 'device-update',
            status: 'accepted',
            requested_by: writer,
          });
          const replayed = await begin(writer, 1, jobId, preview);
          assert.deepEqual(replayed, {
            outcome: 'existing',
            receipt: finished.receipt,
          });
        } finally {
          await closeClient(second);
          await closeClient(first);
        }
      },
    );

    await check(
      'G10 finish refuses a grant revoked during the transaction and rolls the job row back',
      async () => {
        const controlActor = await createPrincipal('control', allGrants);
        const control = await connect('cc-app', 'cc-app');
        const revokedActor = await createPrincipal('revoked', allGrants);
        const revoked = await connect('cc-app', 'cc-app');
        try {
          const controlPreview = await previewOf(controlActor);
          const controlJob = randomUUID();
          await control.query('BEGIN');
          assert.deepEqual(
            await beginOn(control, controlActor, 1, controlJob, controlPreview),
            { outcome: 'ready' },
          );
          await createJobOn(control, controlActor, 1, controlJob);
          const created = await finishOn(
            control,
            controlActor,
            1,
            controlJob,
            controlPreview,
          );
          assert.equal(created.outcome, 'created', JSON.stringify(created));
          await control.query('COMMIT');
          assert.equal(await jobCount(controlJob), 1);
          assert.equal(
            (
              await adminRow('SELECT status FROM cc.jobs WHERE job_id=$1', [
                controlJob,
              ])
            ).status,
            'accepted',
          );

          const revokedPreview = await previewOf(revokedActor);
          const revokedJob = randomUUID();
          await revoked.query('BEGIN');
          assert.deepEqual(
            await beginOn(revoked, revokedActor, 1, revokedJob, revokedPreview),
            { outcome: 'ready' },
          );
          await createJobOn(revoked, revokedActor, 1, revokedJob);
          await migrator.query(
            'DELETE FROM cc.application_grants WHERE principal_id=$1 AND action=$2',
            [revokedActor, 'devices:write'],
          );
          assert.deepEqual(
            await finishOn(
              revoked,
              revokedActor,
              1,
              revokedJob,
              revokedPreview,
            ),
            { outcome: 'permission-changed' },
          );
          await revoked.query('ROLLBACK');
          assert.equal(
            await jobCount(revokedJob),
            0,
            'The rolled-back confirmation leaves no job row.',
          );
          // A connection change before the finish refuses with connection-changed.
          const changedPreview = await previewOf(revokedActor);
          const changedJob = randomUUID();
          await revoked.query('BEGIN');
          await migrator.query(
            'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
            [
              revokedActor,
              'devices:write',
              JSON.stringify({ kind: 'district', customerId: customer }),
            ],
          );
          await revoked.query('COMMIT');
          await revoked.query('BEGIN');
          assert.deepEqual(
            await beginOn(revoked, revokedActor, 1, changedJob, changedPreview),
            { outcome: 'ready' },
          );
          await createJobOn(revoked, revokedActor, 1, changedJob);
          await migrator.query('UPDATE cc.google_connection SET active=false');
          try {
            assert.deepEqual(
              await finishOn(
                revoked,
                revokedActor,
                1,
                changedJob,
                changedPreview,
              ),
              { outcome: 'connection-changed' },
            );
          } finally {
            await migrator.query('UPDATE cc.google_connection SET active=true');
          }
          await revoked.query('ROLLBACK');
          assert.equal(await jobCount(changedJob), 0);
          // Another actor never finishes someone else's job.
          await revoked.query('BEGIN');
          const strangerPreview = await previewOf(revokedActor);
          const strangerJob = randomUUID();
          await createJobOn(revoked, revokedActor, 1, strangerJob);
          assert.deepEqual(
            await finishOn(
              revoked,
              controlActor,
              1,
              strangerJob,
              strangerPreview,
            ),
            { outcome: 'not-found' },
          );
          await revoked.query('ROLLBACK');
          assert.equal(await jobCount(strangerJob), 0);
        } finally {
          await closeClient(revoked);
          await closeClient(control);
        }
      },
    );

    await check(
      'G15 each new function is SECURITY DEFINER, revoked from PUBLIC, and granted to the runtime role only',
      async () => {
        const signatures = [
          'cc.open_device_preview(uuid,integer,text,text,integer)',
          'cc.begin_device_preview_confirm(uuid,integer,text,uuid,jsonb,boolean,text)',
          'cc.finish_device_preview_confirm(uuid,integer,text,uuid,jsonb)',
        ];
        for (const signature of signatures) {
          const privileges = await adminRow(
            `SELECT count(DISTINCT p.oid)::integer AS present,
              COALESCE(bool_or(a.grantee=0),false) AS public_grant,
              COALESCE(bool_or(a.grantee=(SELECT oid FROM pg_roles WHERE rolname=$2)),false) AS role_grant,
              COALESCE(bool_or(a.grantee<>0 AND a.grantee<>p.proowner AND a.grantee<>(SELECT oid FROM pg_roles WHERE rolname=$2)),false) AS other_grant
             FROM pg_proc p LEFT JOIN aclexplode(p.proacl) a ON true
             WHERE p.oid=to_regprocedure($1)`,
            [signature, role],
          );
          assert.equal(privileges.present, 1, `${signature} exists.`);
          assert.equal(
            privileges.public_grant,
            false,
            `${signature} keeps no PUBLIC grant.`,
          );
          assert.equal(
            privileges.role_grant,
            true,
            `${signature} grants the runtime role.`,
          );
          assert.equal(
            privileges.other_grant,
            false,
            `${signature} grants no other role.`,
          );
          const security = await adminRow(
            `SELECT p.prosecdef AS definer, p.proconfig AS config
               FROM pg_proc p WHERE p.oid=to_regprocedure($1)`,
            [signature],
          );
          assert.equal(
            security.definer,
            true,
            `${signature} is SECURITY DEFINER.`,
          );
          assert.ok(
            (security.config ?? []).includes('search_path=pg_catalog, cc') ||
              (security.config ?? []).includes('search_path=pg_catalog,cc'),
            `${signature} fixes its search path: ${JSON.stringify(security.config)}`,
          );
          assert.equal(
            (
              await adminRow(
                'SELECT has_function_privilege($1,$2,$3) AS allowed',
                ['cc-kestra', signature, 'EXECUTE'],
              )
            ).allowed,
            false,
            `${signature} refuses another role.`,
          );
        }
      },
    );

    // OU access S2-B4: both confirm functions check a changed scope revision in the order
    // permission-changed (current authority), scope-changed, then frozen permission version.
    await check(
      'S2B4 both confirm functions answer scope-changed after narrow, widen, publish, and permission-changed otherwise',
      async () => {
        const admin = await createPrincipal('s2b4-admin', []);
        await migrator.query(
          'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,\'platform-users:manage\',\'{"kind":"platform"}\'::jsonb)',
          [admin],
        );
        const scoped = await createPrincipal('s2b4-scoped', [
          'devices:bulk-actions',
          'devices:write',
        ]);
        const baseUnits = [
          {
            orgUnitId: 's2b4-root',
            name: 'District',
            orgUnitPath: '/',
            parentOrgUnitId: null,
          },
          {
            orgUnitId: 's2b4-schools',
            name: 'Schools',
            orgUnitPath: '/Schools',
            parentOrgUnitId: 's2b4-root',
          },
          {
            orgUnitId: 's2b4-smith',
            name: 'Smith',
            orgUnitPath: '/Schools/Smith',
            parentOrgUnitId: 's2b4-schools',
          },
          {
            orgUnitId: 's2b4-smith-students',
            name: 'Smith Students',
            orgUnitPath: '/Schools/Smith/Students',
            parentOrgUnitId: 's2b4-smith',
          },
          {
            orgUnitId: 's2b4-jones',
            name: 'Jones',
            orgUnitPath: '/Schools/Jones',
            parentOrgUnitId: 's2b4-schools',
          },
          {
            orgUnitId: 's2b4-jones-students',
            name: 'Jones Students',
            orgUnitPath: '/Schools/Jones/Students',
            parentOrgUnitId: 's2b4-jones',
          },
        ];
        const refresh = (client, units) =>
          resultOn(
            client,
            'SELECT cc.refresh_org_units($1,$2,$3,$4,$5::jsonb,$6,$7) AS result',
            [
              admin,
              1,
              customer,
              generation,
              JSON.stringify(units),
              null,
              randomUUID(),
            ],
          );
        const publishResult = await refresh(runtime, baseUnits);
        assert.equal(
          publishResult.failure,
          null,
          JSON.stringify(publishResult),
        );
        assert.equal(publishResult.unitCount, baseUnits.length);
        const roleId = randomUUID();
        const collectionId = randomUUID();
        const assignmentId = randomUUID();
        await migrator.query(
          'INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)',
          [roleId, 'S2B4 Preview Role'],
        );
        accessIds.roles.push(roleId);
        await migrator.query(
          "INSERT INTO cc.access_role_actions(role_id,action) VALUES($1,'devices:read')",
          [roleId],
        );
        await migrator.query(
          `INSERT INTO cc.org_unit_collections(collection_id,customer_id,name,revision,changed_at,changed_by)
           VALUES($1,$2,'S2B4 Preview Collection',1,clock_timestamp(),$3)`,
          [collectionId, customer, admin],
        );
        accessIds.collections.push(collectionId);
        await migrator.query(
          `INSERT INTO cc.org_unit_collection_entries(collection_id,org_unit_id,include_descendants,last_known_path)
           VALUES($1,'s2b4-smith',true,'/Schools/Smith')`,
          [collectionId],
        );
        await migrator.query(
          'INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id) VALUES($1,$2,$3,$4)',
          [assignmentId, scoped, roleId, collectionId],
        );
        accessIds.assignments.push(assignmentId);
        accessIds.principals.push(scoped);
        await migrator.query('SELECT cc.recompute_access_scope($1::uuid[])', [
          [scoped],
        ]);
        const stateOf = async (client, id) =>
          (
            await client.query(
              'SELECT permission_version,scope_revision FROM cc.application_principals WHERE id=$1',
              [id],
            )
          ).rows[0];
        const saveCollection = (client, expected, entries) =>
          resultOn(
            client,
            'SELECT cc.save_org_unit_collection($1,1,$2,$3,$4,$5::jsonb,$6) AS result',
            [
              admin,
              collectionId,
              expected,
              'S2B4 Preview Collection',
              JSON.stringify(entries),
              randomUUID(),
            ],
          );
        const smithEntry = (includeDescendants) =>
          JSON.stringify([{ orgUnitId: 's2b4-smith', includeDescendants }]);
        const frozenPreview = (state) =>
          previewOf(scoped, {
            permissionVersion: state.permission_version,
            scopeRevision: state.scope_revision,
          });
        const state = await stateOf(migrator, scoped);
        assert.equal(state.permission_version, 1);
        assert.equal(state.scope_revision, 2);

        // A repeated confirm of an existing job still answers scope-changed after the scope move.
        const existingJob = randomUUID();
        await createJobOn(
          runtime,
          scoped,
          state.permission_version,
          existingJob,
        );
        const existingPreview = await frozenPreview(state);
        const narrowEntry = JSON.parse(smithEntry(false));
        await saveCollection(runtime, 1, narrowEntry);
        const narrowState = await stateOf(migrator, scoped);
        assert.equal(narrowState.permission_version, 2);
        assert.ok(narrowState.scope_revision > state.scope_revision);
        assert.deepEqual(
          await begin(
            scoped,
            narrowState.permission_version,
            existingJob,
            existingPreview,
          ),
          { outcome: 'scope-changed' },
        );
        assert.equal(await jobCount(existingJob), 1);
        // begin after narrow: old preview, current session version.
        const jobNarrow = randomUUID();
        assert.deepEqual(
          await begin(
            scoped,
            narrowState.permission_version,
            jobNarrow,
            existingPreview,
          ),
          { outcome: 'scope-changed' },
        );
        assert.equal(await jobCount(jobNarrow), 0);
        // begin after widen.
        const widenPreview = await frozenPreview(narrowState);
        await saveCollection(runtime, 2, JSON.parse(smithEntry(true)));
        const wideState = await stateOf(migrator, scoped);
        assert.equal(wideState.permission_version, 3);
        assert.ok(wideState.scope_revision > narrowState.scope_revision);
        const jobWiden = randomUUID();
        assert.deepEqual(
          await begin(
            scoped,
            wideState.permission_version,
            jobWiden,
            widenPreview,
          ),
          { outcome: 'scope-changed' },
        );
        assert.equal(await jobCount(jobWiden), 0);
        // begin after a hierarchy publish.
        const publishPreview = await frozenPreview(wideState);
        const renamed = baseUnits.map((unit) => ({
          ...unit,
          orgUnitPath: unit.orgUnitPath.startsWith('/Schools/Smith')
            ? `/Schools/Smith Elementary${unit.orgUnitPath.slice('/Schools/Smith'.length)}`
            : unit.orgUnitPath,
        }));
        await refresh(runtime, renamed);
        const publishedState = await stateOf(migrator, scoped);
        assert.equal(
          publishedState.permission_version,
          wideState.permission_version,
          'A hierarchy publish keeps the permission version.',
        );
        assert.ok(publishedState.scope_revision > wideState.scope_revision);
        const jobPublish = randomUUID();
        assert.deepEqual(
          await begin(
            scoped,
            publishedState.permission_version,
            jobPublish,
            publishPreview,
          ),
          { outcome: 'scope-changed' },
        );
        assert.equal(await jobCount(jobPublish), 0);
        // begin after the action grant is lost.
        const lostPreview = await frozenPreview(publishedState);
        await migrator.query(
          "DELETE FROM cc.application_grants WHERE principal_id=$1 AND action='devices:write'",
          [scoped],
        );
        try {
          const jobLost = randomUUID();
          assert.deepEqual(
            await begin(
              scoped,
              publishedState.permission_version,
              jobLost,
              lostPreview,
            ),
            { outcome: 'permission-changed' },
          );
          assert.equal(await jobCount(jobLost), 0);
        } finally {
          await migrator.query(
            "INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,'devices:write',$2)",
            [
              scoped,
              JSON.stringify({ kind: 'district', customerId: customer }),
            ],
          );
        }
        // begin when only the permission version moved.
        const versionPreview = await frozenPreview(publishedState);
        await migrator.query(
          'UPDATE cc.application_principals SET permission_version=permission_version+1 WHERE id=$1',
          [scoped],
        );
        try {
          const bumped = await stateOf(migrator, scoped);
          const jobVersion = randomUUID();
          assert.deepEqual(
            await begin(
              scoped,
              bumped.permission_version,
              jobVersion,
              versionPreview,
            ),
            { outcome: 'permission-changed' },
          );
          assert.equal(await jobCount(jobVersion), 0);
        } finally {
          await migrator.query(
            'UPDATE cc.application_principals SET permission_version=$2 WHERE id=$1',
            [scoped, publishedState.permission_version],
          );
        }

        // finish: after a collection save that narrows, in one transaction that rolls back.
        const finishWith = async (mutate, expectedVersion) => {
          const before = await stateOf(migrator, scoped);
          const preview = await frozenPreview(before);
          const jobId = randomUUID();
          const client = await connect('cc-app', 'cc-app');
          try {
            await client.query('BEGIN');
            assert.deepEqual(
              await beginOn(
                client,
                scoped,
                before.permission_version,
                jobId,
                preview,
              ),
              { outcome: 'ready' },
            );
            await createJobOn(client, scoped, before.permission_version, jobId);
            await mutate(client);
            const after = await stateOf(client, scoped);
            const version = await expectedVersion(after);
            const answer = await finishOn(
              client,
              scoped,
              version,
              jobId,
              preview,
            );
            assert.deepEqual(answer, { outcome: 'scope-changed' });
            await client.query('ROLLBACK');
            assert.equal(await jobCount(jobId), 0);
            assert.deepEqual(await stateOf(migrator, scoped), before);
          } finally {
            await closeClient(client);
          }
        };
        const expectedEntry = JSON.parse(smithEntry(true));
        const expectedRevision = 3; // create + narrow + widen above.
        await finishWith(
          async (client) => {
            await saveCollection(client, expectedRevision, expectedEntry);
          },
          async (after) => after.permission_version,
        );
        await finishWith(
          async (client) => {
            await saveCollection(client, expectedRevision, [
              { orgUnitId: 's2b4-smith', includeDescendants: false },
            ]);
            await saveCollection(client, expectedRevision + 1, expectedEntry);
          },
          async (after) => after.permission_version,
        );
        await finishWith(
          async (client) => {
            const tree = renamed.map((unit) => ({
              ...unit,
              orgUnitPath: unit.orgUnitPath.startsWith('/Schools/Smith')
                ? `/Schools/Smith Renamed${unit.orgUnitPath.slice('/Schools/Smith Elementary'.length)}`
                : unit.orgUnitPath,
            }));
            await refresh(client, tree);
          },
          async (after) => after.permission_version,
        );
        // finish after the action grant is lost.
        {
          const before = await stateOf(migrator, scoped);
          const preview = await frozenPreview(before);
          const jobId = randomUUID();
          const client = await connect('cc-app', 'cc-app');
          try {
            await client.query('BEGIN');
            assert.deepEqual(
              await beginOn(
                client,
                scoped,
                before.permission_version,
                jobId,
                preview,
              ),
              { outcome: 'ready' },
            );
            await createJobOn(client, scoped, before.permission_version, jobId);
            await migrator.query(
              "DELETE FROM cc.application_grants WHERE principal_id=$1 AND action='devices:write'",
              [scoped],
            );
            assert.deepEqual(
              await finishOn(
                client,
                scoped,
                before.permission_version,
                jobId,
                preview,
              ),
              { outcome: 'permission-changed' },
            );
            await client.query('ROLLBACK');
            assert.equal(await jobCount(jobId), 0);
          } finally {
            await closeClient(client);
            await migrator.query(
              "INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,'devices:write',$2)",
              [
                scoped,
                JSON.stringify({ kind: 'district', customerId: customer }),
              ],
            );
          }
        }
        // finish when only the permission version moved.
        {
          const before = await stateOf(migrator, scoped);
          const preview = await frozenPreview(before);
          const jobId = randomUUID();
          const client = await connect('cc-app', 'cc-app');
          try {
            await client.query('BEGIN');
            assert.deepEqual(
              await beginOn(
                client,
                scoped,
                before.permission_version,
                jobId,
                preview,
              ),
              { outcome: 'ready' },
            );
            await createJobOn(client, scoped, before.permission_version, jobId);
            await migrator.query(
              'UPDATE cc.application_principals SET permission_version=permission_version+1 WHERE id=$1',
              [scoped],
            );
            const bumped = await stateOf(client, scoped);
            assert.deepEqual(
              await finishOn(
                client,
                scoped,
                bumped.permission_version,
                jobId,
                preview,
              ),
              { outcome: 'permission-changed' },
            );
            await client.query('ROLLBACK');
            assert.equal(await jobCount(jobId), 0);
          } finally {
            await closeClient(client);
            await migrator.query(
              'UPDATE cc.application_principals SET permission_version=$2 WHERE id=$1',
              [scoped, before.permission_version],
            );
          }
        }
      },
    );

    // OU access S2-B5: a scoped person with no grant passes both confirm functions with the
    // frozen scope revision and creates the schedule of the confirmed job.
    {
      const roleId = randomUUID();
      await migrator.query(
        'INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)',
        [roleId, 'S2B5 Preview Role'],
      );
      accessIds.roles.push(roleId);
      for (const action of [
        'devices:read',
        'devices:bulk-actions',
        'devices:write',
      ])
        await migrator.query(
          'INSERT INTO cc.access_role_actions(role_id,action) VALUES($1,$2)',
          [roleId, action],
        );
      const techLee = await createPrincipal('s2b5-tech-lee', []);
      const collectionId = randomUUID();
      await migrator.query(
        `INSERT INTO cc.org_unit_collections(collection_id,customer_id,name,revision,changed_at,changed_by)
         VALUES($1,$2,'S2B5 Preview Collection',1,clock_timestamp(),$3)`,
        [collectionId, customer, techLee],
      );
      accessIds.collections.push(collectionId);
      await migrator.query(
        `INSERT INTO cc.org_unit_collection_entries(collection_id,org_unit_id,include_descendants,last_known_path)
         VALUES($1,'s2b4-smith',true,'/Schools/Smith')`,
        [collectionId],
      );
      const assignmentId = randomUUID();
      await migrator.query(
        'INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id) VALUES($1,$2,$3,$4)',
        [assignmentId, techLee, roleId, collectionId],
      );
      accessIds.assignments.push(assignmentId);
      accessIds.principals.push(techLee);
      await migrator.query('SELECT cc.recompute_access_scope($1::uuid[])', [
        [techLee],
      ]);
      await check(
        'S2B5 a scoped person confirms with the scope revision and creates a schedule',
        async () => {
          const state = await adminRow(
            'SELECT permission_version,scope_revision FROM cc.application_principals WHERE id=$1',
            [techLee],
          );
          const preview = await previewOf(techLee, {
            permissionVersion: state.permission_version,
            scopeRevision: state.scope_revision,
          });
          const jobId = randomUUID();
          const client = await connect('cc-app', 'cc-app');
          let displayId;
          try {
            await client.query('BEGIN');
            assert.deepEqual(
              await beginOn(
                client,
                techLee,
                state.permission_version,
                jobId,
                preview,
              ),
              { outcome: 'ready' },
            );
            const created = await createJobOn(
              client,
              techLee,
              state.permission_version,
              jobId,
            );
            displayId = created.displayId;
            const finished = await finishOn(
              client,
              techLee,
              state.permission_version,
              jobId,
              preview,
            );
            assert.equal(finished.outcome, 'created', JSON.stringify(finished));
            const scheduled = await resultOn(
              client,
              'SELECT cc.create_job_schedule($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) AS result',
              [
                techLee,
                state.permission_version,
                customer,
                displayId,
                randomUUID(),
                'daily',
                null,
                null,
                null,
                null,
                null,
                '09:30',
                'America/New_York',
                '2026-12-01',
                null,
              ],
            );
            assert.equal(scheduled.jobId, jobId);
            assert.match(scheduled.schedule.scheduleId, /^[a-f0-9-]{36}$/);
            await client.query('COMMIT');
          } catch (error) {
            await client.query('ROLLBACK').catch(() => undefined);
            throw error;
          } finally {
            await closeClient(client);
          }
          assert.deepEqual(
            await adminRow(
              'SELECT status,requested_by FROM cc.jobs WHERE job_id=$1',
              [jobId],
            ),
            { status: 'accepted', requested_by: techLee },
          );
          assert.deepEqual(
            await adminRow(
              'SELECT enabled,created_by,frequency,run_time::text AS run_time FROM cc.job_schedules WHERE job_id=$1',
              [jobId],
            ),
            {
              enabled: true,
              created_by: techLee,
              frequency: 'daily',
              run_time: '09:30:00',
            },
          );
        },
      );
    }
  } finally {
    await migrator
      .query('UPDATE cc.google_connection SET active=$1', [wasActive])
      .catch(() => undefined);
    if (createdJobs.length)
      await clearJobs(migrator, 'job_id=ANY($1::uuid[])', [createdJobs]).catch(
        (error) => process.stderr.write(`cleanup jobs: ${error.message}\n`),
      );
    await clearAccessRows(migrator, accessIds, { ignoreErrors: true });
    await migrator
      .query(
        "DELETE FROM cc.org_units WHERE customer_id=$1 AND org_unit_id LIKE 's2b4-%'",
        [customer],
      )
      .catch(() => undefined);
    if (priorHierarchy)
      await migrator
        .query(
          `INSERT INTO cc.org_unit_hierarchy(customer_id,revision,refreshed_at,unit_count,failure,failed_at)
           VALUES($1,$2,$3,$4,$5,$6)
           ON CONFLICT(customer_id) DO UPDATE SET revision=EXCLUDED.revision,
             refreshed_at=EXCLUDED.refreshed_at,unit_count=EXCLUDED.unit_count,
             failure=EXCLUDED.failure,failed_at=EXCLUDED.failed_at`,
          [
            customer,
            priorHierarchy.revision,
            priorHierarchy.refreshed_at,
            priorHierarchy.unit_count,
            priorHierarchy.failure,
            priorHierarchy.failed_at,
          ],
        )
        .catch(() => undefined);
    else
      await migrator
        .query('DELETE FROM cc.org_unit_hierarchy WHERE customer_id=$1', [
          customer,
        ])
        .catch(() => undefined);
    for (const id of principals.splice(0))
      await migrator
        .query('DELETE FROM cc.application_grants WHERE principal_id=$1', [id])
        .then(() =>
          migrator.query('DELETE FROM cc.application_principals WHERE id=$1', [
            id,
          ]),
        )
        .catch((error) =>
          process.stderr.write(`cleanup principal: ${error.message}\n`),
        );
  }
  return complete();
}
