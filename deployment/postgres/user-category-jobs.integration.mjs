import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { clearJobs } from './job-cleanup.mjs';

/**
 * K16: the retained checks of the user category job suite. The job failure vocabulary holds the
 * three category codes; an observation time keeps the microseconds of its read through
 * `cc.upsert_users`; a fresh migration holds no old device write path object; and the retained
 * `cc.device_update_receipt(uuid)` stays private.
 */
export async function qualifyUserCategoryJobs({ runtime, migrator, issuer }) {
  const connection = (
    await migrator.query('SELECT * FROM cc.google_connection')
  ).rows[0];
  const customer = connection.customer_id;
  const generation = connection.generation;
  const principals = [];
  const jobIds = [];
  const userIds = [];
  const results = [];
  const failures = [];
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
  const one = (text, values = []) =>
    migrator.query(text, values).then((rows) => rows.rows[0]);
  const result = (text, values = []) =>
    runtime.query(text, values).then((rows) => rows.rows[0].result);
  const principal = async (label, grants = []) => {
    const id = randomUUID();
    await migrator.query(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
      [id, issuer, `k16-${label}-${id}`, `K16 ${label}`],
    );
    for (const [action, scope] of grants)
      await migrator.query(
        'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
        [id, action, JSON.stringify(scope)],
      );
    principals.push(id);
    return id;
  };
  const platform = { kind: 'platform' };
  const storeUser = async (userId, customSchemas, lastEntitySync = null) => {
    userIds.push(userId);
    await migrator.query(
      `INSERT INTO cc.users(customer_id,user_id,primary_email,org_unit_path,suspended,archived,
        two_step_enrolled,custom_schemas,last_entity_sync)
       VALUES($1,$2,$3,'/Students',false,false,false,$4,
         COALESCE($5::text::timestamptz,clock_timestamp()))`,
      [
        customer,
        userId,
        `${userId}@example.org`,
        JSON.stringify(customSchemas),
        lastEntitySync,
      ],
    );
  };
  const customSchemas = async (userId) =>
    (
      await one(
        'SELECT custom_schemas FROM cc.users WHERE customer_id=$1 AND user_id=$2',
        [customer, userId],
      )
    ).custom_schemas;
  /** One typed category job. */
  const makeJob = async ({ action }) => {
    const jobId = randomUUID();
    const number = (await one("SELECT nextval('cc.job_number_cat') AS number"))
      .number;
    const row = (
      await migrator.query(
        `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,
          action,requested_by,generation,target_count,correlation_id)
         VALUES($1,cc.job_display_id('CAT',$2),$3,'user-schema-change','devices','user','accepted',
          $4,$5,$6,1,$7)
         RETURNING display_id`,
        [jobId, number, customer, action, manager, generation, randomUUID()],
      )
    ).rows[0];
    jobIds.push(jobId);
    return { jobId, displayId: row.display_id };
  };
  const endJob = async (jobId, status = 'failed') => {
    // A cancelled job carries its request (jobs_check8), so the cleanup names the manager.
    if (status === 'cancelled') {
      await migrator.query(
        `UPDATE cc.jobs SET status='cancelled',cancel_requested_at=clock_timestamp(),
          cancel_requested_by=$2,finished_at=clock_timestamp() WHERE job_id=$1`,
        [jobId, manager],
      );
      return;
    }
    await migrator.query(
      'UPDATE cc.jobs SET status=$2,finished_at=clock_timestamp() WHERE job_id=$1',
      [jobId, status],
    );
  };
  /**
   * The read time of one R7 observation. The text form keeps the microseconds that the `pg` driver
   * drops when it parses a `timestamptz` into a `Date`, so an observation read in the same
   * millisecond as a user write still sorts after that write. The checks pass no `at` value; the
   * regression passes a pinned instant through the same conversion.
   */
  const observationTime = async (at = null) =>
    (
      await one(
        'SELECT COALESCE($1::text::timestamptz, clock_timestamp())::text AS now',
        [at],
      )
    ).now;
  /** One user page observation at a chosen read time, as the user sync delivers it (R7). */
  const observeUser = (userId, customSchemas, observedAt) =>
    result('SELECT cc.upsert_users($1,$2,$3) AS result', [
      customer,
      JSON.stringify([
        {
          userId,
          primaryEmail: `${userId}@example.org`,
          orgUnitPath: '/Students',
          givenName: 'K16',
          familyName: 'Observation',
          fullName: 'K16 Observation',
          suspended: false,
          archived: false,
          twoStepEnrolled: false,
          isAdmin: false,
          isDelegatedAdmin: false,
          aliases: [],
          customSchemas,
        },
      ]),
      observedAt,
    ]);

  // A manager holds users:schema-manage and jobs:manage at the customer.
  const manager = await principal('manager', [
    ['users:schema-manage', platform],
    ['users:read', platform],
    ['jobs:manage', platform],
  ]);

  try {
    await check(
      'K16 the job failure vocabulary holds the three category codes',
      async () => {
        const job = await makeJob({
          action: 'create-category',
          schemaName: 'VocabularyInfo',
          body: {
            schemaName: 'VocabularyInfo',
            displayName: 'Vocabulary Info',
            fields: [
              { fieldName: 'Code', displayName: 'Code', fieldType: 'STRING' },
            ],
          },
        });
        for (const failure of [
          'name-in-use',
          'category-changed',
          'not-found',
          'account-protected',
        ]) {
          await migrator.query(
            'UPDATE cc.jobs SET failure=$2 WHERE job_id=$1',
            [job.jobId, failure],
          );
        }
        await assert.rejects(
          migrator.query(
            "UPDATE cc.jobs SET failure='not-a-code' WHERE job_id=$1",
            [job.jobId],
          ),
          (error) => error.code === '23514',
        );
        // The closed predicate of the failure check reads the same list, account-protected included.
        const known = await migrator.query(
          'SELECT cc.job_failure_known($1) AS known',
          ['account-protected'],
        );
        assert.equal(
          known.rows[0].known,
          true,
          'account-protected is a known code',
        );
        const unknown = await migrator.query(
          'SELECT cc.job_failure_known($1) AS known',
          ['not-a-code'],
        );
        assert.equal(
          unknown.rows[0].known,
          false,
          'an unknown code stays unknown',
        );
        await endJob(job.jobId, 'cancelled');
      },
    );

    await check(
      'K16 an observation time keeps the microseconds of its read (R7)',
      async () => {
        // The `pg` driver parses a `timestamptz` into a `Date`, which holds milliseconds only. Pin
        // an instant 500 microseconds into its millisecond, then store a write one microsecond into
        // that same millisecond. The text read keeps its microseconds and sorts after the write;
        // the Date form of the same instant drops them and sorts before it. Neither outcome depends
        // on where the clock falls inside its millisecond.
        const pinned = (
          await one(
            "SELECT (date_trunc('milliseconds', clock_timestamp()) + interval '500 microseconds')::text AS at",
          )
        ).at;
        const observed = await observationTime(pinned);
        const synced = (
          await one(
            "SELECT (date_trunc('milliseconds', $1::timestamptz) + interval '1 microsecond')::text AS at",
            [observed],
          )
        ).at;
        // The fix: the observation keeps the pinned microseconds, so the newer read writes the row.
        await storeUser(
          'user-observation-1',
          { ObservationInfo: { Code: 'one' } },
          synced,
        );
        assert.equal(
          await observeUser(
            'user-observation-1',
            { ObservationInfo: { Code: 'two' } },
            observed,
          ),
          1,
        );
        assert.deepEqual(await customSchemas('user-observation-1'), {
          ObservationInfo: { Code: 'two' },
        });
        // The defect: the Date form the driver built before the fix truncates the same instant to
        // its millisecond, so the observation is older than the write and the upsert refuses it.
        const truncated = (
          await one('SELECT $1::timestamptz AS at', [observed])
        ).at;
        assert.ok(truncated instanceof Date);
        await storeUser(
          'user-observation-2',
          { ObservationInfo: { Code: 'one' } },
          synced,
        );
        assert.equal(
          await observeUser(
            'user-observation-2',
            { ObservationInfo: { Code: 'two' } },
            truncated,
          ),
          0,
        );
        assert.deepEqual(await customSchemas('user-observation-2'), {
          ObservationInfo: { Code: 'one' },
        });
        // The shared conversion must answer the pinned instant, not a fresh clock read.
        assert.equal(
          (
            await one('SELECT $1::timestamptz = $2::timestamptz AS same', [
              observed,
              pinned,
            ])
          ).same,
          true,
        );
      },
    );

    await check(
      'B10e a fresh migration holds no old write path object',
      async () => {
        const functions = [
          'accept_device_update_hold',
          'abandon_device_update_start',
          'claim_device_command_polls',
          'claim_device_update_batch',
          'claim_device_update_verification',
          'clean_device_update_hold',
          'complete_device_command_job',
          'confirm_device_update_preview',
          'device_command_poll_delay',
          'device_update_terminal_status',
          'due_device_command_polls',
          'fence_device_update_operations',
          'finalize_device_update_job',
          'finish_device_update_job',
          'prepare_device_update_finish',
          'read_device_update_verification',
          'record_device_command_poll_start',
          'record_device_update_start',
          'recover_device_update_jobs',
          'refresh_device_update_counters',
          'release_device_command_poll',
          'release_device_update_batch',
          'renew_device_update_batch',
          'report_device_update_backoff',
          'settle_device_command_polls',
          'settle_device_update_operations',
          'skip_device_update_pending',
        ];
        assert.deepEqual(
          (
            await migrator.query(
              `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
               WHERE n.nspname='cc' AND p.proname=ANY($1::text[]) ORDER BY p.proname`,
              [functions],
            )
          ).rows,
          [],
        );
        for (const table of [
          'device_update_batches',
          'device_update_operations',
          'device_update_operation_fields',
        ])
          assert.equal(
            (await one('SELECT to_regclass($1) AS name', [`cc.${table}`])).name,
            null,
          );
        assert.deepEqual(
          (
            await migrator.query(
              `SELECT indexname FROM pg_indexes WHERE schemaname='cc' AND
                indexname IN ('jobs_one_running','jobs_admission',
                  'device_update_jobs_waiting','jobs_admission_value') ORDER BY indexname`,
            )
          ).rows.map((row) => row.indexname),
          ['jobs_admission', 'jobs_one_running'],
        );
      },
    );

    await check(
      'B10e the device update receipt stays private and PUBLIC holds none',
      async () => {
        // The receipt keeps the private boundary of 017. Its SECURITY DEFINER callers run it, so the
        // application role takes no direct grant and the moved definition adds no privilege.
        assert.equal(
          (
            await one('SELECT has_function_privilege($1,$2,$3) AS granted', [
              'cc-app',
              'cc.device_update_receipt(uuid)',
              'EXECUTE',
            ])
          ).granted,
          false,
          'cc.device_update_receipt(uuid) stays private to its callers.',
        );
        // PostgreSQL grants EXECUTE on a new function to PUBLIC, so a definition that moved to a
        // later migration must take that grant back.
        assert.equal(
          (
            await one(
              `SELECT count(*)::integer AS n
               FROM pg_proc p JOIN pg_namespace s ON s.oid=p.pronamespace,
                 aclexplode(COALESCE(p.proacl,'{}'::aclitem[])) a
               WHERE s.nspname='cc' AND p.proname=ANY($1::text[]) AND
                 a.grantee=0 AND a.privilege_type='EXECUTE'`,
              [['device_update_receipt']],
            )
          ).n,
          0,
        );
      },
    );
  } finally {
    if (jobIds.length)
      await clearJobs(migrator, 'job_id=ANY($1::uuid[])', [jobIds]).catch(
        () => undefined,
      );
    if (userIds.length)
      await migrator
        .query(
          'DELETE FROM cc.users WHERE customer_id=$1 AND user_id=ANY($2::text[])',
          [customer, userIds],
        )
        .catch(() => undefined);
    for (const id of principals) {
      // The cancel writes its audit row, and the append-only event keeps the principal (audit
      // card 3, eng-lead ruling P4).
      await migrator
        .query('DELETE FROM cc.application_grants WHERE principal_id=$1', [id])
        .catch(() => undefined);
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

  if (failures.length)
    throw new Error(`User category job checks failed: ${failures.join(' | ')}`);
  return results;
}
