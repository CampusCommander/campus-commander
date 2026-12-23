import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  batchResultsPath,
  batchResultsRoundPath,
  createJobFileStore,
  resultsPath,
} from '@campus/job-files';
import { JobStepFrame } from '../../worker/src/job-steps.ts';
import { createSyncJobTypes } from '../../worker/src/sync-job-types.ts';
import {
  deviceSyncStateSchema,
  userSyncStateSchema,
} from '@campus/application-contracts';
import { clearJobs } from './job-cleanup.mjs';

/**
 * Job execution slice 7b: the full sync functions of migration 045 and the two `cc.job_type_kinds`
 * rows of `deviceFullSync` and `userFullSync` (design 7.2 rows, design 2.4 answer 7).
 *
 * F1  the two kind rows carry their prefix, kind, entity type, and read coverage action
 * F2  `cc.create_full_sync_job` writes a REF job with the `all-devices` scope and no target count
 * F3  one full sync of a type at a time refuses a second start with its route DETAIL and no row
 * F4  a terminal execution lets the next start of the type through
 * F5  a person who lost the read grant while the start waited is refused 42501, and the control
 *     with the grant kept creates the job
 * F6  `cc.page_cached_entity_ids` pages the cached IDs up to the listing start and nothing newer
 * F7  `cc.record_full_sync` writes the cache state row and refuses a job of another type
 * F8  the two projections follow the latest full sync execution, and a caller without job
 *     visibility sees no failure
 * F9  the runtime role executes each function and PUBLIC executes none
 * F10 a repeated absence advances the tombstone of a device, and a delayed presence cannot revive
 *     it
 * F11 the same fence holds for a user
 * F12 a job that a newer job of its type replaced never begins, and an aged job alone still begins
 * F13 a fresh full sync job answers running with no failure, and an aged one answers
 *     `request-failed`
 * F14 the single-step claim fences one live owner and recovers only its released attempt
 */
