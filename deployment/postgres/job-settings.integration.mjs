import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  actionScopeKinds,
  jobSettingsReceiptSchema,
  jobSettingsStateSchema,
} from '@campus/application-contracts';

/**
 * Card B8. The job settings read, save, and receipt functions of migration 035, their bounds, the
 * installer value of a null batchConcurrency, the revision and request conflicts, and the
 * authority guard that the save repeats after the global access lock.
 */
export async function qualifyJobSettings({
  runtime,
  migrator,
  connect,
  issuer,
  password,
}) {
  const customerId = (
    await migrator.query('SELECT customer_id FROM cc.google_connection')
  ).rows[0].customer_id;
  const actor = randomUUID(),
    reader = randomUUID(),
    outsider = randomUUID(),
    disablee = randomUUID(),
    revokee = randomUUID();
  const saved = [];
  const principalIds = [actor, reader, outsider, disablee, revokee];
  try {
    for (const id of principalIds) {
      await migrator.query(
        'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
        [id, issuer, id, `Job settings ${id.slice(0, 8)}`],
      );
      for (const action of id === reader
        ? ['job-settings:read']
        : ['job-settings:read', 'job-settings:manage']) {
        await migrator.query(
          'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
          [
            id,
            action,
            JSON.stringify({
              kind: 'district',
              customerId: id === outsider ? 'C9999999' : customerId,
            }),
          ],
        );
      }
    }
    const read = async (id = actor, version = 1, installer = null) =>
      (
        await runtime.query('SELECT cc.read_job_settings($1,$2,$3) AS result', [
          id,
          version,
          installer,
        ])
      ).rows[0].result;
    const save = async (
      settings,
      expectedRevision,
      requestId = randomUUID(),
      id = actor,
      version = 1,
      client = runtime,
      correlation = randomUUID(),
    ) =>
      (
        await client.query(
          'SELECT cc.save_job_settings($1,$2,$3,$4,$5,$6,$7) AS result',
          [
            id,
            version,
            customerId,
            expectedRevision,
            requestId,
            JSON.stringify(settings),
            correlation,
          ],
        )
      ).rows[0].result;
    const receipts = async (id = actor, version = 1, requestId) =>
      (
        await runtime.query(
          'SELECT cc.read_job_settings_receipt($1,$2,$3) AS result',
          [id, version, requestId],
        )
      ).rows[0].result;
    const effective = async (installer = null) =>
      (
        await runtime.query('SELECT cc.job_settings($1,$2) AS result', [
          customerId,
          installer,
        ])
      ).rows[0].result;
    const revisionCount = async () =>
      (
        await migrator.query(
          'SELECT count(*)::int AS count FROM cc.job_settings_revisions WHERE customer_id=$1',
          [customerId],
        )
      ).rows[0].count;
    const denied = (error) => error.code === '42501';
    const invalid = (error) => error.code === '22023';
    const conflict = (error) =>
      error.code === 'P0001' &&
      ['request-conflict', 'revision-conflict'].includes(error.detail);

    // Both actions exist once, with the scope kinds of `actionScopeKinds`.
    assert.deepEqual(
      (
        await migrator.query(
          "SELECT action,scope_kinds FROM cc.application_actions WHERE action IN ('job-settings:read','job-settings:manage') ORDER BY action",
        )
      ).rows,
      [
        {
          action: 'job-settings:manage',
          scope_kinds: actionScopeKinds['job-settings:manage'],
        },
        {
          action: 'job-settings:read',
          scope_kinds: actionScopeKinds['job-settings:read'],
        },
      ],
    );

    // The runtime role holds EXECUTE on the three functions and no access to the private ones.
    for (const sql of [
      'SELECT * FROM cc.job_settings_revisions',
      'INSERT INTO cc.job_settings_revisions(request_id,customer_id,revision,settings,actor_id,actor_version,correlation_id) VALUES(gen_random_uuid(),null,1,null,null,1,gen_random_uuid())',
      "SELECT cc.job_settings_receipt('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')",
      "SELECT cc.job_settings_valid('{}')",
    ]) {
      await assert.rejects(runtime.query(sql), denied);
    }

    // A database role with schema visibility and no function grant executes none of the new
    // SECURITY DEFINER entrypoints, including the receipt helper. The actor arguments are valid,
    // so only a missing EXECUTE grant can refuse the calls.
    const lowest = {
      batchConcurrency: 1,
      jobBatchSize: 1,
      googleBatchLimit: 1,
      quotaTimeLimitSeconds: 60,
      quotaMaxWaitSeconds: 1,
    };
    const signatures = [
      'cc.read_job_settings(uuid,integer,integer)',
      'cc.save_job_settings(uuid,integer,text,integer,uuid,jsonb,uuid)',
      'cc.read_job_settings_receipt(uuid,integer,uuid)',
      'cc.record_security_event(uuid,uuid,text,uuid,text)',
    ];
    for (const signature of signatures)
      assert.equal(
        (
          await migrator.query(
            "SELECT has_function_privilege('cc-app',$1,'EXECUTE') AS ok",
            [signature],
          )
        ).rows[0].ok,
        true,
        signature,
      );
    const roleName = `cc-job-settings-${randomUUID().slice(0, 8)}`;
    const adminSession = await connect('postgres', 'cc-app');
    let outsiderRole;
    let failure;
    const cleanupFailures = [];
    try {
      await adminSession.query(
        `CREATE ROLE "${roleName}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`,
      );
      await adminSession.query(
        `GRANT CONNECT ON DATABASE "cc-app" TO "${roleName}"`,
      );
      await adminSession.query(`GRANT USAGE ON SCHEMA cc TO "${roleName}"`);
      outsiderRole = await connect(roleName, 'cc-app');
      await assert.rejects(
        outsiderRole.query('SELECT cc.read_job_settings($1,$2,$3) AS result', [
          actor,
          1,
          null,
        ]),
        denied,
      );
      await assert.rejects(
        outsiderRole.query(
          'SELECT cc.save_job_settings($1,$2,$3,$4,$5,$6,$7) AS result',
          [
            actor,
            1,
            customerId,
            0,
            randomUUID(),
            JSON.stringify(lowest),
            randomUUID(),
          ],
        ),
        denied,
      );
      await assert.rejects(
        outsiderRole.query(
          'SELECT cc.read_job_settings_receipt($1,$2,$3) AS result',
          [actor, 1, randomUUID()],
        ),
        denied,
      );
      await assert.rejects(
        outsiderRole.query('SELECT cc.job_settings_receipt($1) AS result', [
          randomUUID(),
        ]),
        denied,
      );
      await assert.rejects(
        outsiderRole.query('SELECT cc.record_security_event($1,$2,$3,$4,$5)', [
          randomUUID(),
          actor,
          'login-started',
          randomUUID(),
          null,
        ]),
        denied,
      );
      for (const signature of [...signatures, 'cc.job_settings_receipt(uuid)'])
        assert.equal(
          (
            await migrator.query(
              "SELECT has_function_privilege($1,$2,'EXECUTE') AS ok",
              [roleName, signature],
            )
          ).rows[0].ok,
          false,
          signature,
        );
    } catch (error) {
      failure = error;
    } finally {
      // The grants on the database and schema block DROP ROLE, so the role loses them first.
      for (const step of [
        async () => {
          if (outsiderRole !== undefined) await outsiderRole.end();
        },
        async () => {
          const { rowCount } = await adminSession.query(
            'SELECT 1 FROM pg_roles WHERE rolname=$1',
            [roleName],
          );
          if (rowCount === 1) {
            await adminSession.query(
              `REVOKE ALL ON DATABASE "cc-app" FROM "${roleName}"`,
            );
            await adminSession.query(
              `REVOKE ALL ON SCHEMA cc FROM "${roleName}"`,
            );
          }
        },
        () => adminSession.query(`DROP ROLE IF EXISTS "${roleName}"`),
        async () => {
          const { rows } = await adminSession.query(
            'SELECT rolname FROM pg_roles WHERE rolname=$1',
            [roleName],
          );
          assert.deepEqual(
            rows,
            [],
            `The outsider role ${roleName} is absent.`,
          );
        },
        () => adminSession.end(),
      ]) {
        try {
          await step();
        } catch (error) {
          cleanupFailures.push(error);
        }
      }
    }
    if (failure !== undefined) {
      if (cleanupFailures.length)
        failure.message = `${failure.message} (cleanup failed: ${cleanupFailures
          .map((error) => error.message)
          .join('; ')})`;
      throw failure;
    }
    if (cleanupFailures.length) throw cleanupFailures[0];

    // A fresh install reads revision 0, no saved settings, and the section 2.4 defaults.
    const initial = await read();
    assert.equal(initial.customerId, customerId);
    assert.equal(initial.revision, 0);
    assert.equal(initial.lastRequestId, null);
    assert.equal(initial.settings, null);
    assert.equal(initial.lastChange, null);
    assert.equal(initial.installerBatchConcurrency, 4);
    assert.deepEqual(initial.effective, {
      batchConcurrency: 4,
      jobBatchSize: 500,
      googleBatchLimit: 250,
      quotaTimeLimitSeconds: 900,
      quotaMaxWaitSeconds: 60,
    });
    assert.equal((await read(actor, 1, 10)).installerBatchConcurrency, 10);
    assert.equal((await read(actor, 1, 10)).effective.batchConcurrency, 10);
    // The installer value of the caller reaches cc.job_settings unchanged.
    assert.equal((await effective(10)).batchConcurrency, 10);
    assert.equal((await effective()).batchConcurrency, 4);

    // The read and the receipt need job-settings:read. The save needs job-settings:manage.
    await assert.rejects(read(outsider), denied);
    await assert.rejects(receipts(outsider, 1, randomUUID()), denied);
    await assert.rejects(save(lowest, 0, randomUUID(), reader), denied);
    assert.equal(await revisionCount(), 0);

    // Each bound value is accepted, and each value outside a bound is refused with 22023.
    for (const [key, below, above] of [
      ['batchConcurrency', 0, 65],
      ['jobBatchSize', 0, 1001],
      ['googleBatchLimit', 0, 251],
      ['quotaTimeLimitSeconds', 59, 3601],
      ['quotaMaxWaitSeconds', 0, 301],
    ]) {
      for (const value of [below, above, 1.5]) {
        await assert.rejects(
          save({ ...lowest, [key]: value }, 0),
          invalid,
          `${key}=${value} is invalid.`,
        );
      }
    }
    for (const settings of [
      {},
      { ...lowest, extra: 1 },
      { ...lowest, batchConcurrency: '8' },
      { ...lowest, batchConcurrency: '008' },
      { ...lowest, jobBatchSize: '500' },
      { ...lowest, googleBatchLimit: null },
    ]) {
      await assert.rejects(
        save(settings, 0),
        invalid,
        JSON.stringify(settings),
      );
    }
    assert.equal(await revisionCount(), 0);

    // The bound values are stored, and the receipt echoes the stored settings.
    const request = randomUUID();
    const first = await save(lowest, 0, request);
    saved.push(request);
    assert.equal(first.revision, 1);
    assert.equal(first.customerId, customerId);
    assert.deepEqual(first.settings, lowest);
    assert.match(first.savedAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(await revisionCount(), 1);

    // A repeated request ID answers the same receipt. Other settings under the same ID conflict.
    assert.deepEqual(await save(lowest, 0, request), first);
    assert.deepEqual(await receipts(reader, 1, request), first);
    await assert.rejects(
      save({ ...lowest, jobBatchSize: 2 }, 0, request),
      conflict,
    );
    // A stale expected revision conflicts.
    await assert.rejects(save(lowest, 0), conflict);
    assert.equal(await revisionCount(), 1);

    // The state names the actor and the time of the newest revision.
    const named = await read();
    assert.equal(named.revision, 1);
    assert.equal(named.lastRequestId, request);
    assert.deepEqual(named.settings, lowest);
    assert.equal(named.lastChange.actorId, actor);
    assert.equal(
      named.lastChange.actorDisplayName,
      `Job settings ${actor.slice(0, 8)}`,
    );
    assert.equal(named.lastChange.savedAt, first.savedAt);
    assert.deepEqual(
      (
        await migrator.query(
          'SELECT actor_id,revision FROM cc.job_settings_revisions WHERE request_id=$1',
          [request],
        )
      ).rows,
      [{ actor_id: actor, revision: 1 }],
    );

    // The largest bound of each setting is accepted too.
    const highest = {
      batchConcurrency: 64,
      jobBatchSize: 1000,
      googleBatchLimit: 250,
      quotaTimeLimitSeconds: 3600,
      quotaMaxWaitSeconds: 300,
    };
    const highestRequest = randomUUID();
    const highestSaved = await save(highest, 1, highestRequest);
    saved.push(highestRequest);
    assert.equal(highestSaved.revision, 2);
    assert.deepEqual(highestSaved.settings, highest);
    assert.deepEqual((await read()).effective, highest);
    assert.equal(await revisionCount(), 2);

    // A null batchConcurrency stores the installer value. A later number replaces it again.
    const installerRequest = randomUUID();
    const installerSaved = await save(
      { ...lowest, batchConcurrency: null },
      2,
      installerRequest,
    );
    saved.push(installerRequest);
    assert.equal(installerSaved.revision, 3);
    assert.equal(installerSaved.settings.batchConcurrency, null);
    assert.equal((await effective(10)).batchConcurrency, 10);
    assert.equal((await effective()).batchConcurrency, 4);
    const installerState = await read(actor, 1, 10);
    assert.equal(installerState.settings.batchConcurrency, null);
    assert.equal(installerState.installerBatchConcurrency, 10);
    assert.equal(installerState.effective.batchConcurrency, 10);
    // The receipt and the state of the null revision parse against the wire contracts.
    assert.equal(
      jobSettingsReceiptSchema.parse(installerSaved).settings.batchConcurrency,
      null,
    );
    const installerParsed = jobSettingsStateSchema.parse(installerState);
    assert.equal(installerParsed.settings.batchConcurrency, null);
    assert.equal(installerParsed.installerBatchConcurrency, 10);
    assert.equal(installerParsed.effective.batchConcurrency, 10);
    const numericRequest = randomUUID();
    const numericSaved = await save(
      { ...lowest, batchConcurrency: 9 },
      3,
      numericRequest,
    );
    saved.push(numericRequest);
    assert.equal(numericSaved.revision, 4);
    assert.equal((await effective(10)).batchConcurrency, 9);
    assert.equal((await read(actor, 1, 10)).effective.batchConcurrency, 9);
    assert.equal((await read()).effective.batchConcurrency, 9);
    assert.equal(await revisionCount(), 4);
    // The receipt and the state of the numeric revision parse against the wire contracts.
    assert.equal(
      jobSettingsReceiptSchema.parse(numericSaved).settings.batchConcurrency,
      9,
    );
    const numericState = jobSettingsStateSchema.parse(await read(actor, 1, 10));
    assert.equal(numericState.settings.batchConcurrency, 9);
    assert.equal(numericState.effective.batchConcurrency, 9);
    assert.equal(
      jobSettingsStateSchema.parse(await read()).installerBatchConcurrency,
      4,
    );

    // The save takes the global access lock first. A permission change, a disabled person, or a
    // revoked manage grant committed during that wait refuses the save and adds no revision. The
    // control run without a change saves.
    const locker = await connect('cc-migrator', 'cc-app');
    const replica = await connect('cc-app', 'cc-app');
    const lockerPid = (await locker.query('SELECT pg_backend_pid() AS pid'))
      .rows[0].pid;
    /** True while a session waits behind the locker's advisory lock. */
    const blocked = async () =>
      (
        await migrator.query(
          `SELECT EXISTS(SELECT 1 FROM pg_stat_activity a
            WHERE a.datname=current_database() AND $1::int=ANY(pg_blocking_pids(a.pid))) AS waiting`,
          [lockerPid],
        )
      ).rows[0].waiting;
    const waitForLockWait = async () => {
      for (let attempt = 0; attempt < 400; attempt += 1) {
        if (await blocked()) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error('The save never waited on the global access lock.');
    };
    /** Hold the access lock while `submission` waits, then run `mutation` and release it. */
    const refusedAcrossLock = async (submission, mutation) => {
      await locker.query('BEGIN');
      await locker.query('SELECT pg_advisory_xact_lock(7240173008)');
      const settled = assert.rejects(submission(), denied);
      await waitForLockWait();
      await mutation();
      await locker.query('COMMIT');
      await settled;
    };
    try {
      // A permission-version change refuses the save.
      await refusedAcrossLock(
        () =>
          save(
            { ...lowest, jobBatchSize: 3 },
            4,
            randomUUID(),
            actor,
            1,
            replica,
          ),
        () =>
          locker.query(
            'UPDATE cc.application_principals SET permission_version=2 WHERE id=$1',
            [actor],
          ),
      );
      assert.equal(await revisionCount(), 4);
      await assert.rejects(read(actor, 1), denied);

      // A person disabled during the wait is refused.
      await refusedAcrossLock(
        () =>
          save(
            { ...lowest, jobBatchSize: 5 },
            4,
            randomUUID(),
            disablee,
            1,
            replica,
          ),
        () =>
          locker.query(
            'UPDATE cc.application_principals SET enabled=false WHERE id=$1',
            [disablee],
          ),
      );
      assert.equal(await revisionCount(), 4);
      await assert.rejects(read(disablee, 1), denied);

      // A manage grant revoked during the wait is refused.
      await refusedAcrossLock(
        () =>
          save(
            { ...lowest, jobBatchSize: 6 },
            4,
            randomUUID(),
            revokee,
            1,
            replica,
          ),
        () =>
          locker.query(
            "DELETE FROM cc.application_grants WHERE principal_id=$1 AND action='job-settings:manage'",
            [revokee],
          ),
      );
      assert.equal(await revisionCount(), 4);
      // Only the manage grant is gone, so the read still answers the newest revision.
      assert.equal((await read(revokee, 1)).revision, 4);

      // The unchanged-authority control saves.
      await locker.query('BEGIN');
      await locker.query('SELECT pg_advisory_xact_lock(7240173008)');
      const control = save(
        { ...lowest, jobBatchSize: 7 },
        4,
        randomUUID(),
        actor,
        2,
        replica,
      );
      await waitForLockWait();
      await locker.query('COMMIT');
      const controlled = await control;
      saved.push(controlled.requestId);
      assert.equal(controlled.revision, 5);
      assert.equal(await revisionCount(), 5);
      assert.equal((await read(actor, 2)).revision, 5);
    } finally {
      await locker.query('ROLLBACK').catch(() => undefined);
    }

    // Each successful save writes one job-settings-changed event with its revision, actor,
    // request target, and district scope. A replay, a conflict, and a denied save write none.
    const eventRequest = randomUUID();
    const eventCorrelation = randomUUID();
    const eventSaved = await save(
      { ...lowest, batchConcurrency: 6 },
      5,
      eventRequest,
      actor,
      2,
      runtime,
      eventCorrelation,
    );
    saved.push(eventRequest);
    assert.equal(eventSaved.revision, 6);
    assert.deepEqual(
      (
        await migrator.query(
          'SELECT event,actor_id,target_id,resource_scope,detail FROM cc.security_events WHERE correlation_id=$1',
          [eventCorrelation],
        )
      ).rows,
      [
        {
          event: 'job-settings-changed',
          actor_id: actor,
          target_id: eventRequest,
          resource_scope: { kind: 'district', customerId },
          detail: 'revision:6',
        },
      ],
    );
    const replayCorrelation = randomUUID();
    assert.deepEqual(
      await save(
        { ...lowest, batchConcurrency: 6 },
        5,
        eventRequest,
        actor,
        2,
        runtime,
        replayCorrelation,
      ),
      eventSaved,
    );
    const conflictCorrelation = randomUUID();
    await assert.rejects(
      save(
        { ...lowest, batchConcurrency: 6 },
        5,
        randomUUID(),
        actor,
        2,
        runtime,
        conflictCorrelation,
      ),
      conflict,
    );
    const deniedCorrelation = randomUUID();
    await assert.rejects(
      save(
        { ...lowest, batchConcurrency: 6 },
        6,
        randomUUID(),
        reader,
        1,
        runtime,
        deniedCorrelation,
      ),
      denied,
    );
    assert.equal(
      (
        await migrator.query(
          'SELECT count(*)::int AS count FROM cc.security_events WHERE correlation_id=ANY($1::uuid[])',
          [[replayCorrelation, conflictCorrelation, deniedCorrelation]],
        )
      ).rows[0].count,
      0,
    );

    return [
      'job settings hold their two actions, their five bounds, and the installer value of a null batchConcurrency: pass',
      'job settings saves keep the request replay, the expected revision, and the two conflict details: pass',
      'job settings refuse a numeric-string batchConcurrency, and the receipt and state of a numeric or null revision parse: pass',
      'job settings reads and saves refuse a caller without the action and a caller of another district: pass',
      'another database role executes no job settings entrypoint, and the runtime role holds all three: pass',
      'job settings reads name the actor and the time of the newest revision: pass',
      'a permission change, a disabled person, or a revoked manage grant during the global access lock refuses the save and adds no revision: pass',
      'job settings saves write one job-settings-changed event with the revision, actor, request target, and district scope, and a replay or refused save writes none: pass',
    ];
  } finally {
    for (const id of saved)
      await migrator
        .query('DELETE FROM cc.job_settings_revisions WHERE request_id=$1', [
          id,
        ])
        .catch(() => undefined);
    for (const id of principalIds) {
      await migrator
        .query('DELETE FROM cc.application_grants WHERE principal_id=$1', [id])
        .catch(() => undefined);
      // Audit card 3: security events stay, and so do the principals they name (eng-lead ruling
      // P4).
      await migrator
        .query(
          `DELETE FROM cc.application_principals p
            WHERE p.id=$1 AND NOT EXISTS (
              SELECT 1 FROM cc.security_events e
                WHERE e.actor_id=p.id OR e.target_id=p.id)`,
          [id],
        )
        .catch(() => undefined);
    }
  }
}
