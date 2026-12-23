import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { clearAccessRows } from './access-cleanup.mjs';
import { clearJobs } from './job-cleanup.mjs';

/**
 * Job execution slice 7a: the sync-by-ID functions of migration 043, the two type rows of
 * `cc.job_type_kinds`, and the start path of `cc.create_job` for `deviceSync` and `userSync`.
 *
 * G1  a job of the two types carries its kind, entity type, display prefix, and target count
 * G2  `cc.sync_job_targets` keeps the covered IDs in input order and names their distinct paths
 * G3  a scoped person keeps the IDs on a read scope path and refuses a fully refused list 42501
 * G4  a person without the read grant is refused 42501 and writes nothing
 * G5  a non-plain ID, an empty list, and a missing list raise 22023
 * G6  another customer raises the connection refusal and writes nothing
 * G7  `cc.job_google_credential` answers the generation and credential of its job only
 * G8  a changed generation and a disconnected connection name their DETAIL
 * G9  `cc.sync_jobs_running` follows the executions of the two types only
 * G10 the runtime role holds the four entry points and PUBLIC holds none
 */
export async function qualifyJobSyncById({
  runtime,
  migrator,
  second,
  issuer,
}) {
  const results = [];
  const failures = [];
  const createdJobs = [];
  const principals = [];
  const roles = [];
  const collections = [];
  const devices = [];
  const users = [];
  const admin = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows);
  const adminRow = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows[0]);
  const call = (text, values = []) =>
    runtime.query(text, values).then((answer) => answer.rows[0].result);
  const check = async (name, body) => {
    try {
      await body();
      results.push(`${name}: pass`);
    } catch (error) {
      failures.push(name);
      results.push(`${name}: FAIL ${error.message}`);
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
  const rejectDetail = (promise, code, detail) =>
    assert.rejects(promise, (error) => {
      assert.equal(error.code, code);
      assert.equal(error.detail, detail);
      return true;
    });

  const connection = await adminRow(
    'SELECT customer_id, generation, active FROM cc.google_connection LIMIT 1',
  );
  const customer = connection.customer_id;
  const wasActive = connection.active;
  // A prior suite may restore the connection to the disabled state it found, so this suite turns
  // it on for its checks and puts it back at the end.
  await admin('UPDATE cc.google_connection SET active=true WHERE singleton');

  /** Delete the jobs of one check. The principals, devices, and users serve every check. */
  async function clean() {
    for (const jobId of createdJobs.splice(0)) {
      await clearJobs(admin, 'job_id=$1', [jobId]);
    }
  }

  /** Delete every row this suite made, in reference order. */
  async function finish() {
    await clean();
    await admin('DELETE FROM cc.devices WHERE device_id=ANY($1::text[])', [
      devices.splice(0),
    ]);
    await admin('DELETE FROM cc.users WHERE user_id=ANY($1::text[])', [
      users.splice(0),
    ]);
    await clearAccessRows(admin, { principals, roles, collections });
    await admin(
      'DELETE FROM cc.application_grants WHERE principal_id=ANY($1::uuid[])',
      [principals],
    );
    await admin(
      'DELETE FROM cc.application_principals WHERE id=ANY($1::uuid[])',
      [principals.splice(0)],
    );
    await admin('UPDATE cc.google_connection SET active=$1 WHERE singleton', [
      wasActive,
    ]);
  }

  async function principal(label) {
    const id = randomUUID();
    await admin(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
      [id, issuer, id, `Job sync by id ${label}`],
    );
    principals.push(id);
    return id;
  }
  async function grant(principalId, action) {
    await admin(
      'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
      [
        principalId,
        action,
        JSON.stringify({ kind: 'district', customerId: customer }),
      ],
    );
  }
  /** One scoped person: a role with the read action, one collection, and one scope path. */
  async function scopedPrincipal(path, action = 'devices:read') {
    const id = await principal('scoped');
    const roleId = randomUUID();
    await admin('INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)', [
      roleId,
      `Sync scope ${roleId.slice(0, 8)}`,
    ]);
    roles.push(roleId);
    await admin(
      'INSERT INTO cc.access_role_actions(role_id,action) VALUES($1,$2)',
      [roleId, action],
    );
    const collectionId = randomUUID();
    await admin(
      'INSERT INTO cc.org_unit_collections(collection_id,customer_id,name) VALUES($1,$2,$3)',
      [collectionId, customer, `Sync scope ${collectionId.slice(0, 8)}`],
    );
    collections.push(collectionId);
    const assignmentId = randomUUID();
    await admin(
      'INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id) VALUES($1,$2,$3,$4)',
      [assignmentId, id, roleId, collectionId],
    );
    await admin(
      'INSERT INTO cc.access_scope_paths(principal_id,action,org_unit_path,assignment_id) VALUES($1,$2,$3,$4)',
      [id, action, path, assignmentId],
    );
    return id;
  }
  async function device(id, path) {
    await admin(
      `INSERT INTO cc.devices(customer_id,device_id,serial_number,org_unit_path,last_entity_sync)
       VALUES($1,$2,$3,$4,clock_timestamp())`,
      [customer, id, `SN-${id}`, path],
    );
    devices.push(id);
  }
  async function user(id, path) {
    await admin(
      `INSERT INTO cc.users(customer_id,user_id,primary_email,org_unit_path,suspended,archived,two_step_enrolled,last_entity_sync)
       VALUES($1,$2,$3,$4,false,false,false,clock_timestamp())`,
      [customer, id, `${id}@example.org`, path],
    );
    users.push(id);
  }

  const create = async (actor, type, targetCount = null, paths = null) => {
    const jobId = randomUUID();
    const answer = await call(
      'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
      [
        actor,
        1,
        customer,
        jobId,
        type,
        'job_execution',
        targetCount,
        paths,
        randomUUID(),
        null,
        null,
      ],
    );
    createdJobs.push(jobId);
    return { jobId, answer };
  };
  const targets = (actor, type, ids) =>
    call('SELECT cc.sync_job_targets($1,$2,$3,$4,$5) AS result', [
      actor,
      1,
      customer,
      type,
      JSON.stringify(ids),
    ]);

  const full = await principal('full');
  await grant(full, 'devices:read');
  await grant(full, 'users:read');

  const tag = randomUUID().slice(0, 8);
  await device(`s1-${tag}`, '/Schools/A');
  await device(`s2-${tag}`, '/Schools/B');
  await user(`su1-${tag}`, '/Schools/A');
  const d1 = `s1-${tag}`;
  const d2 = `s2-${tag}`;
  const u1 = `su1-${tag}`;

  await check(
    'G1: create_job maps deviceSync and userSync to their kind and entity type',
    async () => {
      const deviceJob = await create(full, 'deviceSync', 2);
      assert.match(deviceJob.answer.displayId, /^REF-[0-9]+$/);
      assert.equal(deviceJob.answer.batchSize, 500);
      const row = await adminRow(
        'SELECT type,kind,entity_type,target_count,workflow,config_path FROM cc.jobs WHERE job_id=$1',
        [deviceJob.jobId],
      );
      assert.deepEqual(row, {
        type: 'deviceSync',
        kind: 'inventory-refresh',
        entity_type: 'device',
        target_count: 2,
        workflow: 'job_execution',
        config_path: `${deviceJob.jobId}/jobConfig.json`,
      });
      const userJob = await create(full, 'userSync', 1);
      const userRow = await adminRow(
        'SELECT type,kind,entity_type,target_count FROM cc.jobs WHERE job_id=$1',
        [userJob.jobId],
      );
      assert.deepEqual(userRow, {
        type: 'userSync',
        kind: 'inventory-refresh',
        entity_type: 'user',
        target_count: 1,
      });
    },
  );

  await check(
    'G1: an unregistered type raises job-type-unavailable',
    async () => {
      await rejectDetail(
        call(
          'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
          [
            full,
            1,
            customer,
            randomUUID(),
            'unregisteredType',
            'job_execution',
            1,
            null,
            randomUUID(),
            null,
            null,
          ],
        ),
        '22023',
        'job-type-unavailable',
      );
    },
  );

  await check(
    'G2: a sync type refuses a person who lost the read grant while create_job waits',
    async () => {
      const lockActor = await principal('lock');
      await grant(lockActor, 'devices:read');
      const refusedJob = randomUUID();
      await second.query('BEGIN');
      await second.query(
        'SELECT 1 FROM cc.application_principals WHERE id=$1 FOR UPDATE',
        [lockActor],
      );
      const pending = migrator.query(
        'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
        [
          lockActor,
          1,
          customer,
          refusedJob,
          'deviceSync',
          'job_execution',
          1,
          null,
          randomUUID(),
          null,
          null,
        ],
      );
      // The call blocks on the principal row that this session holds.
      await new Promise((resolve) => setTimeout(resolve, 250));
      await second.query(
        'DELETE FROM cc.application_grants WHERE principal_id=$1 AND action=$2',
        [lockActor, 'devices:read'],
      );
      await second.query('COMMIT');
      await assert.rejects(pending, (error) => {
        assert.equal(error.code, '22023');
        assert.equal(error.detail, 'permission-changed');
        return true;
      });
      const refusedRow = (
        await second.query('SELECT 1 FROM cc.jobs WHERE job_id=$1', [
          refusedJob,
        ])
      ).rows[0];
      assert.equal(refusedRow, undefined);
      // The control keeps the grant: the same call creates the job.
      await grant(lockActor, 'devices:read');
      const control = await create(lockActor, 'deviceSync', 1);
      const controlRow = await adminRow(
        'SELECT target_count FROM cc.jobs WHERE job_id=$1',
        [control.jobId],
      );
      assert.equal(controlRow.target_count, 1);
      await clean();
    },
  );

  await check(
    'G2: a sync type refuses a person who lost the read grant while create_job waits on the connection',
    async () => {
      const lockActor = await principal('connection wait');
      await grant(lockActor, 'devices:read');
      const refusedJob = randomUUID();
      // A failing wait releases the lock below; clean() then removes any job the released call
      // created, so a failed check leaves no row behind.
      createdJobs.push(refusedJob);
      const migratorPid = Number(
        (await migrator.query('SELECT pg_backend_pid() AS pid')).rows[0].pid,
      );
      const secondPid = (await second.query('SELECT pg_backend_pid() AS pid'))
        .rows[0].pid;
      let pending = null;
      let transaction = false;
      try {
        await second.query('BEGIN');
        transaction = true;
        await second.query(
          'SELECT 1 FROM cc.google_connection WHERE singleton FOR UPDATE',
        );
        pending = migrator.query(
          'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
          [
            lockActor,
            1,
            customer,
            refusedJob,
            'deviceSync',
            'job_execution',
            1,
            null,
            randomUUID(),
            null,
            null,
          ],
        );
        // The call passes the principal lock and the admission check, then waits on the connection
        // row. The revocation below commits after admission, so only the repeated read gate of the
        // post-lock check can refuse the start (guard G2, review round 1 R2). The wait reads the
        // blocker of the one migrator backend through pg_blocking_pids, so a loaded CI host does
        // not race a pg_stat_activity scan.
        let waits = false;
        const deadline = Date.now() + 10_000;
        while (!waits && Date.now() < deadline) {
          const row = (
            await second.query(
              'SELECT $2::int = ANY(pg_blocking_pids($1::int)) AS held',
              [migratorPid, secondPid],
            )
          ).rows[0];
          waits = row.held === true;
          if (!waits) await new Promise((resolve) => setTimeout(resolve, 20));
        }
        assert.equal(waits, true, 'create_job waits on the connection row');
        await second.query(
          'DELETE FROM cc.application_grants WHERE principal_id=$1 AND action=$2',
          [lockActor, 'devices:read'],
        );
        await second.query('COMMIT');
        transaction = false;
        await assert.rejects(pending, (error) => {
          assert.equal(error.code, '42501');
          return true;
        });
        pending = null;
      } finally {
        // A failed assertion must release the connection row and settle the blocked call;
        // otherwise the migrator client stays busy and every later check waits forever.
        if (transaction) await second.query('ROLLBACK').catch(() => undefined);
        if (pending !== null) await pending.catch(() => undefined);
      }
      const refusedRow = (
        await second.query('SELECT 1 FROM cc.jobs WHERE job_id=$1', [
          refusedJob,
        ])
      ).rows[0];
      assert.equal(refusedRow, undefined);
      // The control keeps the grant across the same wait: the call creates the job.
      await grant(lockActor, 'devices:read');
      const controlJob = randomUUID();
      await second.query('BEGIN');
      await second.query(
        'SELECT 1 FROM cc.google_connection WHERE singleton FOR UPDATE',
      );
      const control = migrator.query(
        'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
        [
          lockActor,
          1,
          customer,
          controlJob,
          'deviceSync',
          'job_execution',
          1,
          null,
          randomUUID(),
          null,
          null,
        ],
      );
      await new Promise((resolve) => setTimeout(resolve, 250));
      await second.query('COMMIT');
      await control;
      createdJobs.push(controlJob);
      const controlRow = await adminRow(
        'SELECT target_count FROM cc.jobs WHERE job_id=$1',
        [controlJob],
      );
      assert.equal(controlRow.target_count, 1);
      await clean();
    },
  );

  await check(
    'G2: the scope filter keeps input order and distinct paths',
    async () => {
      const answer = await targets(full, 'device', [d2, d1]);
      assert.deepEqual(answer.ids, [d2, d1]);
      assert.deepEqual(answer.paths, ['/Schools/A', '/Schools/B']);
    },
  );

  await check(
    'G2: an ID without a stored row makes the whole path list null',
    async () => {
      const answer = await targets(full, 'device', [d1, 'missing1']);
      assert.deepEqual(answer.ids, [d1, 'missing1']);
      assert.equal(answer.paths, null);
      const userAnswer = await targets(full, 'user', [u1, 'missing1']);
      assert.deepEqual(userAnswer.ids, [u1, 'missing1']);
      assert.equal(userAnswer.paths, null);
    },
  );

  await check(
    'G3: a scoped person keeps the IDs on the read scope path',
    async () => {
      const scoped = await scopedPrincipal('/Schools/A');
      const answer = await targets(scoped, 'device', [d2, d1]);
      assert.deepEqual(answer.ids, [d1]);
      assert.deepEqual(answer.paths, ['/Schools/A']);
    },
  );

  await check(
    'G3: a fully refused scoped list raises the read authority 42501',
    async () => {
      const scoped = await scopedPrincipal('/Schools/A');
      await assert.rejects(targets(scoped, 'device', [d2]), (error) => {
        assert.equal(error.code, '42501');
        assert.match(error.message, /Device read authority is required\./);
        return true;
      });
    },
  );

  await check(
    'G4: a person without the read grant is refused and writes nothing',
    async () => {
      const stranger = await principal('stranger');
      await assert.rejects(targets(stranger, 'user', [u1]), (error) => {
        assert.equal(error.code, '42501');
        assert.match(error.message, /User read authority is required\./);
        return true;
      });
    },
  );

  await check(
    'G5: a non-plain ID, an empty list, and a missing list raise 22023',
    async () => {
      for (const ids of [['a/b'], [1], []]) {
        await rejectCode(targets(full, 'device', ids), '22023');
      }
      await rejectCode(
        call('SELECT cc.sync_job_targets($1,$2,$3,$4,NULL) AS result', [
          full,
          1,
          customer,
          'device',
        ]),
        '22023',
      );
    },
  );

  await check(
    'G6: another customer raises the connection refusal with its released code',
    async () => {
      // Review round 1, R9: the released function and the routes answer 409 for P0001
      // `connection-changed`.
      await rejectDetail(
        call('SELECT cc.sync_job_targets($1,$2,$3,$4,$5) AS result', [
          full,
          1,
          'C0othercustomer',
          'device',
          JSON.stringify([d1]),
        ]),
        'P0001',
        'connection-changed',
      );
    },
  );

  await check(
    'R1: a scoped device reader starts a deviceSync job through create_job',
    async () => {
      const scoped = await scopedPrincipal('/Schools/A');
      const kept = await targets(scoped, 'device', [d2, d1]);
      assert.deepEqual(kept.ids, [d1]);
      const job = await create(scoped, 'deviceSync', 1, kept.paths);
      const row = await adminRow(
        'SELECT requested_by,entity_type,generation,target_org_unit_paths FROM cc.jobs WHERE job_id=$1',
        [job.jobId],
      );
      assert.equal(row.requested_by, scoped);
      assert.equal(row.entity_type, 'device');
      assert.equal(row.generation, connection.generation);
      assert.deepEqual(row.target_org_unit_paths, ['/Schools/A']);
    },
  );

  await check(
    'R1: a scoped user reader starts a userSync job through create_job',
    async () => {
      const scoped = await scopedPrincipal('/Schools/A', 'users:read');
      const kept = await targets(scoped, 'user', [u1]);
      assert.deepEqual(kept.ids, [u1]);
      const job = await create(scoped, 'userSync', 1, kept.paths);
      const row = await adminRow(
        'SELECT requested_by,entity_type,target_org_unit_paths FROM cc.jobs WHERE job_id=$1',
        [job.jobId],
      );
      assert.equal(row.requested_by, scoped);
      assert.equal(row.entity_type, 'user');
      assert.deepEqual(row.target_org_unit_paths, ['/Schools/A']);
    },
  );

  await check(
    'R1: a requested sync with one unknown ID beside a known ID stores a null path list',
    async () => {
      const devicePaths = await targets(full, 'device', [d1, 'missing1']);
      assert.equal(devicePaths.paths, null);
      const deviceJob = await create(full, 'deviceSync', 2, devicePaths.paths);
      const userPaths = await targets(full, 'user', [u1, 'missing1']);
      assert.equal(userPaths.paths, null);
      const userJob = await create(full, 'userSync', 2, userPaths.paths);
      const rows = await admin(
        'SELECT job_id,target_org_unit_paths FROM cc.jobs WHERE job_id=ANY($1::uuid[])',
        [[deviceJob.jobId, userJob.jobId]],
      );
      assert.equal(rows.length, 2);
      assert.ok(rows.every((row) => row.target_org_unit_paths === null));
    },
  );

  await check(
    'R1: the built-in Asset Super Admin role starts both sync types',
    async () => {
      const builtin = await principal('asset super admin');
      await admin(
        'INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id) VALUES($1,$2,$3,NULL)',
        [randomUUID(), builtin, '00000000-0000-4000-8000-000000000002'],
      );
      const deviceJob = await create(builtin, 'deviceSync', 1);
      const userJob = await create(builtin, 'userSync', 1);
      const rows = await admin(
        'SELECT type FROM cc.jobs WHERE job_id=ANY($1::uuid[]) ORDER BY type',
        [[deviceJob.jobId, userJob.jobId]],
      );
      assert.deepEqual(
        rows.map((entry) => entry.type),
        ['deviceSync', 'userSync'],
      );
    },
  );

  await check(
    'R2: a connection disabled while create_job waits refuses the start after the lock',
    async () => {
      const lockActor = await principal('connection-lock');
      await grant(lockActor, 'devices:read');
      const refusedJob = randomUUID();
      await second.query('BEGIN');
      await second.query(
        'SELECT 1 FROM cc.google_connection WHERE customer_id=$1 FOR UPDATE',
        [customer],
      );
      const pending = migrator.query(
        'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
        [
          lockActor,
          1,
          customer,
          refusedJob,
          'deviceSync',
          'job_execution',
          1,
          null,
          randomUUID(),
          null,
          null,
        ],
      );
      // The call blocks on the connection row that this session holds.
      await new Promise((resolve) => setTimeout(resolve, 250));
      await second.query(
        'UPDATE cc.google_connection SET active=false WHERE customer_id=$1',
        [customer],
      );
      await second.query('COMMIT');
      try {
        // The refusal keeps the released P0001 code and DETAIL (review round 1, R9).
        await rejectDetail(pending, 'P0001', 'connection-changed');
        const refusedRow = (
          await second.query('SELECT 1 FROM cc.jobs WHERE job_id=$1', [
            refusedJob,
          ])
        ).rows[0];
        assert.equal(refusedRow, undefined);
      } finally {
        await admin(
          'UPDATE cc.google_connection SET active=true WHERE customer_id=$1',
          [customer],
        );
      }
      // The control keeps the connection active: the same call creates the job.
      const control = await create(lockActor, 'deviceSync', 1);
      const controlRow = await adminRow(
        'SELECT target_count FROM cc.jobs WHERE job_id=$1',
        [control.jobId],
      );
      assert.equal(controlRow.target_count, 1);
    },
  );

  await check(
    'G7: the job credential answers its own generation and credential',
    async () => {
      const job = await create(full, 'deviceSync', 1);
      const answer = await call(
        'SELECT cc.job_google_credential($1,$2) AS result',
        [customer, job.jobId],
      );
      assert.equal(answer.generation, connection.generation);
      const stored = await adminRow(
        `SELECT c.id AS credential_id, c.envelope FROM cc.google_connection g
       JOIN cc.google_credentials c ON c.id=g.credential_id WHERE g.customer_id=$1`,
        [customer],
      );
      assert.equal(answer.credentialId, stored.credential_id);
      assert.deepEqual(answer.envelope, stored.envelope);
      await rejectCode(
        call('SELECT cc.job_google_credential($1,$2) AS result', [
          'C0othercustomer',
          job.jobId,
        ]),
        '22023',
      );
    },
  );

  await check(
    'G8: a changed generation and a disconnected connection name their DETAIL',
    async () => {
      const job = await create(full, 'deviceSync', 1);
      const storedGeneration = (
        await adminRow('SELECT generation FROM cc.jobs WHERE job_id=$1', [
          job.jobId,
        ])
      ).generation;
      await admin(
        'UPDATE cc.jobs SET generation=generation+1 WHERE job_id=$1',
        [job.jobId],
      );
      await rejectDetail(
        call('SELECT cc.job_google_credential($1,$2) AS result', [
          customer,
          job.jobId,
        ]),
        'P0001',
        'credential-changed',
      );
      await admin('UPDATE cc.jobs SET generation=$2 WHERE job_id=$1', [
        job.jobId,
        storedGeneration,
      ]);
      await admin('UPDATE cc.google_connection SET active=false');
      try {
        await rejectDetail(
          call('SELECT cc.job_google_credential($1,$2) AS result', [
            customer,
            job.jobId,
          ]),
          'P0001',
          'connection-disconnected',
        );
      } finally {
        await admin('UPDATE cc.google_connection SET active=true');
      }
    },
  );

  await check(
    'G9: sync_jobs_running follows the executions of the two types only',
    async () => {
      const job = await create(full, 'deviceSync', 1);
      assert.equal(
        await call('SELECT cc.sync_jobs_running($1,$2) AS result', [
          customer,
          'device',
        ]),
        true,
      );
      const execution = await call(
        'SELECT cc.create_job_execution($1,$2,$3,$4,$5) AS result',
        [customer, job.jobId, 'start', `kestra-${randomUUID()}`, ['split']],
      );
      assert.equal(
        await call('SELECT cc.sync_jobs_running($1,$2) AS result', [
          customer,
          'device',
        ]),
        true,
      );
      await call(
        'SELECT cc.finalize_job_execution($1,$2,$3,$4,$5,$6) AS result',
        [customer, execution.executionId, 'failed', 0, 1, null],
      );
      assert.equal(
        await call('SELECT cc.sync_jobs_running($1,$2) AS result', [
          customer,
          'device',
        ]),
        false,
      );
      assert.equal(
        await call('SELECT cc.sync_jobs_running($1,$2) AS result', [
          customer,
          'user',
        ]),
        false,
      );
      assert.equal(
        await call('SELECT cc.sync_jobs_running($1,$2) AS result', [
          customer,
          'group',
        ]),
        false,
      );
    },
  );

  await check(
    'R7: the visible execution failure read answers the execution code under the customer fence',
    async () => {
      const job = await create(full, 'deviceSync', 1);
      const executionId = randomUUID();
      await admin(
        `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,status,
          folder_path,success_count,failure_count,failure,started_at,finished_at,run_subject)
         VALUES($1,$2,1,'start',$3,'failed',$4,0,1,'permission-denied',
           clock_timestamp(),clock_timestamp(),(SELECT requested_by FROM cc.jobs WHERE job_id=$2))`,
        [
          executionId,
          job.jobId,
          `fixture-${executionId}`,
          `${job.jobId}/${executionId}`,
        ],
      );
      assert.equal(
        await call('SELECT cc.job_execution_failure($1,$2) AS result', [
          customer,
          job.jobId,
        ]),
        'permission-denied',
      );
      // Another customer reads no row of the job.
      assert.equal(
        await call('SELECT cc.job_execution_failure($1,$2) AS result', [
          'C0othercustomer',
          job.jobId,
        ]),
        null,
      );
      // A job without an execution answers its header failure, which a new-model job leaves null.
      const bare = await create(full, 'deviceSync', 1);
      assert.equal(
        await call('SELECT cc.job_execution_failure($1,$2) AS result', [
          customer,
          bare.jobId,
        ]),
        null,
      );
    },
  );

  await check(
    'G10: the runtime role holds the four entry points and PUBLIC holds none',
    async () => {
      for (const signature of [
        'cc.sync_job_targets(uuid,integer,text,text,jsonb)',
        'cc.job_google_credential(text,uuid)',
        'cc.sync_jobs_running(text,text)',
        'cc.job_execution_failure(text,uuid)',
      ]) {
        const row = await adminRow(
          'SELECT has_function_privilege($1,$2,$3) AS allowed',
          ['cc-app', signature, 'EXECUTE'],
        );
        assert.equal(
          row.allowed,
          true,
          `${signature} must be executable by the runtime role`,
        );
        const publicRow = await adminRow(
          "SELECT has_function_privilege('public',$1,'EXECUTE') AS allowed",
          [signature],
        );
        assert.equal(
          publicRow.allowed,
          false,
          `${signature} must refuse PUBLIC`,
        );
      }
    },
  );

  await finish();
  if (failures.length > 0)
    throw new Error(`Sync by id checks failed: ${failures.join(' | ')}`);
  return [...results, ...failures];
}