export async function qualifyFullSyncJobs({
  runtime,
  migrator,
  second,
  issuer,
}) {
  const results = [];
  const failures = [];
  const createdJobs = [];
  const principals = [];
  const devices = [];
  const users = [];
  const stores = [];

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
  await admin('UPDATE cc.google_connection SET active=true WHERE singleton');

  /** Delete the jobs of one check through the shared job teardown. */
  async function clean() {
    for (const jobId of createdJobs.splice(0)) {
      await clearJobs(admin, 'job_id=$1', [jobId]);
    }
    for (const directory of stores.splice(0))
      await rm(directory, { recursive: true, force: true });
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
    await admin(
      'DELETE FROM cc.application_grants WHERE principal_id=ANY($1::uuid[])',
      [principals],
    );
    // Audit card 3: security events stay, and so do the principals they name (eng-lead ruling
    // P4).
    await admin(
      `DELETE FROM cc.application_principals p
        WHERE p.id=ANY($1::uuid[]) AND NOT EXISTS (
          SELECT 1 FROM cc.security_events e
            WHERE e.actor_id=p.id OR e.target_id=p.id)`,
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
      [id, issuer, id, `Full sync ${label}`],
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
  async function device(id) {
    await admin(
      `INSERT INTO cc.devices(customer_id,device_id,serial_number,org_unit_path,last_entity_sync)
       VALUES($1,$2,$3,$4,clock_timestamp())`,
      [customer, id, `SN-${id}`, '/Schools/A'],
    );
    devices.push(id);
  }
  async function user(id) {
    await admin(
      `INSERT INTO cc.users(customer_id,user_id,primary_email,org_unit_path,suspended,archived,two_step_enrolled,last_entity_sync)
       VALUES($1,$2,$3,$4,false,false,false,clock_timestamp())`,
      [customer, id, `${id}@example.org`, '/Students'],
    );
    users.push(id);
  }

  const start = async (actor, type, customerId = customer) => {
    const jobId = randomUUID();
    const answer = await call(
      'SELECT cc.create_full_sync_job($1,$2,$3,$4,$5,$6,$7,$8) AS result',
      [actor, 1, customerId, jobId, type, 'job_execution', randomUUID(), null],
    );
    createdJobs.push(jobId);
    return { jobId, answer };
  };

  /**
   * One full sync job through the production worker frame and the real SQL functions. The Google
   * reader, the Redis cache, and the cipher are controlled, so the lane joins the frame to
   * PostgreSQL without a live Google call.
   */
  async function frameRun(type, over = {}) {
    const job = await start(owner, type);
    const directory = await mkdtemp(join(tmpdir(), 'cc-fs7b-'));
    stores.push(directory);
    const actualStore = await createJobFileStore({ location: directory });
    let failAppliedFinal = over.failAppliedFinal === true;
    let failAppliedRound = over.failAppliedAndFinal === true;
    if (over.failAppliedAndFinal === true) failAppliedFinal = true;
    // Review round 4, R11: the removal result file fails after its SQL committed, and the battery
    // result file fails after its upsert committed. The check names the removal result round after
    // it reads the plan, because the entity can sit in any removal slice.
    let failBatteryResult = over.failBatteryResult === true;
    const store = {
      ...actualStore,
      async writeJson(path, value, maxBytes) {
        if (
          typeof over.failRemovalResultRound === 'number' &&
          path.endsWith(
            `/updateEntityCacheAggregate/batchResults0.round${over.failRemovalResultRound}.json`,
          )
        ) {
          over.failRemovalResultRound = undefined;
          throw new Error('removal evidence unavailable');
        }
        if (
          failBatteryResult &&
          typeof value === 'object' &&
          value !== null &&
          value.kind === 'battery-result'
        ) {
          failBatteryResult = false;
          throw new Error('battery evidence unavailable');
        }
        if (
          failAppliedRound &&
          path.endsWith('/updateEntityCacheAggregate/batchResults0.round1.json')
        ) {
          failAppliedRound = false;
          throw new Error('applied publication unavailable');
        }
        if (
          failAppliedFinal &&
          path.endsWith('/updateEntityCacheAggregate/batchResults0.json')
        ) {
          failAppliedFinal = false;
          throw new Error('final publication unavailable');
        }
        return await actualStore.writeJson(path, value, maxBytes);
      },
    };
    await store.writeJson(
      `${job.jobId}/jobConfig.json`,
      {
        type,
        jobId: job.jobId,
        customerId: customer,
        batchSize: job.answer.batchSize,
        options: {},
        data: {},
      },
      1_000_000,
    );
    const reads = [];
    // Review round 3, R1b: one held page read keeps the owner inside its handler while a duplicate
    // call is submitted and loses its `busy` answer.
    let held = false;
    const holdRead = async () => {
      if (held || over.holdRead === undefined) return;
      held = true;
      over.holdRead.entered();
      await over.holdRead.gate;
    };
    const reader = {
      async devicePage() {
        reads.push('device');
        await holdRead();
        return {
          devices: over.devices ?? [
            {
              deviceId: 'present',
              serialNumber: 'SN-present',
              orgUnitPath: '/Schools/A',
              status: 'ACTIVE',
            },
          ],
          next: undefined,
        };
      },
      async batteryPage() {
        reads.push('battery');
        return { batteries: over.batteries ?? [], next: undefined };
      },
      async userPage() {
        reads.push('user');
        await holdRead();
        return {
          users: over.users ?? [
            {
              userId: 'present',
              primaryEmail: 'present@example.org',
              orgUnitPath: '/Students',
              suspended: false,
              archived: false,
              twoStepEnrolled: false,
            },
          ],
          next: undefined,
        };
      },
    };
    const cacheCalls = {
      setRecords: [],
      remove: [],
      increment: [],
      publish: [],
    };
    const cache = {
      async setRecords(value) {
        cacheCalls.setRecords.push(value);
      },
      async remove(value) {
        cacheCalls.remove.push(value);
      },
      async increment(value) {
        cacheCalls.increment.push(value);
      },
      async publish(channel, message) {
        cacheCalls.publish.push({ channel, message: JSON.parse(message) });
      },
    };
    let loseClaim = over.loseClaim === true;
    let loseNextClaim = false;
    let failRecordSync = over.failRecordSync === true;
    let failBatteryOnce = over.failBatteryOnce === true;
    const database = {
      async query(text, values) {
        if (
          failBatteryOnce &&
          (text.includes('cc.apply_full_sync_batteries') ||
            text.includes('cc.upsert_device_batteries'))
        ) {
          // The battery intent file already landed; the SQL write never dispatches.
          failBatteryOnce = false;
          throw new Error('battery write unavailable');
        }
        if (
          text.includes('cc.apply_full_sync_batteries') &&
          over.beforeBatteryApply !== undefined
        )
          await over.beforeBatteryApply();
        if (
          text.includes('cc.apply_full_sync_removals') &&
          over.beforeRemovalApply !== undefined
        )
          await over.beforeRemovalApply();
        const answer = await runtime.query(text, values);
        if (
          text.includes('cc.apply_full_sync_batteries') &&
          over.afterBatteryApply !== undefined
        )
          await over.afterBatteryApply();
        if (text.includes('cc.claim_job_execution_single')) {
          if (loseClaim) {
            // The SQL commits the claim, then its answer is lost on the way back.
            loseClaim = false;
            throw new Error('claim answer lost');
          }
          if (loseNextClaim) {
            // The SQL commits the `busy` answer, then that answer is lost on the way back.
            loseNextClaim = false;
            throw new Error('busy answer lost');
          }
        }
        if (failRecordSync && text.includes('cc.record_full_sync')) {
          // The removals and the battery writes already committed; this later SQL fails.
          failRecordSync = false;
          throw new Error('freshness write unavailable');
        }
        return answer;
      },
      async transaction(work) {
        await runtime.query('BEGIN');
        try {
          const value = await work(database);
          await runtime.query('COMMIT');
          return value;
        } catch (error) {
          await runtime.query('ROLLBACK');
          throw error;
        }
      },
    };
    const definitions = createSyncJobTypes({
      database,
      cipher: { open: () => ({ subject: 'admin@example.org' }) },
      reader,
      cache,
      backoff: () => 1,
      sleep: async () => undefined,
    });
    const frame = new JobStepFrame({
      database,
      store,
      types: new Map(definitions.map((entry) => [entry.type, entry])),
    });
    const identity = {
      customerId: customer,
      jobId: job.jobId,
      correlationId: randomUUID(),
    };
    const begun = await frame.run(
      {
        step: 'begin',
        ...identity,
        kestraExecutionId: `kestra-${randomUUID()}`,
      },
      new AbortController().signal,
    );
    const invoke = async (step, extra = {}) =>
      await frame.run(
        {
          step,
          ...identity,
          executionId: begun.executionId,
          ...(['split', 'finalize'].includes(step) ? {} : { attempt: 0 }),
          ...extra,
        },
        new AbortController().signal,
      );
    return {
      jobId: job.jobId,
      displayId: job.answer.displayId,
      executionId: begun.executionId,
      batchSize: job.answer.batchSize,
      store,
      invoke,
      reads,
      cacheCalls,
      loseNextClaim() {
        loseNextClaim = true;
      },
    };
  }

  /** One execution row of a job. The status and the failure drive the projection (ruling 8). */
  async function execution(
    jobId,
    { number = 1, status = 'running', failure = null } = {},
  ) {
    const executionId = randomUUID();
    await admin(
      `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,status,
         folder_path,started_at,finished_at,failure,failure_count,run_subject)
       VALUES($1,$2,$3,'start',$4,$5,$6,
         CASE WHEN $5 IN ('queued') THEN NULL ELSE clock_timestamp() END,
         CASE WHEN $5 IN ('completed','completed-with-errors','failed','needs-review','cancelled')
           THEN clock_timestamp() END,$7,
         CASE WHEN $5 IN ('completed-with-errors','failed','needs-review') THEN 1 ELSE 0 END,(SELECT requested_by FROM cc.jobs WHERE job_id=$2))`,
      [
        executionId,
        jobId,
        number,
        `kestra-${executionId}`,
        status,
        `${jobId}/${executionId}`,
        failure,
      ],
    );
    return executionId;
  }

  const owner = await principal('owner');
  await grant(owner, 'devices:read');
  await grant(owner, 'users:read');

  // The step list and the entry points of the generic flow in this card's shape (rulings 2 and 3).
  const STEPS = [
    'listFromApi',
    'updateEntityCache',
    'aggregateDataset',
    'updateEntityCacheAggregate',
  ];
  const begin = (jobId) =>
    call('SELECT cc.begin_job_execution($1,$2,$3,$4,$5) AS result', [
      customer,
      jobId,
      'start',
      randomUUID(),
      STEPS,
    ]);
  const claim = (executionId, step, attempt, token = randomUUID()) =>
    call('SELECT cc.claim_job_execution_single($1,$2,$3,$4,$5) AS result', [
      customer,
      executionId,
      step,
      attempt,
      token,
    ]);
  const release = (executionId, step, attempt, token = randomUUID()) =>
    call('SELECT cc.release_job_execution_single($1,$2,$3,$4,$5) AS result', [
      customer,
      executionId,
      step,
      attempt,
      token,
    ]);
  /** Whether the ID page of a listing start holds one cached ID of the fixture customer. */
  const holds = async (type, id, before) => {
    let after = null;
    for (;;) {
      const page = await call(
        'SELECT cc.page_cached_entity_ids($1,$2,$3,$4,$5) AS result',
        [customer, type, before, after, 1000],
      );
      if (page.includes(id)) return true;
      if (page.length < 1000) return false;
      after = page.at(-1);
    }
  };

  await check(
    'F1: the two kind rows carry their prefix, kind, entity type, and coverage action',
    async () => {
      const rows = await admin(
        `SELECT type,kind,entity_type,display_prefix,start_permissions,cancel_permission,coverage_action
           FROM cc.job_type_kinds WHERE type IN ('deviceFullSync','userFullSync') ORDER BY type`,
      );
      assert.deepEqual(rows, [
        {
          type: 'deviceFullSync',
          kind: 'inventory-refresh',
          entity_type: 'device',
          display_prefix: 'REF',
          start_permissions: ['devices:read'],
          cancel_permission: 'jobs:manage',
          coverage_action: 'devices:read',
        },
        {
          type: 'userFullSync',
          kind: 'inventory-refresh',
          entity_type: 'user',
          display_prefix: 'REF',
          start_permissions: ['users:read'],
          cancel_permission: 'jobs:manage',
          coverage_action: 'users:read',
        },
      ]);
    },
  );

  await check(
    'F2: a start writes a REF job with the all-devices scope and no target count',
    async () => {
      const deviceJob = await start(owner, 'deviceFullSync');
      assert.match(deviceJob.answer.displayId, /^REF-[0-9]+$/);
      const row = await adminRow(
        `SELECT type,kind,scope_kind,target_count,workflow,requested_by,config_path,
                target_org_unit_paths
           FROM cc.jobs WHERE job_id=$1`,
        [deviceJob.jobId],
      );
      assert.deepEqual(row, {
        type: 'deviceFullSync',
        kind: 'inventory-refresh',
        scope_kind: 'all-devices',
        target_count: null,
        workflow: 'job_execution',
        requested_by: owner,
        config_path: `${deviceJob.jobId}/jobConfig.json`,
        target_org_unit_paths: null,
      });
      const userJob = await start(owner, 'userFullSync');
      const userRow = await adminRow(
        `SELECT type,scope_kind,target_count,target_org_unit_paths
           FROM cc.jobs WHERE job_id=$1`,
        [userJob.jobId],
      );
      assert.deepEqual(userRow, {
        type: 'userFullSync',
        scope_kind: 'all-devices',
        target_count: null,
        target_org_unit_paths: null,
      });
    },
  );

  await check(
    'F1: a type outside the two full syncs raises job-type-unavailable',
    async () => {
      await rejectDetail(
        start(owner, 'orgUnitSync'),
        '22023',
        'job-type-unavailable',
      );
    },
  );

  await check(
    'F3: one full sync of a type at a time refuses the second start with its DETAIL',
    async () => {
      const first = await start(owner, 'deviceFullSync');
      await execution(first.jobId);
      const before = await admin(
        'SELECT count(*)::int AS n FROM cc.jobs WHERE customer_id=$1',
        [customer],
      );
      await rejectDetail(
        start(owner, 'deviceFullSync'),
        'P0001',
        'device-sync-running',
      );
      assert.equal(
        (
          await admin(
            'SELECT count(*)::int AS n FROM cc.jobs WHERE customer_id=$1',
            [customer],
          )
        )[0].n,
        before[0].n,
        'a refused start writes no job row',
      );
      // The other entity type keeps its own slot.
      const userJob = await start(owner, 'userFullSync');
      assert.match(userJob.answer.displayId, /^REF-[0-9]+$/);
    },
  );

  await check(
    'F4: a terminal execution lets the next start of the type through',
    async () => {
      const first = await start(owner, 'deviceFullSync');
      await execution(first.jobId, { status: 'completed' });
      const next = await start(owner, 'deviceFullSync');
      assert.match(next.answer.displayId, /^REF-[0-9]+$/);
    },
  );

  await check(
    'F5: a start refuses a person who lost the read grant while it waited',
    async () => {
      const waiter = await principal('waiter');
      await grant(waiter, 'devices:read');
      const refusedJob = randomUUID();
      const secondPid = (await second.query('SELECT pg_backend_pid() AS pid'))
        .rows[0].pid;
      await second.query('BEGIN');
      await second.query(
        'SELECT 1 FROM cc.google_connection WHERE singleton FOR UPDATE',
      );
      const pending = migrator.query(
        'SELECT cc.create_full_sync_job($1,$2,$3,$4,$5,$6,$7,$8) AS result',
        [
          waiter,
          1,
          customer,
          refusedJob,
          'deviceFullSync',
          'job_execution',
          randomUUID(),
          null,
        ],
      );
      // The assertion below is the one that reads this promise. A failed wait check must not leave
      // the refusal unhandled and end the process before `check` records the failure.
      pending.catch(() => undefined);
      // The call passes the principal lock and waits on the connection row.
      let waits = false;
      for (let attempt = 0; attempt < 100 && !waits; attempt += 1) {
        const row = (
          await second.query(
            `SELECT count(*)::int AS n FROM pg_stat_activity a
              WHERE a.datname=current_database() AND a.state='active'
                AND a.query LIKE '%cc.create_full_sync_job%'
                AND $1::int = ANY(pg_blocking_pids(a.pid))`,
            [secondPid],
          )
        ).rows[0];
        waits = row.n === 1;
        if (!waits) await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(waits, true, 'the start waits on the connection row');
      await second.query(
        'DELETE FROM cc.application_grants WHERE principal_id=$1 AND action=$2',
        [waiter, 'devices:read'],
      );
      await second.query('COMMIT');
      await rejectDetail(pending, '42501', 'domain-scope-required');
      assert.equal(
        (await admin('SELECT 1 FROM cc.jobs WHERE job_id=$1', [refusedJob]))
          .length,
        0,
        'the refused start writes no job row',
      );
      // The control keeps the grant: the same call creates the job.
      await grant(waiter, 'devices:read');
      const control = await start(waiter, 'deviceFullSync');
      assert.match(control.answer.displayId, /^REF-[0-9]+$/);
    },
  );

  await check(
    'F6: the cached ID page follows the listing start and the cursor',
    async () => {
      const tag = randomUUID().slice(0, 8);
      const ids = [`c1-${tag}`, `c2-${tag}`, `c3-${tag}`];
      for (const id of ids) await device(id);
      const stamp = (await adminRow('SELECT clock_timestamp()::text AS now'))
        .now;
      // One device observed after the listing start stays out of the page.
      await admin(
        `INSERT INTO cc.devices(customer_id,device_id,serial_number,org_unit_path,last_entity_sync)
         VALUES($1,$2,$3,'/Schools/A',clock_timestamp()+interval '1 hour')`,
        [customer, `c4-${tag}`, `SN-c4-${tag}`],
      );
      devices.push(`c4-${tag}`);
      const all = [];
      let after = null;
      for (;;) {
        const page = await call(
          'SELECT cc.page_cached_entity_ids($1,$2,$3,$4,$5) AS result',
          [customer, 'device', stamp, after, 1000],
        );
        all.push(...page);
        if (page.length < 1000) break;
        after = page.at(-1);
      }
      // The suite shares the fixture customer with the other lanes, so the order and the start
      // fence are checked on this check's own IDs.
      assert.equal(new Set(all).size, all.length);
      assert.deepEqual(
        all.filter((id) => ids.includes(id)),
        ids,
      );
      assert.equal(all.includes(`c4-${tag}`), false);
      // The cursor is exclusive: a page after the second ID of this check starts at the third.
      assert.deepEqual(
        (
          await call(
            'SELECT cc.page_cached_entity_ids($1,$2,$3,$4,$5) AS result',
            [customer, 'device', stamp, ids[1], 2],
          )
        ).filter((id) => ids.includes(id)),
        [ids[2]],
      );
      await rejectCode(
        call('SELECT cc.page_cached_entity_ids($1,$2,$3,$4,$5) AS result', [
          customer,
          'battery',
          stamp,
          null,
          2,
        ]),
        '22023',
      );
      await rejectCode(
        call('SELECT cc.page_cached_entity_ids($1,$2,$3,$4,$5) AS result', [
          customer,
          'device',
          stamp,
          null,
          0,
        ]),
        '22023',
      );
    },
  );

  await check(
    'F7: the finish writes the cache state row of its entity type',
    async () => {
      const job = await start(owner, 'deviceFullSync');
      const tag = randomUUID().slice(0, 8);
      await device(`f1-${tag}`);
      await device(`f2-${tag}`);
      const observedAt = (
        await adminRow('SELECT clock_timestamp()::text AS now')
      ).now;
      const answer = await call(
        'SELECT cc.record_full_sync($1,$2,$3,$4) AS result',
        [customer, job.jobId, observedAt, 'network-failure'],
      );
      assert.equal(answer.count >= 2, true);
      const state = await adminRow(
        `SELECT customer_id::text,generation,observed_at::text,device_count,telemetry_failure,
           telemetry_failure_requested_by
           FROM cc.device_sync_state WHERE customer_id=$1`,
        [customer],
      );
      assert.equal(state.customer_id, customer);
      assert.equal(state.device_count, answer.count);
      assert.equal(state.telemetry_failure, 'network-failure');
      assert.equal(state.telemetry_failure_requested_by, owner);
      // The user type writes its own state row and its own count.
      const userJob = await start(owner, 'userFullSync');
      const tag2 = randomUUID().slice(0, 8);
      await user(`u1-${tag2}`);
      await call('SELECT cc.record_full_sync($1,$2,$3,$4) AS result', [
        customer,
        userJob.jobId,
        observedAt,
        null,
      ]);
      const userState = await adminRow(
        'SELECT generation,user_count FROM cc.user_sync_state WHERE customer_id=$1',
        [customer],
      );
      assert.equal(userState.user_count >= 1, true);
      // A job that does not exist refuses the finish.
      await rejectCode(
        call('SELECT cc.record_full_sync($1,$2,$3,$4) AS result', [
          customer,
          randomUUID(),
          observedAt,
          null,
        ]),
        '22023',
      );
    },
  );

  await check(
    'F8: the projection follows the latest full sync execution',
    async () => {
      await admin('DELETE FROM cc.device_sync_state WHERE customer_id=$1', [
        customer,
      ]);
      assert.deepEqual(
        await admin(
          'SELECT customer_id,observed_at::text FROM cc.device_sync_state WHERE customer_id=$1',
          [customer],
        ),
        [],
        'the state row is gone',
      );
      const probe = await adminRow(
        `SELECT cc.device_sync_projection($1) AS projection,
           (SELECT count(*)::int FROM cc.device_sync_state WHERE customer_id=$1) AS states,
           (SELECT jsonb_agg(jsonb_build_object('status',e.status,'number',e.number))
              FROM cc.job_executions e JOIN cc.jobs j ON j.job_id=e.job_id
              WHERE j.customer_id=$1 AND j.type='deviceFullSync') AS executions`,
        [customer],
      );
      const never = probe.projection;
      assert.equal(never.status, 'never', JSON.stringify(probe));
      assert.equal(never.deviceCount, 0);
      assert.equal(never.observedAt, null);
      assert.equal(never.stale, false);
      const runningJob = await start(owner, 'deviceFullSync');
      await execution(runningJob.jobId, { status: 'running' });
      const running = await call(
        'SELECT cc.device_sync_projection($1) AS result',
        [customer],
      );
      assert.equal(running.status, 'running');
      assert.notEqual(running.startedAt, null);
      assert.equal(running.checkedAt, null);
      // The same job runs again: the first execution completes and the second fails with a code
      // outside the device failure set, so the answer is the released request-failed.
      await admin(
        `UPDATE cc.job_executions SET status='completed',finished_at=clock_timestamp(),
           failure=NULL WHERE job_id=$1`,
        [runningJob.jobId],
      );
      await execution(runningJob.jobId, {
        number: 2,
        status: 'failed',
        failure: 'storage-unavailable',
      });
      const observedAt = (
        await adminRow('SELECT clock_timestamp()::text AS now')
      ).now;
      await call('SELECT cc.record_full_sync($1,$2,$3,$4) AS result', [
        customer,
        runningJob.jobId,
        observedAt,
        null,
      ]);
      const failed = await call(
        'SELECT cc.device_sync_projection($1) AS result',
        [customer],
      );
      assert.equal(failed.status, 'failed');
      assert.equal(failed.failure, 'request-failed');
      assert.equal(failed.stale, true);
      assert.notEqual(failed.checkedAt, null);
      // A caller without job visibility sees no failure.
      const stranger = await principal('stranger');
      await grant(stranger, 'devices:read');
      const hidden = await call('SELECT cc.read_device_sync($1,$2) AS result', [
        stranger,
        1,
      ]);
      assert.equal(hidden.failure, null);
      const visible = await call(
        'SELECT cc.read_device_sync($1,$2) AS result',
        [owner, 1],
      );
      assert.equal(visible.failure, 'request-failed');
      // The user projection follows the user state row and its own job only.
      const userReady = await call(
        'SELECT cc.user_sync_projection($1) AS result',
        [customer],
      );
      assert.equal(userReady.status, 'ready');
      assert.equal(userReady.userCount >= 1, true);
      await admin('DELETE FROM cc.user_sync_state WHERE customer_id=$1', [
        customer,
      ]);
      const userNever = await call(
        'SELECT cc.user_sync_projection($1) AS result',
        [customer],
      );
      assert.equal(userNever.status, 'never');
      assert.equal(userNever.userCount, 0);
    },
  );

  await check(
    'F8b: a customer without a full sync job answers the device cache row',
    async () => {
      await clearJobs(
        admin,
        "customer_id=$1 AND type IN ('deviceFullSync','userFullSync')",
        [customer],
      );
      await admin('DELETE FROM cc.device_sync_state WHERE customer_id=$1', [
        customer,
      ]);
      await admin('DELETE FROM cc.user_sync_state WHERE customer_id=$1', [
        customer,
      ]);
      const connectionGeneration = (
        await adminRow(
          'SELECT generation FROM cc.google_connection WHERE customer_id=$1',
          [customer],
        )
      ).generation;
      try {
        assert.equal(
          (
            await adminRow(
              `SELECT count(*)::int AS n FROM cc.jobs WHERE customer_id=$1
                AND type IN ('deviceFullSync','userFullSync')`,
              [customer],
            )
          ).n,
          0,
          'the fixture customer has no full sync job',
        );
        const observedAt = (
          await adminRow('SELECT clock_timestamp()::text AS now')
        ).now;
        await admin(
          `INSERT INTO cc.device_sync_state(customer_id,generation,observed_at,device_count,
             telemetry_failure,telemetry_failure_requested_by)
           VALUES($1,1,$2::timestamptz,3,'quota',$3)`,
          [customer, observedAt, owner],
        );
        const recent = deviceSyncStateSchema.parse(
          await call('SELECT cc.device_sync_projection($1) AS result', [
            customer,
          ]),
        );
        assert.equal(recent.status, 'ready');
        assert.equal(recent.failure, null);
        assert.equal(recent.startedAt, null);
        assert.equal(recent.checkedAt, null);
        assert.equal(recent.stale, false);
        assert.equal(recent.generation, connectionGeneration);
        assert.equal(recent.deviceCount, 3);
        assert.equal(recent.telemetryFailure, 'quota');
        assert.notEqual(recent.observedAt, null);
        await admin(
          `UPDATE cc.device_sync_state SET observed_at=clock_timestamp()-interval '25 hours'
            WHERE customer_id=$1`,
          [customer],
        );
        const old = deviceSyncStateSchema.parse(
          await call('SELECT cc.device_sync_projection($1) AS result', [
            customer,
          ]),
        );
        assert.equal(old.status, 'ready');
        assert.equal(old.failure, null);
        assert.equal(old.startedAt, null);
        assert.equal(old.checkedAt, null);
        assert.equal(old.stale, true);
        assert.equal(old.deviceCount, 3);
      } finally {
        await admin('DELETE FROM cc.device_sync_state WHERE customer_id=$1', [
          customer,
        ]);
        await admin('DELETE FROM cc.user_sync_state WHERE customer_id=$1', [
          customer,
        ]);
      }
    },
  );

  await check(
    'F8c: a customer without a full sync job answers the user cache row',
    async () => {
      await clearJobs(
        admin,
        "customer_id=$1 AND type IN ('deviceFullSync','userFullSync')",
        [customer],
      );
      await admin('DELETE FROM cc.user_sync_state WHERE customer_id=$1', [
        customer,
      ]);
      await admin('DELETE FROM cc.device_sync_state WHERE customer_id=$1', [
        customer,
      ]);
      const connectionGeneration = (
        await adminRow(
          'SELECT generation FROM cc.google_connection WHERE customer_id=$1',
          [customer],
        )
      ).generation;
      try {
        assert.equal(
          (
            await adminRow(
              `SELECT count(*)::int AS n FROM cc.jobs WHERE customer_id=$1
                AND type IN ('deviceFullSync','userFullSync')`,
              [customer],
            )
          ).n,
          0,
          'the fixture customer has no full sync job',
        );
        const observedAt = (
          await adminRow('SELECT clock_timestamp()::text AS now')
        ).now;
        await admin(
          `INSERT INTO cc.user_sync_state(customer_id,generation,observed_at,user_count)
           VALUES($1,1,$2::timestamptz,2)`,
          [customer, observedAt],
        );
        const recent = userSyncStateSchema.parse(
          await call('SELECT cc.user_sync_projection($1) AS result', [
            customer,
          ]),
        );
        assert.equal(recent.status, 'ready');
        assert.equal(recent.failure, null);
        assert.equal(recent.startedAt, null);
        assert.equal(recent.checkedAt, null);
        assert.equal(recent.stale, false);
        assert.equal(recent.generation, connectionGeneration);
        assert.equal(recent.userCount, 2);
        assert.notEqual(recent.observedAt, null);
        await admin(
          `UPDATE cc.user_sync_state SET observed_at=clock_timestamp()-interval '25 hours'
            WHERE customer_id=$1`,
          [customer],
        );
        const old = userSyncStateSchema.parse(
          await call('SELECT cc.user_sync_projection($1) AS result', [
            customer,
          ]),
        );
        assert.equal(old.status, 'ready');
        assert.equal(old.failure, null);
        assert.equal(old.startedAt, null);
        assert.equal(old.checkedAt, null);
        assert.equal(old.stale, true);
        assert.equal(old.userCount, 2);
      } finally {
        await admin('DELETE FROM cc.device_sync_state WHERE customer_id=$1', [
          customer,
        ]);
        await admin('DELETE FROM cc.user_sync_state WHERE customer_id=$1', [
          customer,
        ]);
      }
    },
  );

  await check(
    'F9: the runtime role executes each function and PUBLIC executes none',
    async () => {
      // The runtime role calls the entry points of this card. The two visible reads are the
      // bodies of the granted read functions, so it holds no direct grant on either.
      const granted = [
        'cc.create_full_sync_job(uuid,integer,text,uuid,text,text,uuid,integer)',
        'cc.record_full_sync(text,uuid,timestamptz,text)',
        'cc.page_cached_entity_ids(text,text,timestamptz,text,integer)',
        'cc.device_sync_projection(text)',
        'cc.user_sync_projection(text)',
        'cc.begin_job_execution(text,uuid,text,text,text[])',
        'cc.claim_job_execution_single(text,uuid,text,integer,uuid)',
        'cc.release_job_execution_single(text,uuid,text,integer,uuid)',
        'cc.apply_full_sync_removals(text,uuid,text,integer,text,jsonb,timestamptz,integer)',
        'cc.apply_full_sync_batteries(text,uuid,text,integer,jsonb,jsonb)',
        'cc.read_device_batteries(text,jsonb)',
        'cc.read_job_execution_slices(text,uuid,text)',
      ];
      for (const signature of granted) {
        const row = await adminRow(
          `SELECT has_function_privilege('cc-app',$1,'EXECUTE') AS granted,
             has_function_privilege('public',$1,'EXECUTE') AS open`,
          [signature],
        );
        assert.equal(row.granted, true, signature);
        assert.equal(row.open, false, signature);
      }
      for (const signature of [
        'cc.visible_device_sync(uuid,integer,text)',
        'cc.visible_user_sync(uuid,integer,text)',
      ]) {
        const row = await adminRow(
          `SELECT has_function_privilege('cc-app',$1,'EXECUTE') AS granted,
             has_function_privilege('public',$1,'EXECUTE') AS open`,
          [signature],
        );
        assert.equal(row.granted, false, signature);
        assert.equal(row.open, false, signature);
      }
    },
  );

  await check(
    'F10: a repeated absence advances the device tombstone and a delayed presence cannot revive it',
    async () => {
      const tag = randomUUID().slice(0, 8);
      const stamp = (await adminRow('SELECT clock_timestamp()::text AS now'))
        .now;
      const id = `r3d-${tag}`;
      // A tombstone from an earlier listing, with its presence older than that tombstone.
      await admin(
        `INSERT INTO cc.devices(customer_id,device_id,serial_number,org_unit_path,last_entity_sync,removed_at)
         VALUES($1,$2,$3,'/Schools/A',clock_timestamp()-interval '3 hours',
           clock_timestamp()-interval '2 hours')`,
        [customer, id, `SN-${id}`],
      );
      devices.push(id);
      // The ID page of a new listing still holds the tombstone, so its absence repeats.
      assert.equal(await holds('device', id, stamp), true);
      const removed = await call(
        'SELECT cc.soft_delete_devices($1,$2,$3) AS result',
        [customer, JSON.stringify([id]), stamp],
      );
      assert.deepEqual(removed, [id]);
      const stored = await adminRow(
        'SELECT removed_at=$2::timestamptz AS moved FROM cc.devices WHERE customer_id=$1 AND device_id=$3',
        [customer, stamp, id],
      );
      assert.equal(stored.moved, true, 'the tombstone did not advance');
      // A presence observed between the two absences is older than the newer tombstone.
      await call('SELECT cc.upsert_devices($1,$2,$3) AS result', [
        customer,
        JSON.stringify([
          { deviceId: id, serialNumber: `SN-${id}`, orgUnitPath: '/Schools/A' },
        ]),
        new Date(Date.parse(stamp) - 30 * 60 * 1000).toISOString(),
      ]);
      const stillGone = await adminRow(
        'SELECT removed_at=$2::timestamptz AS gone FROM cc.devices WHERE customer_id=$1 AND device_id=$3',
        [customer, stamp, id],
      );
      assert.equal(stillGone.gone, true, 'a delayed presence revived the row');
      // The control: a presence observed after the newer absence revives the row.
      await call('SELECT cc.upsert_devices($1,$2,$3) AS result', [
        customer,
        JSON.stringify([
          { deviceId: id, serialNumber: `SN-${id}`, orgUnitPath: '/Schools/A' },
        ]),
        new Date(Date.parse(stamp) + 60 * 60 * 1000).toISOString(),
      ]);
      const revived = await adminRow(
        'SELECT removed_at IS NULL AS back FROM cc.devices WHERE customer_id=$1 AND device_id=$2',
        [customer, id],
      );
      assert.equal(
        revived.back,
        true,
        'a newer presence did not revive the row',
      );
    },
  );

  await check(
    'F11: a repeated absence advances the user tombstone and a delayed presence cannot revive it',
    async () => {
      const tag = randomUUID().slice(0, 8);
      const stamp = (await adminRow('SELECT clock_timestamp()::text AS now'))
        .now;
      const id = `r3u-${tag}`;
      await admin(
        `INSERT INTO cc.users(customer_id,user_id,primary_email,org_unit_path,suspended,archived,
           two_step_enrolled,last_entity_sync,removed_at)
         VALUES($1,$2,$3,'/Students',false,false,false,clock_timestamp()-interval '3 hours',
           clock_timestamp()-interval '2 hours')`,
        [customer, id, `${id}@example.org`],
      );
      users.push(id);
      // The ID page of a new listing still holds the tombstone, so its absence repeats.
      assert.equal(await holds('user', id, stamp), true);
      const removed = await call(
        'SELECT cc.soft_delete_users($1,$2,$3) AS result',
        [customer, JSON.stringify([id]), stamp],
      );
      assert.deepEqual(removed, [id]);
      const stored = await adminRow(
        'SELECT removed_at=$2::timestamptz AS moved FROM cc.users WHERE customer_id=$1 AND user_id=$3',
        [customer, stamp, id],
      );
      assert.equal(stored.moved, true, 'the tombstone did not advance');
      await call('SELECT cc.upsert_users($1,$2,$3) AS result', [
        customer,
        JSON.stringify([
          {
            userId: id,
            primaryEmail: `${id}@example.org`,
            orgUnitPath: '/Students',
            suspended: false,
            archived: false,
            twoStepEnrolled: false,
          },
        ]),
        new Date(Date.parse(stamp) - 30 * 60 * 1000).toISOString(),
      ]);
      const stillGone = await adminRow(
        'SELECT removed_at=$2::timestamptz AS gone FROM cc.users WHERE customer_id=$1 AND user_id=$3',
        [customer, stamp, id],
      );
      assert.equal(stillGone.gone, true, 'a delayed presence revived the row');
      await call('SELECT cc.upsert_users($1,$2,$3) AS result', [
        customer,
        JSON.stringify([
          {
            userId: id,
            primaryEmail: `${id}@example.org`,
            orgUnitPath: '/Students',
            suspended: false,
            archived: false,
            twoStepEnrolled: false,
          },
        ]),
        new Date(Date.parse(stamp) + 60 * 60 * 1000).toISOString(),
      ]);
      const revived = await adminRow(
        'SELECT removed_at IS NULL AS back FROM cc.users WHERE customer_id=$1 AND user_id=$2',
        [customer, id],
      );
      assert.equal(
        revived.back,
        true,
        'a newer presence did not revive the row',
      );
    },
  );

  await check(
    'F12: a replaced full sync job never begins while an aged job alone still begins',
    async () => {
      const alone = await start(owner, 'deviceFullSync');
      await admin(
        `UPDATE cc.jobs SET created_at=clock_timestamp()-interval '3 minutes' WHERE job_id=$1`,
        [alone.jobId],
      );
      // The age alone does not refuse the begin: only a newer job of the type does.
      const begun = await begin(alone.jobId);
      assert.equal(typeof begun.executionId, 'string');
      await clean();
      const first = await start(owner, 'deviceFullSync');
      await admin(
        `UPDATE cc.jobs SET created_at=clock_timestamp()-interval '3 minutes' WHERE job_id=$1`,
        [first.jobId],
      );
      const second = await start(owner, 'deviceFullSync');
      await begin(second.jobId);
      await rejectDetail(begin(first.jobId), '22023', 'job-superseded');
      // The user type shares the rule.
      const userFirst = await start(owner, 'userFullSync');
      await admin(
        `UPDATE cc.jobs SET created_at=clock_timestamp()-interval '3 minutes' WHERE job_id=$1`,
        [userFirst.jobId],
      );
      const userSecond = await start(owner, 'userFullSync');
      await begin(userSecond.jobId);
      await rejectDetail(begin(userFirst.jobId), '22023', 'job-superseded');
    },
  );

  await check(
    'F13: a fresh full sync answers running and an aged one without an execution answers failed',
    async () => {
      const deviceJob = await start(owner, 'deviceFullSync');
      const young = await call(
        'SELECT cc.device_sync_projection($1) AS result',
        [customer],
      );
      assert.equal(young.status, 'running');
      assert.equal(young.failure, null);
      await admin(
        `UPDATE cc.jobs SET created_at=clock_timestamp()-interval '3 minutes' WHERE job_id=$1`,
        [deviceJob.jobId],
      );
      const aged = await call(
        'SELECT cc.device_sync_projection($1) AS result',
        [customer],
      );
      assert.equal(aged.status, 'failed');
      assert.equal(aged.failure, 'request-failed');
      const userJob = await start(owner, 'userFullSync');
      const userYoung = await call(
        'SELECT cc.user_sync_projection($1) AS result',
        [customer],
      );
      assert.equal(userYoung.status, 'running');
      assert.equal(userYoung.failure, null);
      await admin(
        `UPDATE cc.jobs SET created_at=clock_timestamp()-interval '3 minutes' WHERE job_id=$1`,
        [userJob.jobId],
      );
      const userAged = await call(
        'SELECT cc.user_sync_projection($1) AS result',
        [customer],
      );
      assert.equal(userAged.status, 'failed');
      assert.equal(userAged.failure, 'request-failed');
    },
  );

  await check(
    'F14: the single-step claim fences one live owner and recovers a released attempt',
    async () => {
      const job = await start(owner, 'deviceFullSync');
      const { executionId } = await begin(job.jobId);
      const ownerToken = randomUUID();
      assert.equal(
        (await claim(executionId, 'listFromApi', 0, ownerToken)).outcome,
        'started',
      );
      assert.equal(
        (await claim(executionId, 'listFromApi', 0)).outcome,
        'busy',
      );
      assert.equal(
        (await claim(executionId, 'listFromApi', 1)).outcome,
        'busy',
      );
      // Review round 3, R1b: a duplicate names another token, so its release frees nothing.
      const duplicateToken = randomUUID();
      assert.equal(
        (await release(executionId, 'listFromApi', 0, duplicateToken)).outcome,
        'stale',
      );
      assert.equal(
        (await claim(executionId, 'listFromApi', 0)).outcome,
        'busy',
      );
      // A batched step names the split counts first, and the single-step claim then refuses it.
      await call('SELECT cc.start_job_execution_step($1,$2,$3,$4) AS result', [
        customer,
        executionId,
        'updateEntityCache',
        [1],
      ]);
      await rejectCode(claim(executionId, 'updateEntityCache', 0), '22023');
      // The owner's own token gives the step back.
      assert.equal(
        (await release(executionId, 'listFromApi', 0, ownerToken)).outcome,
        'released',
      );
      assert.equal(
        (await release(executionId, 'listFromApi', 0, ownerToken)).outcome,
        'stale',
      );
      // The pinned runtime can deliver the next retry of the same task as attempt 1. A released
      // step takes that higher attempt, and a lower attempt stays out.
      const retryToken = randomUUID();
      assert.equal(
        (await claim(executionId, 'listFromApi', 1, retryToken)).outcome,
        'recovered',
      );
      assert.equal(
        (await claim(executionId, 'listFromApi', 0)).outcome,
        'busy',
      );
      assert.equal(
        (await release(executionId, 'listFromApi', 1, retryToken)).outcome,
        'released',
      );
      assert.equal(
        (await claim(executionId, 'listFromApi', 1)).outcome,
        'recovered',
      );
      assert.equal(
        (await claim(executionId, 'listFromApi', 1)).outcome,
        'busy',
      );
      await call('SELECT cc.finish_job_execution_step($1,$2,$3,$4) AS result', [
        customer,
        executionId,
        'listFromApi',
        'succeeded',
      ]);
      assert.equal(
        (await claim(executionId, 'listFromApi', 0)).outcome,
        'done',
      );
      await admin(
        `UPDATE cc.job_executions SET status='failed',finished_at=clock_timestamp()
           WHERE execution_id=$1`,
        [executionId],
      );
      assert.equal(
        (await claim(executionId, 'aggregateDataset', 0)).outcome,
        'ended',
      );
      assert.equal(
        (await release(executionId, 'aggregateDataset', 0)).outcome,
        'ended',
      );
    },
  );

  // Review round 2, R1a. The claim commits and its answer is lost. The frame gives the uncertain
  // claim back with the fault, so the retry takes the step instead of answering busy forever.
  await check(
    'R1a: a committed claim whose answer is lost recovers on the retry',
    async () => {
      for (const type of ['deviceFullSync', 'userFullSync']) {
        const run = await frameRun(type, { loseClaim: true });
        await assert.rejects(
          run.invoke('listFromApi'),
          (error) => error.statusCode === 503,
        );
        assert.deepEqual(await run.invoke('listFromApi', { attempt: 1 }), {
          outcome: 'succeeded',
        });
        assert.notDeepEqual(run.reads, [], 'the retry read no page');
        await clean();
      }
    },
  );

  // Review round 3, R1b. A duplicate of a live attempt loses its `busy` answer. The release names
  // the duplicate's token, so it frees no live owner: the stored step still answers busy and only
  // one handler runs.
  await check(
    'R1b: a duplicate that loses a busy answer keeps the live owner',
    async () => {
      for (const type of ['deviceFullSync', 'userFullSync']) {
        let enteredRead;
        let openGate;
        const entered = new Promise((resolve) => (enteredRead = resolve));
        const gate = new Promise((resolve) => (openGate = resolve));
        const run = await frameRun(type, {
          holdRead: { entered: () => enteredRead(), gate },
        });
        const owner = run.invoke('listFromApi');
        await entered;
        assert.equal(run.reads.length, 1, 'the owner did not read its page');
        // The duplicate claim answers busy, then that answer is lost on the way back.
        run.loseNextClaim();
        await assert.rejects(
          run.invoke('listFromApi'),
          (error) => error.statusCode === 503,
        );
        // The duplicate's release matches no claim, so the live owner keeps the step.
        assert.deepEqual(await run.invoke('listFromApi'), { outcome: 'busy' });
        assert.equal(run.reads.length, 1, 'a duplicate entered the handler');
        openGate();
        assert.deepEqual(await owner, { outcome: 'succeeded' });
        assert.equal(
          run.reads.length,
          type === 'deviceFullSync' ? 2 : 1,
          'the owner did not finish its listing',
        );
        await clean();
      }
    },
  );

  // Review round 2, R2. The cancel route writes the execution row. The listing must read that row,
  // not the retired job header, before each Google page.
  await check(
    'R2: a cancel of the execution stops the listing of both full types',
    async () => {
      for (const type of ['deviceFullSync', 'userFullSync']) {
        const run = await frameRun(type);
        await call(
          'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
          [owner, 1, customer, run.displayId, randomUUID()],
        );
        assert.deepEqual(await run.invoke('listFromApi'), {
          outcome: 'cancelled',
        });
        assert.deepEqual(run.reads, [], 'a cancelled listing read a page');
        await clean();
      }
    },
  );

  // Review round 2, R2. The aggregate reads the same execution cancellation and stops every
  // unapplied write: no removal, no freshness row, no Redis work.
  await check(
    'R2: a cancelled aggregate applies no removal and publishes no freshness',
    async () => {
      for (const [type, entity] of [
        ['deviceFullSync', 'device'],
        ['userFullSync', 'user'],
      ]) {
        const tag = randomUUID().slice(0, 8);
        const gone = `gone-${tag}`;
        if (entity === 'device') await device(gone);
        else await user(gone);
        await admin(
          `DELETE FROM cc.${entity}_sync_state WHERE customer_id=$1`,
          [customer],
        );
        const run = await frameRun(type);
        await run.invoke('listFromApi');
        const split = await run.invoke('split');
        await call(
          'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
          [owner, 1, customer, run.displayId, randomUUID()],
        );
        for (const batch of split.batches)
          await run.invoke('updateEntityCache', { batch });
        await run.invoke('aggregateDataset');
        assert.deepEqual(await run.invoke('updateEntityCacheAggregate'), {
          outcome: 'cancelled',
        });
        const stored = await adminRow(
          `SELECT removed_at IS NULL AS present FROM cc.${entity === 'device' ? 'devices' : 'users'}
            WHERE ${entity === 'device' ? 'device_id' : 'user_id'}=$1`,
          [gone],
        );
        assert.equal(
          stored.present,
          true,
          'the cancelled aggregate removed the absent entity',
        );
        const state = await adminRow(
          `SELECT count(*)::int AS n FROM cc.${entity}_sync_state
            WHERE customer_id=$1 AND observed_at IS NOT NULL`,
          [customer],
        );
        assert.equal(state.n, 0, 'the cancelled aggregate published freshness');
        assert.deepEqual(run.cacheCalls.increment, []);
        const finalized = await run.invoke('finalize');
        assert.equal(finalized.status, 'cancelled');
        await clean();
      }
    },
  );

  // Review round 2, R11 and review round 3, R11. The applied step commits its removal and battery
  // writes before the final file. A failed applied file, a failed final file, and a failed later
  // SQL write must each keep those confirmed outcomes for the retry and for the errors branch.
  const r11Faults = [
    ['applied file', { failAppliedFinal: true }],
    ['applied and final files', { failAppliedAndFinal: true }],
    ['freshness write', { failRecordSync: true }],
  ];
  for (const [fault, faultOptions] of r11Faults) {
    for (const recovery of ['retry', 'errors']) {
      await check(
        `R11: ${recovery} keeps committed applied outcomes after a failed ${fault}`,
        async () => {
          for (const [type, entity] of [
            ['deviceFullSync', 'device'],
            ['userFullSync', 'user'],
          ]) {
            const tag = randomUUID().slice(0, 8);
            const gone = `gone-${tag}`;
            const present = `present-${tag}`;
            if (entity === 'device') {
              await device(gone);
              await device(present);
            } else {
              await user(gone);
              await user(present);
            }
            let batteries = [];
            if (entity === 'device') {
              const at = (
                await adminRow('SELECT clock_timestamp()::text AS at')
              ).at;
              await call('SELECT cc.upsert_device_batteries($1,$2) AS result', [
                customer,
                JSON.stringify([
                  {
                    deviceId: present,
                    battery: {
                      status: 'reported',
                      health: 'normal',
                      capacityPercent: 80,
                      reportedAt: at,
                    },
                    reports: [],
                  },
                ]),
              ]);
              batteries = [
                {
                  deviceId: present,
                  battery: {
                    status: 'reported',
                    health: 'normal',
                    capacityPercent: 40,
                    reportedAt: at,
                  },
                  reports: [],
                },
              ];
            }
            const run = await frameRun(type, {
              devices:
                entity === 'device'
                  ? [
                      {
                        deviceId: present,
                        serialNumber: `SN-${present}`,
                        orgUnitPath: '/Schools/A',
                        status: 'ACTIVE',
                      },
                    ]
                  : [],
              users:
                entity === 'user'
                  ? [
                      {
                        userId: present,
                        primaryEmail: `${present}@example.org`,
                        orgUnitPath: '/Students',
                        suspended: false,
                        archived: false,
                        twoStepEnrolled: false,
                      },
                    ]
                  : [],
              batteries,
              ...faultOptions,
            });
            await run.invoke('listFromApi');
            for (const batch of (await run.invoke('split')).batches)
              await run.invoke('updateEntityCache', { batch });
            await run.invoke('aggregateDataset');
            await assert.rejects(
              run.invoke('updateEntityCacheAggregate'),
              (error) => error.statusCode === 503,
            );
            const removed = await adminRow(
              `SELECT removed_at IS NOT NULL AS gone FROM cc.${entity === 'device' ? 'devices' : 'users'}
                WHERE ${entity === 'device' ? 'device_id' : 'user_id'}=$1`,
              [gone],
            );
            assert.equal(
              removed.gone,
              true,
              'the aggregate applied no removal',
            );
            if (entity === 'device') {
              const capacity = await adminRow(
                'SELECT battery_capacity_percent AS n FROM cc.devices WHERE device_id=$1',
                [present],
              );
              assert.equal(
                capacity.n,
                40,
                'the aggregate applied no battery change',
              );
            }
            // A fault at the final file still leaves the applied-round file. A fault before the frame's
            // publication leaves neither, and the per-slice evidence carries the confirmed removal.
            const appliedRoundWritten = fault === 'applied file';
            assert.equal(
              await run.store.exists(
                batchResultsRoundPath(
                  run.jobId,
                  run.executionId,
                  'updateEntityCacheAggregate',
                  0,
                  1,
                ),
              ),
              appliedRoundWritten,
              'the applied-round file does not match the fault point',
            );
            if (recovery === 'retry')
              assert.deepEqual(
                await run.invoke('updateEntityCacheAggregate', { attempt: 1 }),
                { outcome: 'succeeded' },
              );
            const finalized = await run.invoke(
              'finalize',
              recovery === 'errors' ? { failed: true } : {},
            );
            assert.equal(
              finalized.status,
              recovery === 'errors' ? 'failed' : 'completed',
            );
            const results = await run.store.readJson(
              resultsPath(run.jobId, run.executionId),
              1_000_000,
            );
            assert.deepEqual(
              results.success.find((entry) => entry[gone] !== undefined),
              { [gone]: { removed: true } },
              'the committed removal is not a final result',
            );
            if (entity === 'device') {
              const device = results.success.find(
                (entry) => entry[present] !== undefined,
              );
              assert.equal(
                device[present].battery.capacityPercent,
                40,
                'the committed battery change is not a final result',
              );
            }
            // The confirmed removal stayed durable in the per-slice evidence of the failed attempt.
            assert.equal(
              await run.store.exists(
                batchResultsRoundPath(
                  run.jobId,
                  run.executionId,
                  'updateEntityCacheAggregate',
                  0,
                  3,
                ),
              ),
              true,
              'the failed attempt kept no per-slice removal evidence',
            );
            await clean();
          }
        },
      );
    }
  }

  // Review round 4, R11. A later presence restores an entity that this execution already removed.
  // The ledger row commits with the delete, so both recovery paths keep the removal, while the
  // database keeps the newer presence. The same fixtures without the later presence stay green.
  for (const [type, entity] of [
    ['deviceFullSync', 'device'],
    ['userFullSync', 'user'],
  ]) {
    for (const recovery of ['retry', 'errors']) {
      await check(
        `R11: ${recovery} keeps a committed ${entity} removal that a later presence revived`,
        async () => {
          const tag = randomUUID().slice(0, 8);
          const gone = `gone-${tag}`;
          if (entity === 'device') await device(gone);
          else await user(gone);
          const over = {};
          const run = await frameRun(type, over);
          await run.invoke('listFromApi');
          for (const batch of (await run.invoke('split')).batches)
            await run.invoke('updateEntityCache', { batch });
          await run.invoke('aggregateDataset');
          const plan = await run.store.readJson(
            batchResultsPath(run.jobId, run.executionId, 'aggregateDataset', 0),
            1_000_000,
          );
          const planned = plan.success.findIndex(
            (entry) => entry[gone] !== undefined,
          );
          assert.notEqual(
            planned,
            -1,
            'the aggregate planned no removal for the entity',
          );
          // Fail the result file of the slice that holds the entity, after its SQL committed.
          over.failRemovalResultRound =
            3 + Math.floor(planned / run.batchSize) * 2;
          await assert.rejects(
            run.invoke('updateEntityCacheAggregate'),
            (error) => error.statusCode === 503,
          );
          const removed = await adminRow(
            `SELECT removed_at IS NOT NULL AS gone FROM cc.${entity === 'device' ? 'devices' : 'users'}
              WHERE ${entity === 'device' ? 'device_id' : 'user_id'}=$1`,
            [gone],
          );
          assert.equal(removed.gone, true, 'the aggregate applied no removal');
          // A later presence writes the entity again through the real restricted-role upsert.
          const at = (await adminRow('SELECT clock_timestamp()::text AS at'))
            .at;
          if (entity === 'device')
            await call('SELECT cc.upsert_devices($1,$2,$3,$4) AS result', [
              customer,
              JSON.stringify([
                {
                  deviceId: gone,
                  serialNumber: `SN-${gone}`,
                  orgUnitPath: '/Schools/A',
                  status: 'ACTIVE',
                },
              ]),
              at,
              'list',
            ]);
          else
            await call('SELECT cc.upsert_users($1,$2,$3) AS result', [
              customer,
              JSON.stringify([
                {
                  userId: gone,
                  primaryEmail: `${gone}@example.org`,
                  orgUnitPath: '/Students',
                  suspended: false,
                  archived: false,
                  twoStepEnrolled: false,
                },
              ]),
              at,
            ]);
          const present = await adminRow(
            `SELECT removed_at IS NULL AS present FROM cc.${entity === 'device' ? 'devices' : 'users'}
              WHERE ${entity === 'device' ? 'device_id' : 'user_id'}=$1`,
            [gone],
          );
          assert.equal(
            present.present,
            true,
            'the later presence did not restore the entity',
          );
          if (recovery === 'retry')
            assert.deepEqual(
              await run.invoke('updateEntityCacheAggregate', { attempt: 1 }),
              { outcome: 'succeeded' },
            );
          const finalized = await run.invoke(
            'finalize',
            recovery === 'errors' ? { failed: true } : {},
          );
          assert.equal(
            finalized.status,
            recovery === 'errors' ? 'failed' : 'completed',
          );
          // The recovery keeps the newer presence: it repeats no delete.
          const kept = await adminRow(
            `SELECT removed_at IS NULL AS present FROM cc.${entity === 'device' ? 'devices' : 'users'}
              WHERE ${entity === 'device' ? 'device_id' : 'user_id'}=$1`,
            [gone],
          );
          assert.equal(
            kept.present,
            true,
            'the recovery rewrote the newer presence',
          );
          const results = await run.store.readJson(
            resultsPath(run.jobId, run.executionId),
            1_000_000,
          );
          assert.deepEqual(
            results.success.find((entry) => entry[gone] !== undefined),
            { [gone]: { removed: true } },
            'the committed removal is not a final result',
          );
          await clean();
        },
      );
    }
  }

  // Review round 4, R11. Another observation replaces the stored battery capacity before the
  // recovery. Both recovery paths report the capacity that this execution committed.
  for (const recovery of ['retry', 'errors']) {
    await check(
      `R11: ${recovery} keeps a committed battery change that a later observation replaced`,
      async () => {
        const tag = randomUUID().slice(0, 8);
        const present = `present-${tag}`;
        await device(present);
        const at = (await adminRow('SELECT clock_timestamp()::text AS at')).at;
        await call('SELECT cc.upsert_device_batteries($1,$2) AS result', [
          customer,
          JSON.stringify([
            {
              deviceId: present,
              battery: {
                status: 'reported',
                health: 'normal',
                capacityPercent: 80,
                reportedAt: at,
              },
              reports: [],
            },
          ]),
        ]);
        const run = await frameRun('deviceFullSync', {
          failRecordSync: true,
          devices: [
            {
              deviceId: present,
              serialNumber: `SN-${present}`,
              orgUnitPath: '/Schools/A',
              status: 'ACTIVE',
            },
          ],
          batteries: [
            {
              deviceId: present,
              battery: {
                status: 'reported',
                health: 'normal',
                capacityPercent: 40,
                reportedAt: at,
              },
              reports: [],
            },
          ],
        });
        await run.invoke('listFromApi');
        for (const batch of (await run.invoke('split')).batches)
          await run.invoke('updateEntityCache', { batch });
        await run.invoke('aggregateDataset');
        await assert.rejects(
          run.invoke('updateEntityCacheAggregate'),
          (error) => error.statusCode === 503,
        );
        const applied = await adminRow(
          'SELECT battery_capacity_percent AS n FROM cc.devices WHERE device_id=$1',
          [present],
        );
        assert.equal(applied.n, 40, 'the aggregate applied no battery change');
        // Another observation writes a newer capacity before the recovery.
        const later = (await adminRow('SELECT clock_timestamp()::text AS at'))
          .at;
        await call('SELECT cc.upsert_device_batteries($1,$2) AS result', [
          customer,
          JSON.stringify([
            {
              deviceId: present,
              battery: {
                status: 'reported',
                health: 'normal',
                capacityPercent: 20,
                reportedAt: later,
              },
              reports: [],
            },
          ]),
        ]);
        if (recovery === 'retry')
          assert.deepEqual(
            await run.invoke('updateEntityCacheAggregate', { attempt: 1 }),
            { outcome: 'succeeded' },
          );
        // The recovery keeps the newer observation: it repeats no battery write.
        const kept = await adminRow(
          'SELECT battery_capacity_percent AS n FROM cc.devices WHERE device_id=$1',
          [present],
        );
        assert.equal(kept.n, 20, 'the recovery rewrote the newer observation');
        const finalized = await run.invoke(
          'finalize',
          recovery === 'errors' ? { failed: true } : {},
        );
        assert.equal(
          finalized.status,
          recovery === 'errors' ? 'failed' : 'completed',
        );
        const results = await run.store.readJson(
          resultsPath(run.jobId, run.executionId),
          1_000_000,
        );
        const entry = results.success.find(
          (item) => item[present] !== undefined,
        );
        assert.equal(
          entry[present].battery.capacityPercent,
          40,
          'the committed battery change is not a final result',
        );
        await clean();
      },
    );
  }

  // Review round 4, R11. The battery SQL never runs, so the intent is no applied write. A later
  // observation must not become this job's battery result.
  await check(
    'R11: an unexecuted battery intent claims no later observation',
    async () => {
      const tag = randomUUID().slice(0, 8);
      const present = `present-${tag}`;
      await device(present);
      const at = (await adminRow('SELECT clock_timestamp()::text AS at')).at;
      await call('SELECT cc.upsert_device_batteries($1,$2) AS result', [
        customer,
        JSON.stringify([
          {
            deviceId: present,
            battery: {
              status: 'reported',
              health: 'normal',
              capacityPercent: 80,
              reportedAt: at,
            },
            reports: [],
          },
        ]),
      ]);
      const run = await frameRun('deviceFullSync', {
        failBatteryOnce: true,
        devices: [
          {
            deviceId: present,
            serialNumber: `SN-${present}`,
            orgUnitPath: '/Schools/A',
            status: 'ACTIVE',
          },
        ],
        batteries: [
          {
            deviceId: present,
            battery: {
              status: 'reported',
              health: 'normal',
              capacityPercent: 40,
              reportedAt: at,
            },
            reports: [],
          },
        ],
      });
      await run.invoke('listFromApi');
      for (const batch of (await run.invoke('split')).batches)
        await run.invoke('updateEntityCache', { batch });
      await run.invoke('aggregateDataset');
      await assert.rejects(
        run.invoke('updateEntityCacheAggregate'),
        (error) => error.statusCode === 503,
      );
      const stored = await adminRow(
        'SELECT battery_capacity_percent AS n FROM cc.devices WHERE device_id=$1',
        [present],
      );
      assert.equal(stored.n, 80, 'the refused battery SQL still wrote');
      // Another observation writes a newer capacity before the errors branch.
      const later = (await adminRow('SELECT clock_timestamp()::text AS at')).at;
      await call('SELECT cc.upsert_device_batteries($1,$2) AS result', [
        customer,
        JSON.stringify([
          {
            deviceId: present,
            battery: {
              status: 'reported',
              health: 'normal',
              capacityPercent: 20,
              reportedAt: later,
            },
            reports: [],
          },
        ]),
      ]);
      const finalized = await run.invoke('finalize', { failed: true });
      assert.equal(finalized.status, 'failed');
      const results = await run.store.readJson(
        resultsPath(run.jobId, run.executionId),
        1_000_000,
      );
      const entry = results.success.find((item) => item[present] !== undefined);
      assert.equal(
        entry?.[present]?.battery,
        undefined,
        'the unexecuted intent claimed a battery result',
      );
      const after = await adminRow(
        'SELECT battery_capacity_percent AS n FROM cc.devices WHERE device_id=$1',
        [present],
      );
      assert.equal(after.n, 20, 'the recovery rewrote the later observation');
      await clean();
    },
  );
  // Review round 5, R11. The battery result is the changed fields of this execution's write
  // boundary. An observation after the commit never enters the result, and an observation before
  // the commit is re-read before the write. The submitted checks drive the production frame and
  // the real SQL functions; the reviewer's probes add the remaining interleavings.
  const batteryOf = (id, capacity, at) => ({
    deviceId: id,
    battery: {
      status: 'reported',
      health: 'normal',
      capacityPercent: capacity,
      reportedAt: at,
    },
    reports: [],
  });
  const seedBattery = async (id, capacity, at) =>
    await call('SELECT cc.upsert_device_batteries($1,$2) AS result', [
      customer,
      JSON.stringify([batteryOf(id, capacity, at)]),
    ]);
  const driveAggregate = async (run) => {
    await run.invoke('listFromApi');
    for (const batch of (await run.invoke('split')).batches)
      await run.invoke('updateEntityCache', { batch });
    await run.invoke('aggregateDataset');
  };
  const resultBattery = async (run, id) => {
    const results = await run.store.readJson(
      resultsPath(run.jobId, run.executionId),
      1_000_000,
    );
    return results.success.find((entry) => entry[id] !== undefined)?.[id]
      ?.battery;
  };
  const storedCapacity = async (id) =>
    (
      await adminRow(
        'SELECT battery_capacity_percent AS n FROM cc.devices WHERE device_id=$1',
        [id],
      )
    ).n;

  await check(
    'R11: a later battery observation stays out of the ordinary result',
    async () => {
      const tag = randomUUID().slice(0, 8);
      const present = `present-${tag}`;
      await admin('DELETE FROM cc.devices');
      await device(present);
      const at = (await adminRow('SELECT clock_timestamp()::text AS at')).at;
      await seedBattery(present, 80, at);
      let wrote = false;
      const run = await frameRun('deviceFullSync', {
        devices: [
          {
            deviceId: present,
            serialNumber: `SN-${present}`,
            orgUnitPath: '/Schools/A',
            status: 'ACTIVE',
          },
        ],
        batteries: [batteryOf(present, 40, at)],
        async afterBatteryApply() {
          if (wrote) return;
          wrote = true;
          const later = (await adminRow('SELECT clock_timestamp()::text AS at'))
            .at;
          await second.query(
            'SELECT cc.upsert_device_batteries($1,$2) AS result',
            [customer, JSON.stringify([batteryOf(present, 20, later)])],
          );
        },
      });
      await driveAggregate(run);
      const applied = await run.invoke('updateEntityCacheAggregate');
      assert.equal(applied.outcome, 'succeeded');
      await run.invoke('finalize');
      const battery = await resultBattery(run, present);
      assert.equal(
        battery.capacityPercent,
        40,
        'the ordinary result claimed another observation',
      );
      assert.equal(
        await storedCapacity(present),
        20,
        'the full sync rewrote the later observation',
      );
      await clean();
    },
  );

  // Review round 5, R11: the same later observation with a lost result file. The recovery composes
  // the delta from the boundary before-record and the intent, so it keeps this execution's 40.
  for (const recovery of ['retry', 'errors']) {
    await check(
      `R11: ${recovery} keeps the boundary delta after a later observation and a lost result file`,
      async () => {
        const tag = randomUUID().slice(0, 8);
        const present = `present-${tag}`;
        await admin('DELETE FROM cc.devices');
        await device(present);
        const at = (await adminRow('SELECT clock_timestamp()::text AS at')).at;
        await seedBattery(present, 80, at);
        let wrote = false;
        const run = await frameRun('deviceFullSync', {
          failBatteryResult: true,
          devices: [
            {
              deviceId: present,
              serialNumber: `SN-${present}`,
              orgUnitPath: '/Schools/A',
              status: 'ACTIVE',
            },
          ],
          batteries: [batteryOf(present, 40, at)],
          async afterBatteryApply() {
            if (wrote) return;
            wrote = true;
            const later = (
              await adminRow('SELECT clock_timestamp()::text AS at')
            ).at;
            await second.query(
              'SELECT cc.upsert_device_batteries($1,$2) AS result',
              [customer, JSON.stringify([batteryOf(present, 20, later)])],
            );
          },
        });
        await driveAggregate(run);
        await assert.rejects(
          run.invoke('updateEntityCacheAggregate'),
          (error) => error.statusCode === 503,
        );
        assert.equal(await storedCapacity(present), 20);
        if (recovery === 'retry')
          assert.deepEqual(
            await run.invoke('updateEntityCacheAggregate', { attempt: 1 }),
            { outcome: 'succeeded' },
          );
        const finalized = await run.invoke(
          'finalize',
          recovery === 'errors' ? { failed: true } : {},
        );
        assert.equal(
          finalized.status,
          recovery === 'errors' ? 'failed' : 'completed',
        );
        const battery = await resultBattery(run, present);
        assert.equal(
          battery?.capacityPercent,
          40,
          'the recovery claimed another observation',
        );
        assert.equal(
          await storedCapacity(present),
          20,
          'the recovery rewrote the later observation',
        );
        await clean();
      },
    );
  }

  await check(
    'R11: a record that moves before the battery write is read at the boundary',
    async () => {
      const tag = randomUUID().slice(0, 8);
      const present = `present-${tag}`;
      const gone = `gone-${tag}`;
      await admin('DELETE FROM cc.devices');
      await device(gone);
      await device(present);
      const at = (await adminRow('SELECT clock_timestamp()::text AS at')).at;
      await seedBattery(present, 80, at);
      let moved = false;
      const run = await frameRun('deviceFullSync', {
        devices: [
          {
            deviceId: present,
            serialNumber: `SN-${present}`,
            orgUnitPath: '/Schools/A',
            status: 'ACTIVE',
          },
        ],
        batteries: [batteryOf(present, 80, at)],
        async beforeBatteryApply() {
          if (moved) return;
          moved = true;
          const later = (await adminRow('SELECT clock_timestamp()::text AS at'))
            .at;
          await second.query(
            'SELECT cc.upsert_device_batteries($1,$2) AS result',
            [customer, JSON.stringify([batteryOf(present, 20, later)])],
          );
        },
      });
      await driveAggregate(run);
      const applied = await run.invoke('updateEntityCacheAggregate');
      assert.equal(applied.outcome, 'succeeded');
      await run.invoke('finalize');
      const battery = await resultBattery(run, present);
      assert.equal(
        battery.capacityPercent,
        80,
        'the stale before-record erased this execution applied change',
      );
      assert.equal(await storedCapacity(present), 80);
      // The first boundary check answered stale and wrote nothing; the retry applied the value.
      const stale = await run.store.readJson(
        batchResultsRoundPath(
          run.jobId,
          run.executionId,
          'updateEntityCacheAggregate',
          0,
          6,
        ),
        1_000_000,
      );
      assert.equal(stale.kind, 'batteries');
      assert.equal(stale.attempt, 1);
      await clean();
    },
  );

  await check(
    'R11: a battery slice whose before-records name another device is refused',
    async () => {
      // The boundary check must cover every written row. A before-record set that names another
      // device would let a written row skip the check, so the SQL refuses the slice.
      const tag = randomUUID().slice(0, 8);
      const present = `present-${tag}`;
      await device(present);
      const at = (await adminRow('SELECT clock_timestamp()::text AS at')).at;
      await rejectCode(
        call(
          'SELECT cc.apply_full_sync_batteries($1,$2,$3,$4,$5,$6) AS result',
          [
            customer,
            randomUUID(),
            'updateEntityCacheAggregate',
            0,
            JSON.stringify([batteryOf(present, 40, at)]),
            JSON.stringify([{ deviceId: `other-${tag}`, battery: null }]),
          ],
        ),
        '22023',
      );
      await clean();
    },
  );

  await check(
    'R11: the boundary delta survives the errors branch after a lost result file',
    async () => {
      const tag = randomUUID().slice(0, 8);
      const present = `present-${tag}`;
      const gone = `gone-${tag}`;
      await admin('DELETE FROM cc.devices');
      await device(gone);
      await device(present);
      const at = (await adminRow('SELECT clock_timestamp()::text AS at')).at;
      await seedBattery(present, 80, at);
      let moved = false;
      const run = await frameRun('deviceFullSync', {
        failBatteryResult: true,
        devices: [
          {
            deviceId: present,
            serialNumber: `SN-${present}`,
            orgUnitPath: '/Schools/A',
            status: 'ACTIVE',
          },
        ],
        batteries: [batteryOf(present, 80, at)],
        async beforeBatteryApply() {
          if (moved) return;
          moved = true;
          const later = (await adminRow('SELECT clock_timestamp()::text AS at'))
            .at;
          await second.query(
            'SELECT cc.upsert_device_batteries($1,$2) AS result',
            [customer, JSON.stringify([batteryOf(present, 20, later)])],
          );
        },
      });
      await driveAggregate(run);
      await assert.rejects(
        run.invoke('updateEntityCacheAggregate'),
        (error) => error.statusCode === 503,
      );
      assert.equal(await storedCapacity(present), 80);
      const finalized = await run.invoke('finalize', { failed: true });
      assert.equal(finalized.status, 'failed');
      const battery = await resultBattery(run, present);
      assert.equal(
        battery?.capacityPercent,
        80,
        'the errors branch lost this execution applied change',
      );
      assert.equal(await storedCapacity(present), 80);
      await clean();
    },
  );

  await check(
    'R11: the boundary delta survives a retry after a later SQL failure',
    async () => {
      const tag = randomUUID().slice(0, 8);
      const present = `present-${tag}`;
      const gone = `gone-${tag}`;
      await admin('DELETE FROM cc.devices');
      await device(gone);
      await device(present);
      const at = (await adminRow('SELECT clock_timestamp()::text AS at')).at;
      await seedBattery(present, 80, at);
      let moved = false;
      const run = await frameRun('deviceFullSync', {
        failRecordSync: true,
        devices: [
          {
            deviceId: present,
            serialNumber: `SN-${present}`,
            orgUnitPath: '/Schools/A',
            status: 'ACTIVE',
          },
        ],
        batteries: [batteryOf(present, 80, at)],
        async beforeBatteryApply() {
          if (moved) return;
          moved = true;
          const later = (await adminRow('SELECT clock_timestamp()::text AS at'))
            .at;
          await second.query(
            'SELECT cc.upsert_device_batteries($1,$2) AS result',
            [customer, JSON.stringify([batteryOf(present, 20, later)])],
          );
        },
      });
      await driveAggregate(run);
      await assert.rejects(
        run.invoke('updateEntityCacheAggregate'),
        (error) => error.statusCode === 503,
      );
      const retried = await run.invoke('updateEntityCacheAggregate', {
        attempt: 1,
      });
      assert.equal(retried.outcome, 'succeeded');
      await run.invoke('finalize');
      const battery = await resultBattery(run, present);
      assert.equal(
        battery?.capacityPercent,
        80,
        'the retry lost this execution applied change',
      );
      assert.equal(await storedCapacity(present), 80);
      await clean();
    },
  );

  // Review round 6, R11. A row that is absent at the boundary check is not locked by `FOR UPDATE`,
  // so a concurrent insert can reach the updater after the check. The write payload keeps only the
  // rows whose before-record the boundary held: the inserted row keeps the value of its own writer,
  // this execution reports no change, and a later retry or the errors branch composes the same
  // outcome. The pause is test-only: a replacement of the production updater waits on an advisory
  // lock at its entry, so the insert lands exactly after the wrapper's boundary check.
  await check(
    'R11: a battery row inserted after the boundary check stays out of the write',
    async () => {
      const original = (
        await migrator.query(
          "SELECT pg_get_functiondef('cc.upsert_device_batteries(text,jsonb)'::regprocedure) AS body",
        )
      ).rows[0].body;
      const lock = 763119215;
      const paused = original.replace(
        'BEGIN\n',
        `BEGIN\n  IF current_setting('review.pause_upsert',true)='1' THEN PERFORM pg_advisory_xact_lock(${lock}); END IF;\n`,
      );
      assert.notEqual(paused, original, 'the pause did not enter the updater');
      await migrator.query(paused);
      try {
        for (const recovery of ['ordinary', 'retry', 'errors']) {
          const tag = randomUUID().slice(0, 8);
          const late = `late-${tag}`;
          const present = `present-${tag}`;
          await admin('DELETE FROM cc.devices');
          const at = (await adminRow('SELECT clock_timestamp()::text AS at'))
            .at;
          const run = await frameRun('deviceFullSync', {
            devices: [
              {
                deviceId: present,
                serialNumber: `SN-${present}`,
                orgUnitPath: '/Schools/A',
                status: 'ACTIVE',
              },
            ],
            batteries: [batteryOf(late, 40, at)],
            failBatteryResult: recovery !== 'ordinary',
          });
          await driveAggregate(run);
          await runtime.query("SET review.pause_upsert='1'");
          await migrator.query('SELECT pg_advisory_lock($1)', [lock]);
          const pending = run.invoke('updateEntityCacheAggregate');
          pending.catch(() => undefined);
          let first;
          try {
            let waiting = false;
            for (let attempt = 0; attempt < 100; attempt += 1) {
              const state = await adminRow(
                "SELECT locktype FROM pg_locks WHERE pid=$1 AND NOT granted AND locktype='advisory'",
                [runtime.processID],
              );
              if (state?.locktype === 'advisory') {
                waiting = true;
                break;
              }
              await new Promise((resolve) => setTimeout(resolve, 25));
            }
            assert.equal(
              waiting,
              true,
              'the updater must wait after the boundary check',
            );
            // The row is absent at the boundary check. If the updater received it, this insert
            // would let the updater change a row that the boundary never held.
            await second.query(
              "SELECT cc.upsert_devices($1,$2,$3,'read') AS result",
              [
                customer,
                JSON.stringify([
                  {
                    deviceId: late,
                    serialNumber: `SN-${late}`,
                    orgUnitPath: '/Schools/A',
                    status: 'ACTIVE',
                  },
                ]),
                at,
              ],
            );
          } finally {
            await migrator.query('SELECT pg_advisory_unlock($1)', [lock]);
            try {
              first = await pending;
            } catch (error) {
              first = { statusCode: error.statusCode };
            }
            await runtime.query("SET review.pause_upsert='0'");
          }
          if (recovery === 'ordinary') assert.equal(first.outcome, 'succeeded');
          else assert.equal(first.statusCode, 503);
          if (recovery === 'retry')
            assert.equal(
              (await run.invoke('updateEntityCacheAggregate', { attempt: 1 }))
                .outcome,
              'succeeded',
            );
          const finalized = await run.invoke(
            'finalize',
            recovery === 'errors' ? { failed: true } : {},
          );
          assert.equal(
            finalized.status,
            recovery === 'errors' ? 'failed' : 'completed',
          );
          const stored = await adminRow(
            'SELECT battery_status, battery_capacity_percent AS capacity FROM cc.devices WHERE device_id=$1',
            [late],
          );
          assert.equal(stored?.battery_status, 'no-report');
          assert.equal(
            stored?.capacity,
            null,
            'the updater changed a row outside the boundary',
          );
          assert.equal(
            await resultBattery(run, late),
            undefined,
            'the excluded row reached this execution result',
          );
          await clean();
        }
      } finally {
        await migrator.query(original);
      }
      await admin('DELETE FROM cc.devices');
    },
  );

  // Review round 6, R13. The boundary moves before each of nine calls and then stops. The first
  // invocation refuses after its bounded answers and keeps the refreshed before-record of the
  // refused answer. The next invocation finishes from that evidence with this execution's value.
  await check(
    'R13: a battery slice whose boundary settles on retry finishes',
    async () => {
      const tag = randomUUID().slice(0, 8);
      const present = `present-${tag}`;
      await admin('DELETE FROM cc.devices');
      await device(present);
      const at = (await adminRow('SELECT clock_timestamp()::text AS at')).at;
      await seedBattery(present, 80, at);
      let moved = 0;
      const run = await frameRun('deviceFullSync', {
        devices: [
          {
            deviceId: present,
            serialNumber: `SN-${present}`,
            orgUnitPath: '/Schools/A',
            status: 'ACTIVE',
          },
        ],
        batteries: [batteryOf(present, 40, at)],
        async beforeBatteryApply() {
          if (moved >= 9) return;
          moved += 1;
          const later = (await adminRow('SELECT clock_timestamp()::text AS at'))
            .at;
          await second.query(
            'SELECT cc.upsert_device_batteries($1,$2) AS result',
            [customer, JSON.stringify([batteryOf(present, 20 + moved, later)])],
          );
        },
      });
      await driveAggregate(run);
      await assert.rejects(
        run.invoke('updateEntityCacheAggregate'),
        (error) => error.statusCode === 503,
      );
      assert.equal(moved, 9);
      const stale = await run.store.readJson(
        batchResultsRoundPath(
          run.jobId,
          run.executionId,
          'updateEntityCacheAggregate',
          0,
          4 + 8,
        ),
        1_000_000,
      );
      assert.equal(stale.kind, 'batteries');
      assert.equal(stale.attempt, 9);
      assert.equal(stale.before[0].battery.capacityPercent, 29);
      assert.equal(
        (await run.invoke('updateEntityCacheAggregate', { attempt: 1 }))
          .outcome,
        'succeeded',
      );
      await run.invoke('finalize');
      assert.equal(await storedCapacity(present), 40);
      assert.equal((await resultBattery(run, present))?.capacityPercent, 40);
      await clean();
    },
  );

  // Review round 6, R13. The same bounded answers for a removal slice of both full types. A newer
  // observation returns one different ID before each of nine calls, then stops. The next invocation
  // removes the last ID from the narrowed intent of the refused answer.
  for (const type of ['deviceFullSync', 'userFullSync']) {
    await check(
      `R13: a ${type} removal slice whose boundary settles on retry finishes`,
      async () => {
        const entity = type === 'deviceFullSync' ? 'device' : 'user';
        const tag = randomUUID().slice(0, 8);
        const ids = Array.from(
          { length: 10 },
          (_, index) => `gone-${tag}-${String(index).padStart(2, '0')}`,
        );
        await admin(
          entity === 'device'
            ? 'DELETE FROM cc.devices'
            : 'DELETE FROM cc.users',
        );
        for (const id of ids)
          await (entity === 'device' ? device(id) : user(id));
        let moved = 0;
        const run = await frameRun(type, {
          devices: [],
          users: [],
          async beforeRemovalApply() {
            if (moved >= 9) return;
            const id = ids[moved];
            moved += 1;
            const later = (
              await adminRow('SELECT clock_timestamp()::text AS at')
            ).at;
            if (entity === 'device')
              await second.query(
                "SELECT cc.upsert_devices($1,$2,$3,'read') AS result",
                [
                  customer,
                  JSON.stringify([
                    {
                      deviceId: id,
                      serialNumber: `SN-${id}`,
                      orgUnitPath: '/Schools/A',
                      status: 'ACTIVE',
                    },
                  ]),
                  later,
                ],
              );
            else
              await second.query('SELECT cc.upsert_users($1,$2,$3) AS result', [
                customer,
                JSON.stringify([
                  {
                    userId: id,
                    primaryEmail: `${id}@example.org`,
                    orgUnitPath: '/Students',
                    suspended: false,
                    archived: false,
                    twoStepEnrolled: false,
                  },
                ]),
                later,
              ]);
          },
        });
        await driveAggregate(run);
        await assert.rejects(
          run.invoke('updateEntityCacheAggregate'),
          (error) => error.statusCode === 503,
        );
        assert.equal(moved, 9);
        const stale = await run.store.readJson(
          batchResultsRoundPath(
            run.jobId,
            run.executionId,
            'updateEntityCacheAggregate',
            0,
            4 + 8,
          ),
          1_000_000,
        );
        assert.deepEqual(stale, {
          kind: 'removals',
          slice: 0,
          attempt: 9,
          ids: [ids[9]],
          refused: ids.slice(0, 9),
        });
        assert.equal(
          (await run.invoke('updateEntityCacheAggregate', { attempt: 1 }))
            .outcome,
          'succeeded',
        );
        await run.invoke('finalize');
        const ledger = await call(
          'SELECT cc.read_job_execution_slices($1,$2,$3) AS result',
          [customer, run.executionId, 'updateEntityCacheAggregate'],
        );
        assert.deepEqual(ledger['removal:0'], { proposed: 10, removed: 1 });
        const results = await run.store.readJson(
          resultsPath(run.jobId, run.executionId),
          1_000_000,
        );
        for (const id of ids.slice(0, 9))
          assert.deepEqual(
            results.success.find((entry) => entry[id] !== undefined),
            { [id]: {} },
            'a revived entity was removed',
          );
        assert.deepEqual(
          results.success.find((entry) => entry[ids[9]] !== undefined),
          { [ids[9]]: { removed: true } },
          'the remaining absent entity was not removed',
        );
        await clean();
      },
    );
  }

  await check(
    'R12: the applied ledger of a refusal holds counts only',
    async () => {
      const tag = randomUUID().slice(0, 8);
      const gone = `gone-${tag}`;
      await admin('DELETE FROM cc.devices');
      await device(gone);
      const run = await frameRun('deviceFullSync', { batteries: [] });
      await driveAggregate(run);
      // A newer presence reaches the cached entity before the aggregate applies the removal.
      const later = (await adminRow('SELECT clock_timestamp()::text AS at')).at;
      await second.query(
        "SELECT cc.upsert_devices($1,$2,$3,'read') AS result",
        [
          customer,
          JSON.stringify([
            {
              deviceId: gone,
              serialNumber: `SN-${gone}`,
              orgUnitPath: '/Schools/A',
              status: 'ACTIVE',
            },
          ]),
          later,
        ],
      );
      const applied = await run.invoke('updateEntityCacheAggregate');
      assert.equal(applied.outcome, 'succeeded');
      await run.invoke('finalize');
      const ledger = await call(
        'SELECT cc.read_job_execution_slices($1,$2,$3) AS result',
        [customer, run.executionId, 'updateEntityCacheAggregate'],
      );
      assert.deepEqual(ledger['removal:0'], { proposed: 1, removed: 0 });
      assert.equal(
        JSON.stringify(ledger).includes(gone),
        false,
        'a per-item entity ID entered the execution state',
      );
      const results = await run.store.readJson(
        resultsPath(run.jobId, run.executionId),
        1_000_000,
      );
      assert.deepEqual(
        results.success.find((entry) => entry[gone] !== undefined),
        { [gone]: {} },
        'the refused removal reached the result',
      );
      const stale = await run.store.readJson(
        batchResultsRoundPath(
          run.jobId,
          run.executionId,
          'updateEntityCacheAggregate',
          0,
          4,
        ),
        1_000_000,
      );
      assert.deepEqual(stale.refused, [gone]);
      assert.deepEqual(stale.ids, []);
      await clean();
    },
  );

  await check(
    'R12: the applied user ledger of a refusal holds counts only',
    async () => {
      const tag = randomUUID().slice(0, 8);
      const gone = `gone-${tag}`;
      await admin('DELETE FROM cc.users');
      await user(gone);
      const run = await frameRun('userFullSync', {});
      await driveAggregate(run);
      const later = (await adminRow('SELECT clock_timestamp()::text AS at')).at;
      await second.query('SELECT cc.upsert_users($1,$2,$3) AS result', [
        customer,
        JSON.stringify([
          {
            userId: gone,
            primaryEmail: `${gone}@example.org`,
            orgUnitPath: '/Students',
            suspended: false,
            archived: false,
            twoStepEnrolled: false,
          },
        ]),
        later,
      ]);
      const applied = await run.invoke('updateEntityCacheAggregate');
      assert.equal(applied.outcome, 'succeeded');
      await run.invoke('finalize');
      const ledger = await call(
        'SELECT cc.read_job_execution_slices($1,$2,$3) AS result',
        [customer, run.executionId, 'updateEntityCacheAggregate'],
      );
      assert.deepEqual(ledger['removal:0'], { proposed: 1, removed: 0 });
      assert.equal(
        JSON.stringify(ledger).includes(gone),
        false,
        'a per-item user ID entered the execution state',
      );
      const stale = await run.store.readJson(
        batchResultsRoundPath(
          run.jobId,
          run.executionId,
          'updateEntityCacheAggregate',
          0,
          4,
        ),
        1_000_000,
      );
      assert.deepEqual(stale.refused, [gone]);
      assert.deepEqual(stale.ids, []);
      await clean();
    },
  );

  await finish();
  if (failures.length > 0)
    throw new Error(
      `full sync jobs: ${failures.length} failing checks: ${failures.join('; ')}`,
    );
  return results;
}
