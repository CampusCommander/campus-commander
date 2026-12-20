import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { entityEventSchema } from '@campus/application-contracts';
import { GoogleConnectionError } from '@campus/google-connection';
import { createJobFileStore, resultsPath } from '@campus/job-files';
import { JobStart } from '../../api/src/app/jobs/job-start.ts';
import { DevicesService } from '../../api/src/app/devices/devices.service.ts';
import { deviceDescriptor } from '../../api/src/app/devices/device-query.ts';
import { userDescriptor } from '../../api/src/app/users/user-query.ts';
import { FULL_ACCESS } from '../../api/src/app/entity-kit/entity-scope.ts';
import { entityFeed } from '../../api/src/app/entity-kit/entity-stream.ts';
import { JobStepFrame } from '../../worker/src/job-steps.ts';
import { createSyncJobTypes } from '../../worker/src/sync-job-types.ts';

/**
 * Job execution slice 7a: the completion reason of the two sync types through the real producer.
 *
 * Review round 2, R7. `cc.job_execution_failure` answers the reason of the execution row, so the
 * finalize step must record the same reason that the `job-finished` event carries. This suite runs
 * both production sync type definitions through `JobStart`, `JobStepFrame`, the file store, and a
 * freshly migrated PostgreSQL, then forwards the real completion event through the production
 * visibility service and both entity feeds.
 *
 * S1 a Google failure records permission-denied in the event, the execution row, and both feeds
 * S2 a cancel after the fetch records interrupted in the event, the execution row, and both feeds
 * S3 a completed sync records a null reason everywhere, and an unrelated reader gets no frame
 */
