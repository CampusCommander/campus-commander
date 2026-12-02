import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createClient } from 'redis';
import {
  entityEventsChannel,
  jobEventsChannel,
} from '@campus/application-contracts';
import { redisImage } from '../redis/runtime.mjs';

// The B5 checks of design section 8.3 that remain after card B10a: the user-kind admission, the
// relay of section 3.6, and the cancel request. The hold, the device start, the old recovery, and
// the old poll are gone, so this module no longer builds old write-job fixtures. Every check runs
// against the integration PostgreSQL instance through the runtime role and a real test Redis.
const workspace = resolve(import.meta.dirname, '../..');
const load = (path) => import(pathToFileURL(resolve(workspace, path)).href);

export async function qualifyJobService({ runtime, migrator, issuer }) {
  const [{ JobService }, { CacheService }, { Jobs }] = await Promise.all([
    load('api/src/app/jobs/job-service.ts'),
    load('api/src/app/cache/cache.service.ts'),
    load('api/src/app/jobs/jobs.ts'),
  ]);
  const connection = (
    await migrator.query('SELECT * FROM cc.google_connection')
  ).rows[0];
  const customer = connection.customer_id;
  const generation = connection.generation;
  const results = [];
  const failures = [];
  const principals = [];
  const fixtures = [];
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
  const check = async (name, body) => {
    try {
      await body();
      results.push(`${name}: pass`);
    } catch (error) {
      failures.push(name);
      const detail =
        error.getResponse?.() ?? error.cause?.message ?? error.message;
      results.push(
        `${name}: FAIL ${typeof detail === 'string' ? detail : JSON.stringify(detail)}${error.cause?.message ? ` (${error.cause.message})` : ''}`,
      );
      process.stderr.write(`check ${results.at(-1)}\n`);
      process.stderr.write(
        `${String(error.stack).split('\n').slice(0, 8).join('\n')}\n`,
      );
      return;
    }
    process.stderr.write(`check ${results.at(-1)}\n`);
  };
  const admin = (text, values = []) =>
    migrator.query(text, values).then((rows) => rows.rows);
  const adminRow = (text, values = []) =>
    migrator.query(text, values).then((rows) => rows.rows[0]);
  const result = (text, values = []) =>
    runtime.query(text, values).then((rows) => rows.rows[0]?.result);

  const wasActive = (
    await migrator.query(
      'SELECT active FROM cc.google_connection WHERE customer_id=$1',
      [customer],
    )
  ).rows[0].active;
  await migrator.query('UPDATE cc.google_connection SET active=true');
  const principal = async (subject, grants = []) => {
    const id = randomUUID();
    principals.push(id);
    await migrator.query(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled) VALUES($1,$2,$3,$3,true)',
      [id, issuer, subject],
    );
    for (const [action, scope] of grants)
      await migrator.query(
        'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
        [id, action, JSON.stringify(scope)],
      );
    return id;
  };
  const district = { kind: 'district', customerId: customer };
  const session = (id, grants) => ({
    identity: {
      id,
      displayName: String(id).slice(0, 8),
      permissions: ['identity:read'],
      permissionVersion: 1,
      grants,
      preferences: { theme: 'system', navigationCollapsed: false },
    },
    expiresAt: '2026-10-06T13:00:00.000Z',
    csrfToken: 'a'.repeat(64),
  });
  const owner = await principal(`b10a-owner-${randomUUID()}`, [
    ['devices:read', district],
    ['devices:write', district],
    ['jobs:read', district],
    ['users:write', district],
  ]);
  const ownerSession = session(owner, [
    { action: 'devices:read', scope: district },
    { action: 'devices:write', scope: district },
    { action: 'jobs:read', scope: district },
    { action: 'users:write', scope: district },
  ]);

  // The real Redis of this check, with the application user's commands.
  const container = `cc-b10a-${randomUUID().slice(0, 8)}`;
  const redisSecret = randomUUID();
  const docker = (...args) =>
    execFileSync('docker', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  let url;
  let publisher;
  let subscriber;
  let cache;
  const events = [];
  const startRedis = async () => {
    docker(
      'run',
      '-d',
      '--rm',
      '--name',
      container,
      '-p',
      '127.0.0.1::6379',
      redisImage,
      'redis-server',
      '--save',
      '',
      '--appendonly',
      'no',
      '--protected-mode',
      'no',
      '--requirepass',
      redisSecret,
    );
    for (let attempt = 0; attempt < 100; attempt += 1) {
      try {
        if (
          docker('exec', container, 'redis-cli', '-a', redisSecret, 'ping') ===
          'PONG'
        )
          break;
      } catch {
        /* Retry bounded startup. */
      }
      await sleep(100);
    }
    const port = Number(
      docker('port', container, '6379/tcp').split(':').at(-1),
    );
    url = `redis://default:${redisSecret}@127.0.0.1:${port}`;
    const options = {
      url,
      disableOfflineQueue: true,
      socket: { reconnectStrategy: false },
    };
    publisher = createClient(options);
    publisher.on('error', () => {
      /* A failed command reports its own error. */
    });
    await publisher.connect();
    await publisher.ping();
    subscriber = createClient(options);
    subscriber.on('error', () => {
      /* The checks read only the messages they receive. */
    });
    await subscriber.connect();
    await subscriber.subscribe(jobEventsChannel(customer), (message) => {
      try {
        events.push({ channel: 'job', event: JSON.parse(message) });
      } catch {
        /* A malformed message fails its assertion below. */
      }
    });
    await subscriber.subscribe(entityEventsChannel(customer), (message) => {
      try {
        events.push({ channel: 'entity', event: JSON.parse(message) });
      } catch {
        /* A malformed message fails its assertion below. */
      }
    });
    cache = new CacheService({
      deployment: {
        services: {
          redis: {
            endpoint: { url, tls: { mode: 'disabled' } },
            passwordSecretRef: { key: 'password' },
          },
        },
        applicationAuth: {},
      },
      secret: () => Buffer.from(redisSecret),
    });
  };
  const stopRedis = async () => {
    await cache?.onApplicationShutdown().catch(() => undefined);
    await subscriber?.quit().catch(() => undefined);
    await publisher?.quit().catch(() => undefined);
    try {
      docker('rm', '-f', container);
    } catch {
      /* The container was not created. */
    }
  };
  const take = (channel) =>
    events
      .filter((entry) => entry.channel === channel)
      .map((entry) => entry.event);
  /** Wait for a Redis delivery, which arrives after the publish returns. */
  const waitFor = async (predicate, ms = 5000) => {
    const deadline = Date.now() + ms;
    while (!predicate() && Date.now() < deadline) await sleep(50);
  };

  const database = {
    connection: { query: (text, values) => runtime.query(text, values) },
  };
  const calls = [];
  const orchestration = {
    startUserSchemaChange: async (input) => {
      calls.push({ name: 'startUserSchemaChange', input });
      return `execution-${randomUUID()}`;
    },
    startUserAttributeUpdate: async (input) => {
      calls.push({ name: 'startUserAttributeUpdate', input });
      return `execution-${randomUUID()}`;
    },
    startUserAttributeReconcile: async (input) => {
      calls.push({ name: 'startUserAttributeReconcile', input });
      return `execution-${randomUUID()}`;
    },
    startDeviceUpdateReconcile: async (input) => {
      calls.push({ name: 'startDeviceUpdateReconcile', input });
      return `execution-${randomUUID()}`;
    },
    startJobBatch: async (input) => {
      calls.push({ name: 'startJobBatch', input });
      return `execution-${randomUUID()}`;
    },
    startJobBatchPoll: async (input) => {
      calls.push({ name: 'startJobBatchPoll', input });
      return `execution-${randomUUID()}`;
    },
  };
  const cacheFacade = (override = {}) => ({
    publish: (channel, message) => cache.publish(channel, message),
    increment: (key) => cache.increment(key),
    ...override,
  });
  const service = new JobService({
    database,
    cache: cacheFacade(),
    orchestration,
  });
  /** A job service whose publisher fails the way a Redis outage fails it. */
  const failingPublisher = () =>
    new JobService({
      database,
      cache: cacheFacade({
        publish: async () => {
          throw new Error('redis unavailable');
        },
      }),
      orchestration,
    });
  // The batch dispatcher needs a store and a transaction to exist. An empty database reads no
  // artifact, so this module passes placeholders that a closing write never reaches.
  const batchService = () =>
    new JobService({
      database,
      cache: cacheFacade(),
      orchestration,
      storage: {},
      transaction: async () => undefined,
    });

  /** End every open job of the customer and clear the publication rows before a check. */
  const quiet = async () => {
    await admin(
      `UPDATE cc.jobs SET status='completed',finished_at=COALESCE(finished_at,clock_timestamp())
        WHERE customer_id=$1 AND status NOT IN
          ('completed','completed-with-errors','failed','needs-review','cancelled')
          AND kind IN ('device-update','device-command','device-status','user-schema-change',
            'user-attribute-update')`,
      [customer],
    );
    await admin('DELETE FROM cc.job_publications WHERE customer_id=$1', [
      customer,
    ]);
    events.length = 0;
    calls.length = 0;
  };
  const jobRow = (jobId) =>
    adminRow('SELECT * FROM cc.jobs WHERE job_id=$1', [jobId]);
  const publications = (jobId) =>
    admin(
      'SELECT publication_id,status_changed,revision FROM cc.job_publications WHERE job_id=$1 ORDER BY publication_id',
      [jobId],
    );
  const refreshJob = async ({ status = 'running', progress = false } = {}) => {
    const jobId = randomUUID();
    const row = await adminRow(
      `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,requested_by,generation,
        target_count,correlation_id,created_at,started_at)
      VALUES($1,cc.job_display_id('REF',nextval('cc.job_number_ref')),$2,'inventory-refresh','devices',$3,$4,$5,
        3,$6,clock_timestamp(),clock_timestamp()) RETURNING display_id`,
      [jobId, customer, status, owner, generation, randomUUID()],
    );
    await admin('SELECT cc.record_job_change($1,$2) AS result', [
      jobId,
      !progress,
    ]);
    return { jobId, displayId: row.display_id };
  };
  /**
   * One queued category job, as `cc.confirm_user_category_plan` writes it: one plan, one header,
   * and one detail row. The admission of the job service starts its flow.
   */
  const categoryJob = async () => {
    const planId = randomUUID();
    await admin(
      `INSERT INTO cc.user_category_plans(plan_id,customer_id,created_by,permission_version,
        generation,action,schema_id,schema_name,base_etag,body,changes,limits,phrase,digest,expires_at)
      VALUES($1,$2,$3,1,$4,'create-category',NULL,'b10a-schema',NULL,'{}','[]','{}',NULL,$5,
        clock_timestamp()+interval '15 minutes')`,
      [planId, customer, owner, generation, 'a'.repeat(64)],
    );
    const jobId = randomUUID();
    const row = await adminRow(
      `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,
        requested_by,generation,target_count,correlation_id)
      VALUES($1,cc.job_display_id('CAT',nextval('cc.job_number_cat')),$2,'user-schema-change',
        'devices','user','accepted',$3,$4,1,$5) RETURNING display_id`,
      [jobId, customer, owner, generation, randomUUID()],
    );
    await admin(
      `INSERT INTO cc.user_schema_change_jobs(job_id,plan_id,confirmed_by,confirmer_permission_version)
      VALUES($1,$2,$3,1)`,
      [jobId, planId, owner],
    );
    return { jobId, displayId: row.display_id };
  };
  /**
   * One preview and one write detail row for a job, so its relay row carries a batch. The relay
   * reads the detail table for the counters of an entity event (design section 3.6).
   */
  const batchFixture = async (jobId) => {
    const previewId = randomUUID();
    await admin(
      `INSERT INTO cc.device_update_previews(preview_id,display_id,customer_id,created_by,
        permission_version,generation,action,action_version,selected,eligible,unchanged,excluded,
        manifest_digest,expires_at)
      VALUES($1,cc.job_display_id('PV',nextval('cc.preview_number_pv')),$2,$3,1,$4,
        'annotated-location',1,1,1,0,0,'manifest-digest',clock_timestamp()+interval '1 hour')`,
      [previewId, customer, owner, generation],
    );
    await admin(
      `INSERT INTO cc.device_update_jobs(job_id,preview_id,action,confirmed_by,
        confirmer_permission_version,delegated_subject,batch_size,batch_count)
      VALUES($1,$2,'annotated-location',$3,1,'admin@example.org',250,1)`,
      [jobId, previewId, owner],
    );
    fixtures.push({ jobId, previewId });
  };
  const jobs = new Jobs(database);

  await startRedis();
  try {
    await quiet();

    await check(
      'a queued category job takes admission, starts user_schema_change, and records the execution',
      async () => {
        const job = await categoryJob();
        assert.equal(await service.admit(customer), false);
        const started = calls.find((call) => call.input.jobId === job.jobId);
        assert.ok(started, JSON.stringify(calls));
        assert.equal(started.name, 'startUserSchemaChange');
        assert.equal(started.input.customerId, customer);
        assert.match(String(started.input.dispatchToken), /^[0-9a-f-]{36}$/);
        assert.equal((await jobRow(job.jobId)).status, 'running');
        const detail = await adminRow(
          'SELECT kestra_execution_id FROM cc.user_schema_change_jobs WHERE job_id=$1',
          [job.jobId],
        );
        assert.ok(
          detail.kestra_execution_id,
          'The start recorded its execution.',
        );
      },
    );

    await check(
      'a tick starts an admitted category job and runs the batch steps and the expiry pass',
      async () => {
        await quiet();
        const job = await categoryJob();
        await batchService().tick();
        const started = calls.find((call) => call.input.jobId === job.jobId);
        assert.ok(started, JSON.stringify(calls));
        assert.equal(started.name, 'startUserSchemaChange');
        assert.equal((await jobRow(job.jobId)).status, 'running');
      },
    );

    await check(
      'a terminal refresh job publishes one job-changed within 15 seconds',
      async () => {
        await quiet();
        const { jobId } = await refreshJob({ status: 'running' });
        await admin(
          `UPDATE cc.jobs SET status='completed',finished_at=clock_timestamp() WHERE job_id=$1`,
          [jobId],
        );
        const revision = await result(
          'SELECT cc.record_job_change($1,true) AS result',
          [jobId],
        );
        const deadline = Date.now() + 15_000;
        while (
          !take('job').some((event) => event.jobId === jobId) &&
          Date.now() < deadline
        ) {
          await service.relay();
          await sleep(250);
        }
        const event = take('job').find((one) => one.jobId === jobId);
        assert.ok(event, 'The relay published job-changed within 15 seconds.');
        assert.equal(event.revision, Number(revision.revision));
      },
    );

    await check(
      'a relayed row with devices increments the query generation and publishes entity-batch with its IDs',
      async () => {
        await quiet();
        const { jobId } = await refreshJob({ status: 'completed' });
        await batchFixture(jobId);
        const key = `cc:query-gen:device:${customer}`;
        const before = Number((await publisher.get(key)) ?? 0);
        const element = await result(
          `SELECT cc.record_job_change($1,false,$2::jsonb,$3::jsonb,0) AS result`,
          [jobId, JSON.stringify(['b10a-q1']), JSON.stringify(['b10a-q2'])],
        );
        await admin(
          `UPDATE cc.job_publications SET created_at=clock_timestamp()-interval '6 seconds'
            WHERE publication_id=$1`,
          [element.publicationId],
        );
        const entityBefore = take('entity').length;
        await service.relay();
        assert.equal(Number((await publisher.get(key)) ?? 0), before + 1);
        assert.equal(
          await publisher.keys('cc:entity:*').then((rows) => rows.length),
          0,
        );
        await waitFor(() => take('entity').length > entityBefore);
        const published = take('entity').slice(entityBefore);
        assert.equal(published.length, 1);
        assert.deepEqual(published[0], {
          type: 'entity-batch',
          jobId,
          entityType: 'device',
          batch: 0,
          batchCount: 1,
          deviceIds: ['b10a-q1'],
          removedIds: ['b10a-q2'],
        });
        assert.equal((await publications(jobId)).length, 0);
      },
    );

    await check(
      'a Redis error keeps the relay row for the next run',
      async () => {
        await quiet();
        const { jobId } = await refreshJob({ status: 'completed' });
        await result('SELECT cc.record_job_change($1,false) AS result', [
          jobId,
        ]);
        await failingPublisher().relay();
        assert.equal((await publications(jobId)).length, 2);
        await service.relay();
        assert.equal((await publications(jobId)).length, 0);
        await waitFor(
          () =>
            take('job').filter((event) => event.jobId === jobId).length === 1,
        );
        assert.equal(
          take('job').filter((event) => event.jobId === jobId).length,
          1,
        );
      },
    );

    await check(
      'progress-only rows publish one job-changed per job per run',
      async () => {
        await quiet();
        const { jobId } = await refreshJob({ status: 'running' });
        await result('SELECT cc.record_job_change($1,false) AS result', [
          jobId,
        ]);
        await result('SELECT cc.record_job_change($1,false) AS result', [
          jobId,
        ]);
        assert.equal((await publications(jobId)).length, 3);
        await service.relay();
        await waitFor(
          () =>
            take('job').filter((event) => event.jobId === jobId).length === 1,
        );
        assert.equal(
          take('job').filter((event) => event.jobId === jobId).length,
          1,
        );
        assert.equal((await publications(jobId)).length, 0);
      },
    );

    await check(
      'three refresh rows reach the job channel on the next relay run without the grace, and publish no entity-batch',
      async () => {
        await quiet();
        const created = await refreshJob({ status: 'running' });
        const batch = await refreshJob({ status: 'running', progress: true });
        const finished = await refreshJob({ status: 'completed' });
        const entityBefore = take('entity').length;
        await service.relay();
        const named = take('job').filter((event) =>
          [created.jobId, batch.jobId, finished.jobId].includes(event.jobId),
        );
        assert.equal(named.length, 3);
        assert.equal(take('entity').length, entityBefore);
      },
    );

    await check(
      'a cancel request ends a queued refresh job as Cancelled with one audit row',
      async () => {
        await quiet();
        const { displayId } = await refreshJob({ status: 'queued' });
        const summary = await jobs.cancel(
          ownerSession,
          customer,
          displayId,
          randomUUID(),
        );
        assert.equal(summary.status, 'cancelled');
        const row = await adminRow(
          'SELECT status,finished_at FROM cc.jobs WHERE display_id=$1',
          [displayId],
        );
        assert.equal(row.status, 'cancelled');
        assert.ok(row.finished_at instanceof Date);
        const audit = await adminRow(
          'SELECT count(*)::int AS n FROM cc.security_events WHERE event=$1 AND detail=$2',
          ['job-cancel-requested', displayId],
        );
        assert.equal(audit.n, 1);
      },
    );

    await check(
      'a repeated cancel request writes no second audit row',
      async () => {
        await quiet();
        const { displayId } = await refreshJob({ status: 'queued' });
        await jobs.cancel(ownerSession, customer, displayId, randomUUID());
        await jobs.cancel(ownerSession, customer, displayId, randomUUID());
        const audit = await adminRow(
          'SELECT count(*)::int AS n FROM cc.security_events WHERE event=$1 AND detail=$2',
          ['job-cancel-requested', displayId],
        );
        assert.equal(audit.n, 1);
      },
    );

    await check(
      'a cancel request of a missing job answers job-not-found',
      async () => {
        await quiet();
        await assert.rejects(
          () => jobs.cancel(ownerSession, customer, 'REF-999', randomUUID()),
          (error) => {
            assert.equal(error.getStatus(), 404);
            assert.equal(error.getResponse().reason, 'job-not-found');
            return true;
          },
        );
      },
    );
  } finally {
    await stopRedis();
    for (const fixture of fixtures) {
      await migrator
        .query('DELETE FROM cc.device_update_jobs WHERE job_id=$1', [
          fixture.jobId,
        ])
        .catch(() => undefined);
      await migrator
        .query('DELETE FROM cc.device_update_previews WHERE preview_id=$1', [
          fixture.previewId,
        ])
        .catch(() => undefined);
    }
    await migrator
      .query('UPDATE cc.google_connection SET active=$1 WHERE customer_id=$2', [
        wasActive,
        customer,
      ])
      .catch(() => undefined);
    await migrator
      .query('DELETE FROM cc.job_publications WHERE customer_id=$1', [customer])
      .catch(() => undefined);
    for (const id of principals)
      await migrator
        .query('DELETE FROM cc.application_principals WHERE id=$1', [id])
        .catch(() => undefined);
  }
  if (failures.length)
    throw new Error(`Job service checks failed: ${failures.join(' | ')}`);
  return results;
}