export async function qualifyJobSyncStream({ runtime, migrator, issuer }) {
  const results = [];
  const failures = [];
  const createdJobs = [];
  const principals = [];
  const deviceIds = [];
  const userIds = [];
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
    process.stderr.write(`check ${results.at(-1)}\n`);
  };

  const connection = await adminRow(
    'SELECT customer_id, active FROM cc.google_connection LIMIT 1',
  );
  const customer = connection.customer_id;
  const wasActive = connection.active;
  // A prior suite may restore the connection to the disabled state it found.
  await admin(
    'UPDATE cc.google_connection SET active=true WHERE customer_id=$1',
    [customer],
  );
  // The shared fixture creates these rows, and a suite that ran earlier may have removed them.
  await admin(
    'INSERT INTO cc.device_sync_state(customer_id) VALUES($1) ON CONFLICT(customer_id) DO NOTHING',
    [customer],
  );
  await admin(
    'INSERT INTO cc.user_sync_state(customer_id) VALUES($1) ON CONFLICT(customer_id) DO NOTHING',
    [customer],
  );

  const root = await mkdtemp(join(tmpdir(), 'cc-sync-stream-'));

  async function clean() {
    const jobs = createdJobs.splice(0);
    for (const jobId of jobs) {
      const executions = `SELECT execution_id FROM cc.job_executions WHERE job_id=$1`;
      await admin(
        `DELETE FROM cc.job_execution_batches WHERE execution_id IN (${executions})`,
        [jobId],
      );
      await admin(
        `DELETE FROM cc.job_execution_steps WHERE execution_id IN (${executions})`,
        [jobId],
      );
      await admin('DELETE FROM cc.job_executions WHERE job_id=$1', [jobId]);
    }
    for (const jobId of jobs)
      await admin('DELETE FROM cc.jobs WHERE job_id=$1', [jobId]);
    await admin('DELETE FROM cc.devices WHERE device_id=ANY($1::text[])', [
      deviceIds.splice(0),
    ]);
    await admin('DELETE FROM cc.users WHERE user_id=ANY($1::text[])', [
      userIds.splice(0),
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
  }

  async function finish() {
    await clean();
    await admin(
      'UPDATE cc.google_connection SET active=$1 WHERE customer_id=$2',
      [wasActive, customer],
    );
    await rm(root, { recursive: true, force: true });
  }

  async function principal(label) {
    const id = randomUUID();
    await admin(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
      [id, issuer, id, `Sync stream ${label}`],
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

  const requester = await principal('requester');
  await grant(requester, 'devices:read');
  await grant(requester, 'users:read');
  const unrelated = await principal('unrelated');
  const session = (id) => ({ identity: { id, permissionVersion: 1 } });
  const signal = () => AbortSignal.timeout(30_000);

  const store = await createJobFileStore({ location: root });
  const starter = new JobStart({
    database: { connection: runtime },
    orchestration: {
      startJobExecution: async () => `fixture-${randomUUID()}`,
    },
    location: root,
    installerBatchConcurrency: null,
    store: async () => store,
  });
  // The visibility service of the entity feed, on the runtime connection.
  const devices = new DevicesService({ connection: runtime }, {}, {}, starter);
  const database = {
    query: (text, values = []) => runtime.query(text, values),
    async transaction(work) {
      await runtime.query('BEGIN');
      try {
        const answer = await work({
          query: (text, values = []) => runtime.query(text, values),
        });
        await runtime.query('COMMIT');
        return answer;
      } catch (error) {
        await runtime.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
    },
  };
  const reads = (person) => ({
    seesEveryJob: false,
    visibleJob: (jobId) => devices.visibleJob(session(person), customer, jobId),
    sync: async () => null,
    inScope: async (ids) => ids,
    count: async (value) => value,
  });

  /** One real sync run: the start, the four steps, the event, and the stored reason. */
  async function runSync({ type, mode }) {
    const tag = randomUUID().slice(0, 8);
    const id = `stream-${tag}`;
    const events = [];
    const cache = {
      setRecords: async () => undefined,
      remove: async () => undefined,
      extendMembers: async () => undefined,
      removeMembers: async () => undefined,
      publish: async (_channel, message) => events.push(JSON.parse(message)),
    };
    const read = async (_credential, _customer, ids) => {
      if (mode === 'permission-denied')
        throw new GoogleConnectionError('permission-denied');
      return type === 'deviceSync'
        ? {
            devices: ids.map((deviceId) => ({
              deviceId,
              serialNumber: `SN-${deviceId}`,
              orgUnitPath: '/Schools/A',
              status: 'ACTIVE',
            })),
            missing: [],
          }
        : {
            users: ids.map((userId) => ({
              userId,
              primaryEmail: `${userId}@example.org`,
              orgUnitPath: '/Schools/A',
              suspended: false,
              archived: false,
              twoStepEnrolled: false,
              aliases: [],
              customSchemas: {},
            })),
            missing: [],
          };
    };
    const definition = createSyncJobTypes({
      database,
      cache,
      cipher: { open: () => ({}) },
      reader: {
        deviceBatch: read,
        userBatch: read,
        batteryBatch: async () => [],
      },
    }).find((entry) => entry.type === type);
    const job = await starter.start({
      session: session(requester),
      customerId: customer,
      type,
      options: {},
      data: { [type === 'deviceSync' ? 'devices' : 'users']: [{ [id]: {} }] },
      targetCount: 1,
      targetOrgUnitPaths: null,
      correlationId: randomUUID(),
    });
    createdJobs.push(job.jobId);
    if (type === 'deviceSync') deviceIds.push(id);
    else userIds.push(id);
    const frame = new JobStepFrame({
      database,
      store,
      types: new Map([[type, definition]]),
    });
    const base = {
      jobId: job.jobId,
      customerId: customer,
      correlationId: randomUUID(),
    };
    const begun = await frame.run(
      {
        ...base,
        step: 'begin',
        kestraExecutionId: `fixture-${randomUUID()}`,
      },
      signal(),
    );
    const request = {
      ...base,
      executionId: begun.executionId,
      batch: 0,
      attempt: 0,
    };
    const step = (name) => frame.run({ ...request, step: name }, signal());
    await step('split');
    await step('fetchFromApi');
    if (mode === 'cancelled')
      await call(
        'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
        [requester, 1, customer, job.displayId, randomUUID()],
      );
    await step('updateEntityCache');
    const final = await step('finalize');
    const event = events.find((entry) => entry.type === 'job-finished');
    assert.ok(event, 'the run publishes one completion event');
    entityEventSchema.parse(event);
    const file = await store.readJson(
      resultsPath(job.jobId, begun.executionId),
      64 * 1024 * 1024,
    );
    const execution = await adminRow(
      'SELECT status,failure FROM cc.job_executions WHERE execution_id=$1',
      [begun.executionId],
    );
    const header = await adminRow(
      'SELECT failure FROM cc.jobs WHERE job_id=$1',
      [job.jobId],
    );
    return { job, final, event, file, execution, header };
  }

  const descriptors = [
    ['deviceSync', deviceDescriptor],
    ['userSync', userDescriptor],
  ];
  const modes = ['completed', 'permission-denied', 'cancelled'];
  const expected = {
    completed: null,
    'permission-denied': 'permission-denied',
    cancelled: 'interrupted',
  };
  for (const [type, descriptor] of descriptors) {
    for (const mode of modes) {
      await check(
        `${type}/${mode}: the finalize records the event reason`,
        async () => {
          const run = await runSync({ type, mode });
          assert.equal(
            run.final.status,
            mode === 'completed'
              ? 'completed'
              : mode === 'cancelled'
                ? 'cancelled'
                : 'failed',
          );
          assert.equal(run.event.job.failure, expected[mode]);
          assert.equal(
            run.file.status,
            mode === 'completed'
              ? 'completed'
              : mode === 'cancelled'
                ? 'cancelled'
                : 'failed',
          );
          // The source that the visible job read consumes holds the reason of the event.
          assert.equal(run.header.failure, null);
          assert.equal(run.execution.failure, run.event.job.failure);
        },
      );
      await check(
        `${type}/${mode}: the requester feed answers the event reason`,
        async () => {
          const run = await runSync({ type, mode });
          const frame = await entityFeed(
            descriptor,
            FULL_ACCESS,
            reads(requester),
          ).forward(run.event, false);
          assert.ok(frame, 'the requester receives a frame');
          assert.equal(frame.event.failure, run.event.job.failure);
          // An unrelated person sees no frame, and a holder of every job keeps the event reason.
          const hidden = await entityFeed(
            descriptor,
            FULL_ACCESS,
            reads(unrelated),
          ).forward(run.event, false);
          assert.equal(hidden, null);
          const observer = await entityFeed(descriptor, FULL_ACCESS, {
            ...reads(unrelated),
            seesEveryJob: true,
          }).forward(run.event, false);
          assert.ok(observer, 'the jobs reader receives a frame');
          assert.equal(observer.event.failure, run.event.job.failure);
        },
      );
    }
  }

  await finish();
  if (failures.length > 0)
    throw new Error(`Sync stream checks failed: ${failures.join(' | ')}`);
  return [...results, ...failures];
}
