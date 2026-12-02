import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
// The production Nest classes read decorator metadata. The API build emits it; this target transpiles
// the sources with esbuild, which does not, so the harness supplies the tokens itself.
import 'reflect-metadata';
import { createClient } from 'redis';
import {
  entityEventsChannel,
  jobEventsChannel,
} from '@campus/application-contracts';
import { redisImage } from '../redis/runtime.mjs';

// The B4 checks of design section 8.3: the jobs reads of section 2.5, the two eng-lead functions,
// and the one live stream through the production controller and a real Redis.
// Every check runs against the integration PostgreSQL instance through the runtime role.
const workspace = resolve(import.meta.dirname, '../..');
const load = (path) => import(pathToFileURL(resolve(workspace, path)).href);

export async function qualifyJobsApi({ runtime, migrator, issuer }) {
  const [
    { Jobs },
    { EventFanout, redisSubscriber },
    { JobsController },
    { JobsService },
    { JobRouteSwitch },
    { DevicesService },
    { UsersService },
    { EventsController },
    { AuthGuard },
    { AuthService },
    { ApplicationExceptionFilter, securityHeaders },
  ] = await Promise.all([
    load('api/src/app/jobs/jobs.ts'),
    load('api/src/app/devices/device-events.ts'),
    load('api/src/app/jobs/jobs.controller.ts'),
    load('api/src/app/jobs/jobs.service.ts'),
    load('api/src/app/jobs/job-route-switch.ts'),
    load('api/src/app/devices/devices.service.ts'),
    load('api/src/app/users/users.service.ts'),
    load('api/src/app/events/events.controller.ts'),
    load('api/src/app/auth/auth.guard.ts'),
    load('api/src/app/auth/auth.service.ts'),
    load('api/src/app/security.ts'),
  ]);
  const connection = (
    await migrator.query('SELECT * FROM cc.google_connection')
  ).rows[0];
  const customer = connection.customer_id;
  const generation = connection.generation;
  const wasActive = connection.active;
  const results = [];
  const failures = [];
  const principals = [];
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
  const statement = (text, values = []) =>
    runtime.query(text, values).then((rows) => rows.rows);
  const admin = (text, values = []) =>
    migrator.query(text, values).then((rows) => rows.rows);
  const adminRow = (text, values = []) =>
    migrator.query(text, values).then((rows) => rows.rows[0]);
  const query = (text, values = []) =>
    runtime.query(text, values).then((rows) => rows.rows);
  const jobs = new Jobs({
    connection: {
      query: (text, values) => runtime.query(text, values),
    },
  });
  const rejects = async (promise, code) => {
    try {
      await promise;
    } catch (error) {
      if (code && error.code !== code)
        throw new Error(`error ${error.code} instead of ${code}`);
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
      const detail =
        error.getResponse?.() ?? error.cause?.message ?? error.message;
      results.push(
        `${name}: FAIL ${typeof detail === 'string' ? detail : JSON.stringify(detail)}${error.cause?.message ? ` (${error.cause.message})` : ''}`,
      );
    }
    process.stderr.write(`check ${results.at(-1)}\n`);
  };
  await migrator.query('UPDATE cc.google_connection SET active=true');
  const principal = async (subject, grants = [], enabled = true) => {
    const id = randomUUID();
    principals.push(id);
    await migrator.query(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled) VALUES($1,$2,$3,$3,$4)',
      [id, issuer, subject, enabled],
    );
    for (const [action, scope] of grants)
      await migrator.query(
        'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
        [id, action, JSON.stringify(scope)],
      );
    return id;
  };
  const district = (customerId = customer) => ({
    kind: 'district',
    customerId,
  });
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
  const reset = async () => {
    await migrator.query(
      'DELETE FROM cc.device_write_overlays WHERE customer_id=$1',
      [customer],
    );
    await migrator.query('DELETE FROM cc.jobs WHERE customer_id=$1', [
      customer,
    ]);
    await migrator.query(
      'DELETE FROM cc.device_update_previews WHERE customer_id=$1',
      [customer],
    );
    await migrator.query(
      'DELETE FROM cc.job_activity_seen WHERE principal_id=ANY($1::uuid[])',
      [principals.length ? principals : [randomUUID()]],
    );
    await migrator.query(
      `UPDATE cc.device_sync_state SET sync_id=NULL,sync_actor=NULL,sync_generation=NULL,sync_attempt=NULL,
        sync_expires_at=NULL,failure=NULL,failure_requested_by=NULL,telemetry_failure=NULL,
        telemetry_failure_requested_by=NULL WHERE customer_id=$1`,
      [customer],
    );
    // A user lease of an earlier check names a job that this reset removes, so it clears here.
    await migrator.query(
      `UPDATE cc.user_sync_state SET sync_id=NULL,sync_actor=NULL,sync_generation=NULL,sync_attempt=NULL,
        sync_expires_at=NULL,failure=NULL,failure_requested_by=NULL,checked_at=NULL WHERE customer_id=$1`,
      [customer],
    );
  };
  /** Insert one header. The display number comes from the 017 sequence. */
  const header = async ({
    kind = 'device-update',
    scope = 'devices',
    status = 'completed',
    requestedBy,
    targetCount = 1,
    displayId = null,
    createdAt = null,
    startedAt = null,
    finishedAt = null,
    failure = null,
    succeeded = 0,
    failed = 0,
    unknown = 0,
    skipped = 0,
  }) => {
    const jobId = randomUUID();
    const [row] = await admin(
      `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,requested_by,generation,
        target_count,succeeded,failed,unknown,skipped,failure,correlation_id,created_at,started_at,finished_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,
        COALESCE($16,clock_timestamp()),COALESCE($17,$16,clock_timestamp()),$18)
      RETURNING *`,
      [
        jobId,
        displayId ?? (await nextDisplay(kind)),
        customer,
        kind,
        scope,
        status,
        requestedBy,
        generation,
        targetCount,
        succeeded,
        failed,
        unknown,
        skipped,
        failure,
        randomUUID(),
        createdAt,
        startedAt,
        finishedAt,
      ],
    );
    return row;
  };
  const displaySequences = {
    'device-update': ['UPD', 'cc.job_number_upd'],
    'inventory-refresh': ['REF', 'cc.job_number_ref'],
    'device-command': ['CMD', 'cc.job_number_cmd'],
    'device-status': ['STS', 'cc.job_number_sts'],
  };
  const nextDisplay = async (kind) =>
    (
      await adminRow(
        'SELECT cc.job_display_id($1,nextval($2::regclass)) AS id',
        displaySequences[kind],
      )
    ).id;
  /** One write job with its preview, detail row, and operations. */
  const writeJob = async ({
    requestedBy,
    action = 'annotated-location',
    operations = 1,
    failed = 0,
    unknown = 0,
    status = 'completed',
    createdAt = null,
    reason = 'DEPROVISION_REASON_SAME_MODEL_REPLACEMENT',
  }) => {
    const commandActions = ['reboot', 'wipe-users', 'powerwash'];
    const kind =
      action === 'annotated-location'
        ? 'device-update'
        : commandActions.includes(action)
          ? 'device-command'
          : 'device-status';
    const field = action === 'annotated-location' ? 'annotatedLocation' : null;
    const mode = action === 'annotated-location' ? 'replace' : null;
    const value =
      action === 'annotated-location'
        ? 'Room 12'
        : action === 'disable'
          ? 'DISABLED'
          : action === 'reenable'
            ? 'ACTIVE'
            : action === 'deprovision'
              ? 'DEPROVISIONED'
              : null;
    // Only a Deprovision preview carries a reason (D12).
    const deprovisionReason = action === 'deprovision' ? reason : null;
    const job = await header({
      kind,
      requestedBy,
      targetCount: operations,
      status,
      failed,
      unknown,
      succeeded: operations - failed - unknown,
      createdAt,
    });
    const previewId = randomUUID();
    const fieldRows = field === null ? [] : [{ field, mode, value }];
    await admin(
      `INSERT INTO cc.device_update_previews(preview_id,display_id,customer_id,created_by,permission_version,
        generation,action,action_version,deprovision_reason,selected,eligible,unchanged,excluded,field_changes,
        manifest_digest,expires_at)
      VALUES($1,cc.job_display_id('PV',nextval('cc.preview_number_pv')),$2,$3,1,$4,$5,
        CASE WHEN $5='annotated-location' THEN 2 ELSE 1 END,$8,$6,$6,0,0,$7,'digest',
        clock_timestamp()+interval '1 hour')`,
      [
        previewId,
        customer,
        requestedBy,
        generation,
        action,
        operations,
        operations * fieldRows.length,
        deprovisionReason,
      ],
    );
    for (const row of fieldRows)
      await admin(
        'INSERT INTO cc.device_update_changes(preview_id,field,mode,value) VALUES($1,$2,$3,$4)',
        [previewId, row.field, row.mode, row.value],
      );
    await admin(
      `INSERT INTO cc.device_update_jobs(job_id,preview_id,action,confirmed_by,confirmer_permission_version,
        delegated_subject,batch_size,batch_count)
      VALUES($1,$2,$3,$4,1,'admin@example.org',250,$5)`,
      [
        job.job_id,
        previewId,
        action,
        requestedBy,
        Math.max(1, Math.ceil(operations / 250)),
      ],
    );
    for (let index = 1; index <= operations; index += 1) {
      const outcome =
        index <= failed
          ? 'failed'
          : index <= failed + unknown
            ? 'unknown'
            : 'succeeded';
      await admin(
        `INSERT INTO cc.device_update_operations(job_id,operation_number,device_id,serial_number,
          org_unit_path,baseline_value,requested_value,batch,status,outcome_reason,google_status,
          google_reason,updated_at)
        VALUES($1,$2,$3,$4,'/School A',$7,$8,$5,$6,
          CASE WHEN $6='failed' THEN 'not-found' WHEN $6='unknown' THEN 'ambiguous' END,
          CASE WHEN $6='failed' THEN 404 END,
          CASE WHEN $6='failed' THEN 'notFound' END,
          clock_timestamp()-(interval '1 second' * $2::int))`,
        [
          job.job_id,
          index,
          `device-${index}`,
          `SN-${index}`,
          Math.floor((index - 1) / 250),
          outcome,
          action === 'annotated-location' ? 'Room 1' : 'ACTIVE',
          value,
        ],
      );
    }
    return job;
  };
  /** One field row of one operation: its baseline and its request (addendum section 2). */
  const addFieldRow = (
    jobId,
    operationNumber,
    field,
    baselineValue,
    requestedValue,
  ) =>
    admin(
      `INSERT INTO cc.device_update_operation_fields(job_id,operation_number,field,
        baseline_value,requested_value)
      VALUES($1,$2,$3,$4,$5)`,
      [jobId, operationNumber, field, baselineValue, requestedValue],
    );

  // --- The live stream harness: the production Events controller, a real fanout on a test Redis,
  // --- and the jobs and Devices reads through the runtime role.
  const docker = (...args) =>
    execFileSync('docker', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  const redisContainer = `cc-b4-redis-${randomBytes(6).toString('hex')}`;
  const liveSessions = new Map();
  let publisher;
  let fanout;
  // The stream ping reads the session afresh. This stand-in returns what the session store holds,
  // so a revoked grant reaches the recheck as the real authenticate would return it.
  const streamAuth = {
    async authenticate(cookie) {
      const found = liveSessions.get(cookie);
      if (!found) throw new Error('session-expired');
      return found;
    },
    async authorize(streamSession, action, resource) {
      const allowed = streamSession.identity.grants.some(
        (grant) =>
          grant.action === action &&
          (grant.scope.kind === 'platform' ||
            (grant.scope.kind === 'district' &&
              grant.scope.customerId === resource.customerId)),
      );
      if (!allowed)
        throw Object.assign(new Error('forbidden'), { status: 403 });
    },
  };
  const jobsService = new JobsService({
    connection: { query: (text, values) => runtime.query(text, values) },
  });
  // Every fixture job of this suite runs on today's objects, so the route switch keeps today's
  // reads. A pipeline read here would mean a fixture gained a batch_count by mistake.
  const unusedPipeline = async (route) => {
    throw new Error(`The ${route} route reached a pipeline read.`);
  };
  const routeSwitch = new JobRouteSwitch({
    jobs: jobsService,
    reads: {
      detail: () => unusedPipeline('detail'),
      operations: () => unusedPipeline('operations'),
      activity: () => unusedPipeline('activity'),
      importCounts: () => unusedPipeline('import-counts'),
    },
    batchCancel: { cancel: () => unusedPipeline('cancel') },
    batchReconcile: { reconcile: () => unusedPipeline('reconcile') },
  });
  const devicesService = new DevicesService(
    { connection: { query: (text, values) => runtime.query(text, values) } },
    {},
    {},
  );
  // The users feed reads its sync state through the users service (design card K9).
  const usersService = new UsersService(
    { connection: { query: (text, values) => runtime.query(text, values) } },
    {},
    {},
    streamAuth,
    {},
  );
  /** One SSE response stand-in. The production controller writes its frames here. */
  const sseSink = () => {
    const emitter = new EventEmitter();
    const sink = {
      chunks: [],
      ended: false,
      headersSent: false,
      writableLength: 0,
      writeHead() {
        sink.headersSent = true;
      },
      write(chunk) {
        sink.chunks.push(chunk);
        return true;
      },
      end() {
        sink.ended = true;
      },
      once(name, listener) {
        emitter.once(name, listener);
      },
      disconnect() {
        emitter.emit('close');
      },
    };
    return sink;
  };
  const streamFrames = (sink) =>
    sink.chunks
      .filter((chunk) => chunk.startsWith('event: '))
      .map((chunk) => {
        const [head, data] = chunk.split('\n');
        return {
          name: head.slice('event: '.length),
          data: JSON.parse(data.slice('data: '.length)),
        };
      });
  const until = async (done, ms = 2000) => {
    const deadline = Date.now() + ms;
    while (!done() && Date.now() < deadline) await sleep(10);
  };
  // The one stream reads its deployment phase on the ping of a stream that carries the job feed
  // alone. The integration database runs the phase-3 configuration of the route.
  const streamConfiguration = { deployment: { phase: 3 } };
  const openStream = async (principalId, grants) => {
    const cookie = `cc-b4-${randomUUID()}`;
    const current = session(principalId, grants);
    liveSessions.set(cookie, current);
    const sink = sseSink();
    const controller = new EventsController(
      jobsService,
      devicesService,
      usersService,
      streamAuth,
      { fanout },
      streamConfiguration,
    );
    await controller.events(
      { session: current, headers: { cookie }, correlationId: randomUUID() },
      sink,
    );
    return { sink, cookie };
  };
  /** Start the test Redis, the fanout on it, and the publisher. */
  const startStreams = async () => {
    docker(
      'run',
      '-d',
      '--rm',
      '--name',
      redisContainer,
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
    );
    for (let attempt = 0; attempt < 100; attempt += 1) {
      try {
        if (docker('exec', redisContainer, 'redis-cli', 'ping') === 'PONG')
          break;
      } catch {
        /* Retry bounded startup. */
      }
      await sleep(100);
    }
    const port = Number(
      docker('port', redisContainer, '6379/tcp').split(':').at(-1),
    );
    const url = `redis://127.0.0.1:${port}`;
    publisher = createClient({
      url,
      disableOfflineQueue: true,
      socket: { reconnectStrategy: false },
    });
    publisher.on('error', () => {
      /* A failed command reports its own error. */
    });
    await publisher.connect();
    await publisher.ping();
    fanout = new EventFanout(async (lost) => {
      const client = createClient({
        url,
        disableOfflineQueue: true,
        socket: { reconnectStrategy: false },
      });
      client.on('error', () => {
        /* The loss listener reports the stream close. */
      });
      return redisSubscriber(client, lost);
    });
  };
  const publish = async (channel, event) => {
    await publisher.publish(channel, JSON.stringify(event));
  };
  const stopStreams = async () => {
    await fanout?.close().catch(() => undefined);
    try {
      publisher?.destroy();
    } catch {
      /* The client did not connect. */
    }
    try {
      docker('rm', '-f', redisContainer);
    } catch {
      /* The container was not created. */
    }
  };

  const owner = await principal(`owner-${randomUUID()}`, [
    ['devices:read', district()],
  ]);
  const reader = await principal(`reader-${randomUUID()}`, [
    ['devices:read', district()],
  ]);
  const auditor = await principal(`auditor-${randomUUID()}`, [
    ['devices:read', district()],
    ['jobs:read', district()],
  ]);
  const jobReader = await principal(`jobreader-${randomUUID()}`, [
    ['jobs:read', district()],
  ]);
  const platform = await principal(`platform-${randomUUID()}`, [
    ['devices:read', district()],
    ['jobs:read', { kind: 'platform' }],
  ]);
  const foreign = await principal(`foreign-${randomUUID()}`, [
    ['devices:read', district()],
    ['jobs:read', district('C-other')],
  ]);
  const disabled = await principal(
    `disabled-${randomUUID()}`,
    [['jobs:read', district()]],
    false,
  );
  const ownerSession = session(owner, [
    { action: 'devices:read', scope: district() },
  ]);
  const auditorSession = session(auditor, [
    { action: 'devices:read', scope: district() },
    { action: 'jobs:read', scope: district() },
  ]);
  const jobReaderSession = session(jobReader, [
    { action: 'jobs:read', scope: district() },
  ]);

  try {
    await check(
      'the two new functions are SECURITY DEFINER, revoked from PUBLIC, and granted',
      async () => {
        const rows = await admin(
          `SELECT proname,prosecdef,proconfig::text AS config,proacl::text AS acl
          FROM pg_proc WHERE proname IN ('job_reader','record_job_activity_seen') ORDER BY proname`,
        );
        assert.equal(rows.length, 2);
        for (const row of rows) {
          assert.equal(row.prosecdef, true);
          assert.match(row.config, /search_path=pg_catalog, cc/);
          assert.match(row.acl ?? '', /cc-app/);
          assert.equal(
            /(^|,)=X\//.test(row.acl ?? ''),
            false,
            `${row.proname} grants PUBLIC`,
          );
        }
      },
    );

    await check(
      'a caller with jobs:read and without devices:read lists, reads, posts seen, and opens the stream',
      async () => {
        await reset();
        const job = await writeJob({ requestedBy: jobReader });
        assert.equal(await jobs.customer(jobReaderSession), customer);
        const page = await jobs.list(
          jobReaderSession,
          customer,
          {},
          undefined,
          10,
        );
        assert.deepEqual(
          page.jobs.map((entry) => entry.displayId),
          [job.display_id],
        );
        const detail = await jobs.detail(
          jobReaderSession,
          customer,
          job.display_id,
        );
        assert.equal(detail.displayId, job.display_id);
        const activity = await jobs.activity(jobReaderSession, customer);
        assert.equal(activity.running.count, 0);
        const first = await jobs.seen(jobReaderSession);
        assert.ok(first.seenAt);
        assert.equal(
          await jobs.visible(jobReaderSession, customer, owner),
          true,
        );
        assert.equal(await jobs.visible(ownerSession, customer, reader), false);
        await sleep(10);
        const second = await jobs.seen(jobReaderSession);
        assert.ok(
          Date.parse(second.seenAt) > Date.parse(first.seenAt),
          'The second seen time is later.',
        );
      },
    );

    await check(
      'both functions reject a disabled principal and a stale permission version with 42501',
      async () => {
        await rejects(
          query('SELECT customer_id FROM cc.job_reader($1,$2)', [disabled, 1]),
          '42501',
        );
        await rejects(
          query('SELECT cc.record_job_activity_seen($1,$2)', [disabled, 1]),
          '42501',
        );
        const version = (
          await adminRow(
            'SELECT permission_version FROM cc.application_principals WHERE id=$1',
            [owner],
          )
        ).permission_version;
        await rejects(
          query('SELECT customer_id FROM cc.job_reader($1,$2)', [
            owner,
            version + 1,
          ]),
          '42501',
        );
        await rejects(
          query('SELECT cc.record_job_activity_seen($1,$2)', [
            owner,
            version + 1,
          ]),
          '42501',
        );
        const error = await rejects(
          query('SELECT cc.record_job_activity_seen($1,$2)', [disabled, 1]),
          '42501',
        );
        assert.equal(error.message, 'Job read authority is required.');
      },
    );

    await check(
      'the seen write locks only its own row and takes no advisory lock',
      async () => {
        await runtime.query('BEGIN');
        try {
          await runtime.query('SELECT cc.record_job_activity_seen($1,$2)', [
            owner,
            1,
          ]);
          const locks = await runtime.query(
            `SELECT count(*)::int AS count FROM pg_locks
            WHERE pid=pg_backend_pid() AND locktype='advisory'`,
          );
          assert.equal(locks.rows[0].count, 0);
        } finally {
          await runtime.query('ROLLBACK');
        }
      },
    );

    await check(
      'a stale-page refresh and a Refresh all show as REF- jobs with requesters',
      async () => {
        await reset();
        const refreshId = randomUUID();
        await statement(
          'SELECT cc.create_entity_sync_job($1,$2,$3,$4,$5,$6,$7,$8)',
          [
            owner,
            1,
            customer,
            'device',
            JSON.stringify(['d1', 'd2']),
            100,
            refreshId,
            randomUUID(),
          ],
        );
        const syncId = randomUUID();
        await statement('SELECT cc.request_device_sync($1,$2,$3,$4,$5,$6)', [
          owner,
          1,
          customer,
          generation,
          syncId,
          randomUUID(),
        ]);
        const page = await jobs.list(
          auditorSession,
          customer,
          {},
          undefined,
          10,
        );
        const refresh = page.jobs.find((entry) => entry.jobId === refreshId);
        assert.ok(refresh);
        assert.equal(refresh.action, 'refresh-inventory');
        assert.equal(refresh.requestedBy.id, owner);
        assert.equal(refresh.scope.kind, 'devices');
        assert.equal(refresh.progress.total, 2);
        const fullSync = page.jobs.find((entry) => entry.jobId === syncId);
        assert.equal(fullSync.scope.kind, 'all-devices');
        assert.equal(fullSync.progress.total, null);
        assert.equal(fullSync.progress.pending, null);
        assert.equal(fullSync.status, 'running');
        const detail = await jobs.detail(
          auditorSession,
          customer,
          fullSync.displayId,
        );
        assert.equal(detail.confirmedBy, null);
        assert.deepEqual(detail.latestActivity.failed.operations, []);
        await statement('SELECT cc.abandon_device_sync($1,$2,$3,$4,$5)', [
          owner,
          1,
          customer,
          syncId,
          'orchestration-unavailable',
        ]);
      },
    );

    // The Jobs grid names the entity type of each job, so a user refresh stops reading as a device
    // job (document A section 5). The user sync and the user refresh store `user`; a device refresh
    // keeps `device`. Every read and both filter values run against the stored column.
    await check(
      'a user refresh and a full user sync store and answer the user entity type',
      async () => {
        await reset();
        const userReader = await principal(`user-reader-${randomUUID()}`, [
          ['users:read', district()],
          ['jobs:read', district()],
        ]);
        const refreshId = randomUUID();
        const refresh = await statement(
          'SELECT cc.create_entity_sync_job($1,$2,$3,$4,$5,$6,$7,$8) AS result',
          [
            userReader,
            1,
            customer,
            'user',
            JSON.stringify(['user-1', 'user-2', 'user-3', 'user-4']),
            100,
            refreshId,
            randomUUID(),
          ],
        );
        assert.equal(refresh[0].result.entityType, 'user');
        const syncId = randomUUID();
        await statement('SELECT cc.request_user_sync($1,$2,$3,$4,$5,$6)', [
          userReader,
          1,
          customer,
          generation,
          syncId,
          randomUUID(),
        ]);
        // A device refresh beside the two user jobs keeps the device entity type.
        const deviceId = randomUUID();
        await statement(
          'SELECT cc.create_entity_sync_job($1,$2,$3,$4,$5,$6,$7,$8)',
          [
            owner,
            1,
            customer,
            'device',
            JSON.stringify(['device-1']),
            100,
            deviceId,
            randomUUID(),
          ],
        );
        const stored = await admin(
          'SELECT job_id,entity_type FROM cc.jobs WHERE job_id=ANY($1::uuid[])',
          [[refreshId, syncId, deviceId]],
        );
        assert.deepEqual(
          Object.fromEntries(
            stored.map((row) => [row.job_id, row.entity_type]),
          ),
          { [refreshId]: 'user', [syncId]: 'user', [deviceId]: 'device' },
        );
        const userSession = session(userReader, [
          { action: 'users:read', scope: district() },
          { action: 'jobs:read', scope: district() },
        ]);
        const page = await jobs.list(userSession, customer, {}, undefined, 10);
        const listed = new Map(page.jobs.map((job) => [job.jobId, job]));
        assert.equal(listed.get(refreshId).entityType, 'user');
        assert.equal(listed.get(refreshId).action, 'refresh-inventory');
        assert.equal(listed.get(refreshId).scope.deviceCount, 4);
        assert.equal(listed.get(syncId).entityType, 'user');
        assert.equal(listed.get(syncId).scope.kind, 'all-devices');
        assert.equal(listed.get(deviceId).entityType, 'device');
        const detail = await jobs.detail(
          userSession,
          customer,
          listed.get(syncId).displayId,
        );
        assert.equal(detail.entityType, 'user');
        assert.equal(detail.action, 'refresh-inventory');
        const ids = async (entityType) =>
          (
            await jobs.list(
              userSession,
              customer,
              { entityType },
              undefined,
              100,
            )
          ).jobs
            .map((job) => job.jobId)
            .sort();
        assert.deepEqual(await ids(['user']), [refreshId, syncId].sort());
        assert.deepEqual(await ids(['device']), [deviceId]);
        assert.deepEqual(
          await ids(['user', 'device']),
          [refreshId, syncId, deviceId].sort(),
        );
        await statement('SELECT cc.abandon_user_sync($1,$2,$3,$4,$5)', [
          userReader,
          1,
          customer,
          syncId,
          'orchestration-unavailable',
        ]);
      },
    );

    await check(
      'an empty inventory finishes completed with 0 devices',
      async () => {
        await reset();
        const syncId = randomUUID();
        const attempt = randomUUID();
        await statement('SELECT cc.request_device_sync($1,$2,$3,$4,$5,$6)', [
          owner,
          1,
          customer,
          generation,
          syncId,
          randomUUID(),
        ]);
        await statement('SELECT cc.claim_device_sync($1,$2,$3)', [
          customer,
          syncId,
          attempt,
        ]);
        await statement('SELECT cc.finish_device_sync($1,$2,$3,$4,$5)', [
          customer,
          syncId,
          attempt,
          null,
          null,
        ]);
        const job = await adminRow('SELECT * FROM cc.jobs WHERE job_id=$1', [
          syncId,
        ]);
        assert.equal(job.status, 'completed');
        assert.equal(job.target_count, 0);
        const detail = await jobs.detail(
          auditorSession,
          customer,
          job.display_id,
        );
        assert.equal(detail.progress.total, 0);
        assert.equal(detail.progress.pending, 0);
      },
    );

    await check('a large inventory shows its full count', async () => {
      await reset();
      const syncId = randomUUID();
      const attempt = randomUUID();
      await statement('SELECT cc.request_device_sync($1,$2,$3,$4,$5,$6)', [
        owner,
        1,
        customer,
        generation,
        syncId,
        randomUUID(),
      ]);
      await statement('SELECT cc.claim_device_sync($1,$2,$3)', [
        customer,
        syncId,
        attempt,
      ]);
      for (let start = 1; start <= 1001; start += 1000) {
        const devices = Array.from(
          { length: Math.min(1000, 1001 - start + 1) },
          (_, index) => ({
            deviceId: `bulk-${start + index}`,
            serialNumber: `SN-${start + index}`,
            orgUnitPath: '/School A',
            status: 'ACTIVE',
          }),
        );
        await statement('SELECT cc.stage_devices($1,$2,$3,$4)', [
          customer,
          syncId,
          attempt,
          JSON.stringify(devices),
        ]);
      }
      await statement('SELECT cc.finish_device_sync($1,$2,$3,$4,$5)', [
        customer,
        syncId,
        attempt,
        null,
        null,
      ]);
      const job = await adminRow('SELECT * FROM cc.jobs WHERE job_id=$1', [
        syncId,
      ]);
      assert.equal(job.target_count, 1001);
      assert.equal(job.status, 'completed');
      const detail = await jobs.detail(
        auditorSession,
        customer,
        job.display_id,
      );
      assert.equal(detail.progress.total, 1001);
      assert.equal(detail.progress.succeeded, 1001);
    });

    await check(
      'the list sorts by created time and display ID, and the keyset is stable',
      async () => {
        await reset();
        const base = Date.parse('2026-10-06T12:00:00.000Z');
        const created = [];
        for (let index = 0; index < 5; index += 1)
          created.push(
            await header({
              requestedBy: auditor,
              status: 'completed',
              createdAt: new Date(base + index * 60_000).toISOString(),
              finishedAt: new Date(base + index * 60_000).toISOString(),
            }),
          );
        const seen = [];
        let cursor;
        for (let pageNumber = 0; pageNumber < 5; pageNumber += 1) {
          const page = await jobs.list(auditorSession, customer, {}, cursor, 2);
          assert.equal(page.matching, 5);
          seen.push(...page.jobs.map((entry) => entry.displayId));
          cursor = page.nextCursor ?? undefined;
          if (!cursor) break;
        }
        assert.deepEqual(
          seen,
          [...created]
            .sort(
              (left, right) =>
                right.created_at - left.created_at ||
                String(right.display_id).localeCompare(String(left.display_id)),
            )
            .map((entry) => entry.display_id),
        );
      },
    );

    await check('each list filter selects its rows', async () => {
      await reset();
      const old = new Date('2026-10-01T12:00:00.000Z').toISOString();
      const recent = new Date('2026-10-06T12:00:00.000Z').toISOString();
      const failed = await header({
        requestedBy: auditor,
        status: 'failed',
        failure: 'quota',
        createdAt: old,
        finishedAt: new Date('2026-10-01T12:01:00.000Z').toISOString(),
      });
      const running = await header({
        requestedBy: owner,
        status: 'running',
        createdAt: recent,
        finishedAt: null,
      });
      const refresh = await header({
        kind: 'inventory-refresh',
        requestedBy: owner,
        status: 'completed',
        createdAt: recent,
        finishedAt: new Date('2026-10-06T12:05:00.000Z').toISOString(),
      });
      const ids = async (filters) =>
        (
          await jobs.list(auditorSession, customer, filters, undefined, 100)
        ).jobs.map((entry) => entry.jobId);
      assert.deepEqual(await ids({ jobId: failed.display_id }), [
        failed.job_id,
      ]);
      assert.deepEqual(await ids({ status: ['failed'] }), [failed.job_id]);
      assert.deepEqual(await ids({ action: ['refresh-inventory'] }), [
        refresh.job_id,
      ]);
      assert.deepEqual(
        await ids({ requestedBy: [owner] }).then((rows) => rows.sort()),
        [running.job_id, refresh.job_id].sort(),
      );
      assert.deepEqual(
        await ids({ createdFrom: '2026-10-05T00:00:00.000Z' }).then((rows) =>
          rows.sort(),
        ),
        [running.job_id, refresh.job_id].sort(),
      );
      assert.deepEqual(await ids({ createdTo: '2026-10-02T00:00:00.000Z' }), [
        failed.job_id,
      ]);
      assert.deepEqual(
        await ids({ finishedFrom: '2026-10-06T00:00:00.000Z' }),
        [refresh.job_id],
      );
      assert.deepEqual(await ids({ finishedTo: '2026-10-02T00:00:00.000Z' }), [
        failed.job_id,
      ]);
      assert.deepEqual(
        await ids({ entityType: ['device'] }).then((rows) => rows.sort()),
        [failed.job_id, running.job_id, refresh.job_id].sort(),
      );
    });

    // Review round 1, R1: the two status actions share one kind, so each single selection must
    // narrow the page and its count through the stored action.
    await check(
      'each status action filter selects its own job and counts it',
      async () => {
        await reset();
        const disable = await writeJob({
          requestedBy: auditor,
          action: 'disable',
        });
        const reenable = await writeJob({
          requestedBy: auditor,
          action: 'reenable',
        });
        const reboot = await writeJob({
          requestedBy: auditor,
          action: 'reboot',
        });
        const listed = async (action) => {
          const page = await jobs.list(
            auditorSession,
            customer,
            { action },
            undefined,
            100,
          );
          return {
            matching: page.matching,
            ids: page.jobs.map((job) => job.jobId).sort(),
            actions: page.jobs.map((job) => job.action).sort(),
          };
        };
        assert.deepEqual(await listed(['disable-devices']), {
          matching: 1,
          ids: [disable.job_id],
          actions: ['disable-devices'],
        });
        assert.deepEqual(await listed(['reenable-devices']), {
          matching: 1,
          ids: [reenable.job_id],
          actions: ['reenable-devices'],
        });
        assert.deepEqual(
          await listed(['disable-devices', 'reenable-devices']),
          {
            matching: 2,
            ids: [disable.job_id, reenable.job_id].sort(),
            actions: ['disable-devices', 'reenable-devices'],
          },
        );
        assert.deepEqual(await listed(['reboot-devices']), {
          matching: 1,
          ids: [reboot.job_id],
          actions: ['reboot-devices'],
        });
        assert.deepEqual(await listed(['reboot-devices', 'disable-devices']), {
          matching: 2,
          ids: [disable.job_id, reboot.job_id].sort(),
          actions: ['disable-devices', 'reboot-devices'],
        });
      },
    );

    await check(
      'a Powerwash job answers powerwash-devices and REMOTE_POWERWASH, and the reboot filter excludes it',
      async () => {
        await reset();
        const powerwash = await writeJob({
          requestedBy: auditor,
          action: 'powerwash',
        });
        const reboot = await writeJob({
          requestedBy: auditor,
          action: 'reboot',
        });
        const detail = await jobs.detail(
          auditorSession,
          customer,
          powerwash.display_id,
        );
        assert.equal(detail.action, 'powerwash-devices');
        assert.equal(detail.commandType, 'REMOTE_POWERWASH');
        assert.equal(detail.statusAction, null);
        assert.equal(detail.deprovisionReason, null);
        const page = await jobs.operations(
          auditorSession,
          customer,
          powerwash.display_id,
          false,
          undefined,
          100,
        );
        assert.deepEqual(
          page.operations.map((operation) => operation.operation),
          ['powerwash'],
        );
        assert.equal(page.operations[0].requestedValue, null);
        const listed = async (action) =>
          (
            await jobs.list(
              auditorSession,
              customer,
              { action },
              undefined,
              100,
            )
          ).jobs.map((job) => job.displayId);
        assert.deepEqual(await listed(['reboot-devices']), [reboot.display_id]);
        assert.deepEqual(await listed(['powerwash-devices']), [
          powerwash.display_id,
        ]);
        assert.deepEqual(await listed(['wipe-user-data']), []);
        assert.deepEqual(
          (await listed(['reboot-devices', 'powerwash-devices'])).sort(),
          [powerwash.display_id, reboot.display_id].sort(),
        );
      },
    );

    await check(
      'a Deprovision job answers deprovision and its reason',
      async () => {
        await reset();
        const reason = 'DEPROVISION_REASON_SAME_MODEL_REPLACEMENT';
        const job = await writeJob({
          requestedBy: auditor,
          action: 'deprovision',
          reason,
        });
        assert.match(job.display_id, /^STS-/);
        const detail = await jobs.detail(
          auditorSession,
          customer,
          job.display_id,
        );
        assert.equal(detail.action, 'deprovision-devices');
        assert.equal(detail.statusAction, 'deprovision');
        assert.equal(detail.commandType, null);
        assert.equal(detail.deprovisionReason, reason);
        const page = await jobs.operations(
          auditorSession,
          customer,
          job.display_id,
          false,
          undefined,
          100,
        );
        assert.deepEqual(
          page.operations.map((operation) => operation.operation),
          ['deprovision'],
        );
        assert.equal(page.operations[0].requestedValue, 'DEPROVISIONED');
        const listed = await jobs.list(
          auditorSession,
          customer,
          { action: ['deprovision-devices'] },
          undefined,
          100,
        );
        assert.deepEqual(
          listed.jobs.map((entry) => entry.displayId),
          [job.display_id],
        );
      },
    );

    await check(
      'the activity badge follows a job that starts and finishes',
      async () => {
        await reset();
        const job = await header({
          requestedBy: auditor,
          status: 'queued',
          targetCount: 4,
          createdAt: new Date().toISOString(),
        });
        let activity = await jobs.activity(auditorSession, customer);
        assert.equal(activity.running.count, 0);
        assert.equal(activity.waiting.count, 1);
        await admin("UPDATE cc.jobs SET status='running' WHERE job_id=$1", [
          job.job_id,
        ]);
        activity = await jobs.activity(auditorSession, customer);
        assert.equal(activity.running.count, 1);
        assert.equal(activity.waiting.count, 0);
        await admin(
          "UPDATE cc.jobs SET status='failed',failure='quota',finished_at=clock_timestamp() WHERE job_id=$1",
          [job.job_id],
        );
        activity = await jobs.activity(auditorSession, customer);
        assert.equal(activity.running.count, 0);
        assert.equal(activity.recent.count, 1);
        assert.equal(activity.attention, true);
      },
    );

    await check(
      'the activity sections cap at 50 running, 50 waiting, and 10 recent rows',
      async () => {
        await reset();
        await admin(
          `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,requested_by,generation,
          target_count,correlation_id,created_at,started_at)
        SELECT gen_random_uuid(),cc.job_display_id('REF',nextval('cc.job_number_ref')),$1,
          'inventory-refresh','devices','running',$2,$3,1,gen_random_uuid(),clock_timestamp(),clock_timestamp()
        FROM generate_series(1,51)`,
          [customer, auditor, generation],
        );
        await admin(
          `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,requested_by,generation,
          target_count,correlation_id,created_at)
        SELECT gen_random_uuid(),cc.job_display_id('REF',nextval('cc.job_number_ref')),$1,
          'inventory-refresh','devices','queued',$2,$3,1,gen_random_uuid(),clock_timestamp()
        FROM generate_series(1,51)`,
          [customer, auditor, generation],
        );
        await admin(
          `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,requested_by,generation,
          target_count,correlation_id,created_at,finished_at)
        SELECT gen_random_uuid(),cc.job_display_id('REF',nextval('cc.job_number_ref')),$1,
          'inventory-refresh','devices','failed',$2,$3,1,gen_random_uuid(),
          clock_timestamp()-interval '2 hours',clock_timestamp()-interval '1 hour'
        FROM generate_series(1,11)`,
          [customer, auditor, generation],
        );
        const activity = await jobs.activity(auditorSession, customer);
        assert.equal(activity.running.count, 51);
        assert.equal(activity.running.jobs.length, 50);
        assert.equal(activity.waiting.count, 51);
        assert.equal(activity.waiting.jobs.length, 50);
        assert.equal(activity.recent.count, 11);
        assert.equal(activity.recent.jobs.length, 10);
        assert.ok(activity.recent.nextExpiryAt);
      },
    );

    await check(
      'attention clears after seen, and the window expires from the oldest counted job',
      async () => {
        await reset();
        await admin(
          `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,requested_by,generation,
          target_count,correlation_id,created_at,finished_at)
        SELECT gen_random_uuid(),cc.job_display_id('REF',nextval('cc.job_number_ref')),$1,
          'inventory-refresh','devices','failed',$2,$3,1,gen_random_uuid(),
          clock_timestamp()-interval '2 hours',clock_timestamp()-interval '1 hour'
        FROM generate_series(1,2)`,
          [customer, auditor, generation],
        );
        const oldest = await adminRow(
          `SELECT finished_at + interval '24 hours' AS expiry,
          (SELECT min(finished_at) FROM cc.jobs WHERE customer_id=$1
            AND finished_at IS NOT NULL) AS first FROM cc.jobs
          WHERE customer_id=$1 AND finished_at IS NOT NULL ORDER BY finished_at LIMIT 1`,
          [customer],
        );
        let activity = await jobs.activity(auditorSession, customer);
        assert.equal(activity.attention, true);
        assert.equal(activity.seenAt, null);
        assert.ok(
          Math.abs(
            Date.parse(activity.recent.nextExpiryAt) -
              (Date.parse(oldest.first) + 24 * 3_600_000),
          ) < 1000,
        );
        const seen = await jobs.seen(auditorSession);
        activity = await jobs.activity(auditorSession, customer);
        assert.equal(activity.attention, false);
        assert.equal(activity.seenAt, seen.seenAt);
        await reset();
        const empty = await jobs.activity(auditorSession, customer);
        assert.equal(empty.recent.count, 0);
        assert.equal(empty.recent.nextExpiryAt, null);
      },
    );

    await check(
      'each job read applies cc.job_visible: a devices:read caller sees only its own jobs',
      async () => {
        await reset();
        const finished = new Date().toISOString();
        const mine = await header({
          requestedBy: owner,
          status: 'completed',
          finishedAt: finished,
        });
        const other = await header({
          requestedBy: reader,
          status: 'completed',
          finishedAt: finished,
        });
        const page = await jobs.list(ownerSession, customer, {}, undefined, 10);
        assert.deepEqual(
          page.jobs.map((entry) => entry.jobId),
          [mine.job_id],
        );
        await assert.rejects(
          jobs.detail(ownerSession, customer, other.display_id),
          (error) => error.status === 404,
        );
        await assert.rejects(
          jobs.operations(
            ownerSession,
            customer,
            other.display_id,
            false,
            undefined,
            10,
          ),
          (error) => error.status === 404,
        );
        const activity = await jobs.activity(ownerSession, customer);
        assert.equal(activity.recent.count, 1);
        const requesters = await jobs.requesters(
          ownerSession,
          customer,
          '',
          20,
        );
        assert.deepEqual(
          requesters.requesters.map((entry) => entry.id),
          [owner],
        );
        const auditorPage = await jobs.list(
          auditorSession,
          customer,
          {},
          undefined,
          10,
        );
        assert.equal(auditorPage.jobs.length, 2);
        const platformPage = await jobs.list(
          session(platform, [
            { action: 'devices:read', scope: district() },
            { action: 'jobs:read', scope: { kind: 'platform' } },
          ]),
          customer,
          {},
          undefined,
          10,
        );
        assert.equal(platformPage.jobs.length, 2);
        const foreignPage = await jobs.list(
          session(foreign, [
            { action: 'devices:read', scope: district() },
            { action: 'jobs:read', scope: district('C-other') },
          ]),
          customer,
          {},
          undefined,
          10,
        );
        assert.equal(foreignPage.jobs.length, 0);
      },
    );

    await check(
      'the requesters answer lists each visible requester once, by prefix',
      async () => {
        await reset();
        await header({ requestedBy: auditor, status: 'completed' });
        await header({ requestedBy: auditor, status: 'completed' });
        const all = await jobs.requesters(auditorSession, customer, '', 20);
        assert.equal(
          all.requesters.filter((entry) => entry.id === auditor).length,
          1,
        );
        const none = await jobs.requesters(auditorSession, customer, 'zzz', 20);
        assert.deepEqual(none.requesters, []);
      },
    );

    await check(
      'the detail moves revision and Latest activity with each recorded change',
      async () => {
        await reset();
        const job = await writeJob({
          requestedBy: auditor,
          operations: 3,
          unknown: 2,
        });
        const first = await jobs.detail(
          auditorSession,
          customer,
          job.display_id,
        );
        assert.equal(first.revision, 1);
        const at = first.latestActivity.at;
        await admin(
          `UPDATE cc.device_update_operations SET status='succeeded',outcome_reason=NULL,verified_by='write-response',
          updated_at=clock_timestamp() WHERE job_id=$1 AND operation_number=1`,
          [job.job_id],
        );
        await admin(
          `UPDATE cc.jobs SET unknown=1,succeeded=2,revision=revision+1,changed_at=clock_timestamp() WHERE job_id=$1`,
          [job.job_id],
        );
        const second = await jobs.detail(
          auditorSession,
          customer,
          job.display_id,
        );
        assert.equal(second.revision, first.revision + 1);
        assert.ok(Date.parse(second.latestActivity.at) > Date.parse(at));
        assert.equal(second.latestActivity.unknown.count, 1);
        assert.equal(second.latestActivity.unknown.operations.length, 1);
      },
    );

    await check(
      'Latest activity names failures from the whole job, not the visible page',
      async () => {
        await reset();
        const job = await writeJob({
          requestedBy: auditor,
          operations: 300,
          failed: 0,
          unknown: 3,
        });
        await admin(
          `UPDATE cc.device_update_operations SET status='failed',outcome_reason='not-found',
          google_status=404,google_reason='notFound',updated_at=clock_timestamp()
        WHERE job_id=$1 AND operation_number IN (298,299,300)`,
          [job.job_id],
        );
        await admin(
          `UPDATE cc.jobs SET failed=5,unknown=3,succeeded=292,revision=revision+1,
          changed_at=clock_timestamp() WHERE job_id=$1`,
          [job.job_id],
        );
        const detail = await jobs.detail(
          auditorSession,
          customer,
          job.display_id,
        );
        assert.equal(detail.latestActivity.failed.count, 5);
        assert.equal(detail.latestActivity.failed.operations.length, 3);
        assert.equal(detail.latestActivity.unknown.operations.length, 3);
        for (const sample of [
          ...detail.latestActivity.failed.operations,
          ...detail.latestActivity.unknown.operations,
        ])
          assert.ok(sample.updatedAt);
        assert.ok(
          detail.latestActivity.failed.operations.some(
            (sample) => Number(sample.operationId.split('-').at(-1)) > 250,
          ),
          'A failed sample sits past the first operations page.',
        );
        const secondPage = await jobs.operations(
          auditorSession,
          customer,
          job.display_id,
          true,
          '100:0',
          100,
        );
        assert.ok(
          secondPage.operations.every((operation) =>
            ['failed', 'unknown'].includes(operation.outcome),
          ),
        );
        assert.equal(
          secondPage.operations.length,
          3,
          'The second page holds the failed operations beyond operation 100.',
        );
      },
    );

    await check(
      "the operations route follows the cursor it returned across one device's fields",
      async () => {
        await reset();
        const job = await writeJob({
          requestedBy: auditor,
          operations: 2,
          status: 'running',
        });
        // Two fields of operation 1 and one field of operation 2 (addendum section 2).
        await addFieldRow(
          job.job_id,
          1,
          'annotatedLocation',
          'Room 1',
          'Room 4',
        );
        await addFieldRow(job.job_id, 1, 'annotatedUser', null, 'Ada Lovelace');
        await addFieldRow(job.job_id, 2, 'notes', null, 'Front desk');
        const controller = new JobsController(
          jobsService,
          streamAuth,
          {},
          routeSwitch,
        );
        const request = {
          session: auditorSession,
          correlationId: randomUUID(),
        };
        const first = await controller.operations(request, job.display_id, {
          limit: '1',
        });
        assert.deepEqual(
          first.operations.map((operation) => operation.operationId),
          [`${job.display_id}-1-annotatedLocation`],
        );
        // The route answers a cursor within operation 1, and accepts it back. The position is
        // the contract order, so the second field of the operation sits at position 3.
        assert.equal(first.nextCursor, '1:1');
        const second = await controller.operations(request, job.display_id, {
          cursor: first.nextCursor,
          limit: '1',
        });
        assert.deepEqual(
          second.operations.map((operation) => operation.operationId),
          [`${job.display_id}-1-annotatedUser`],
        );
        assert.equal(second.nextCursor, '1:3');
        const third = await controller.operations(request, job.display_id, {
          cursor: second.nextCursor,
          limit: '1',
        });
        assert.deepEqual(
          third.operations.map((operation) => operation.operationId),
          [`${job.display_id}-2-notes`],
        );
        assert.equal(third.nextCursor, null);
      },
    );

    await check(
      'the operations route pages a status and a command job by a position-zero cursor',
      async () => {
        for (const action of ['disable', 'reboot']) {
          await reset();
          const job = await writeJob({
            requestedBy: auditor,
            action,
            operations: 2,
            status: 'running',
          });
          const controller = new JobsController(
            jobsService,
            streamAuth,
            {},
            routeSwitch,
          );
          const request = {
            session: auditorSession,
            correlationId: randomUUID(),
          };
          const first = await controller.operations(request, job.display_id, {
            limit: '1',
          });
          assert.deepEqual(
            first.operations.map((operation) => operation.operationId),
            [`${job.display_id}-1`],
          );
          assert.equal(first.nextCursor, '1:0');
          const second = await controller.operations(request, job.display_id, {
            cursor: first.nextCursor,
            limit: '1',
          });
          assert.deepEqual(
            second.operations.map((operation) => operation.operationId),
            [`${job.display_id}-2`],
          );
          assert.equal(second.nextCursor, null);
        }
      },
    );

    /**
     * The two job GET routes through the production Nest controller, router, and exception filter.
     * The integration target transpiles the API sources with esbuild, which does not emit decorator
     * metadata, so this harness supplies the constructor tokens that the production build emits.
     * Authentication is a synthetic session; this checks routing and storage, not sign-in.
     */
    const startJobRoutes = async () => {
      const common = (await import('@nestjs/common')).default;
      const core = (await import('@nestjs/core')).default;
      class OrchestrationServiceToken {}
      class ConfigurationServiceToken {}
      Reflect.defineMetadata(
        'design:paramtypes',
        [JobsService, AuthService, OrchestrationServiceToken, JobRouteSwitch],
        JobsController,
      );
      Reflect.defineMetadata(
        'design:paramtypes',
        [AuthService, core.Reflector, ConfigurationServiceToken],
        AuthGuard,
      );
      class JobRoutesModule {}
      common.Module({
        controllers: [JobsController],
        providers: [
          { provide: JobsService, useValue: jobsService },
          { provide: JobRouteSwitch, useValue: routeSwitch },
          {
            provide: AuthService,
            useValue: {
              authenticate: async () => auditorSession,
              recordDeniedRequest: async () => undefined,
            },
          },
          {
            provide: ConfigurationServiceToken,
            useValue: { auth: { publicOrigin: 'http://127.0.0.1' } },
          },
          { provide: OrchestrationServiceToken, useValue: {} },
          { provide: core.Reflector, useValue: new core.Reflector() },
        ],
      })(JobRoutesModule);
      const app = await core.NestFactory.create(JobRoutesModule, {
        logger: false,
      });
      app.use(securityHeaders);
      app.useGlobalFilters(new ApplicationExceptionFilter());
      await app.listen(0, '127.0.0.1');
      const { port } = app.getHttpServer().address();
      return {
        get: (path) => fetch(`http://127.0.0.1:${port}${path}`),
        close: () => app.close(),
      };
    };

    await check(
      'a no-answer write settles null through the runtime writer and both job GET routes answer 200',
      async () => {
        await reset();
        const attempt = randomUUID();
        const token = randomUUID();
        const job = await writeJob({
          requestedBy: auditor,
          operations: 2,
          status: 'running',
        });
        // The state that a batch claim produces: the two operations dispatched under one live batch.
        await admin(
          `UPDATE cc.device_update_operations SET status='dispatched',attempt_id=$2,updated_at=clock_timestamp()
            WHERE job_id=$1`,
          [job.job_id, attempt],
        );
        for (const operationNumber of [1, 2]) {
          await addFieldRow(
            job.job_id,
            operationNumber,
            'annotatedUser',
            null,
            'Ada Lovelace',
          );
          await addFieldRow(
            job.job_id,
            operationNumber,
            'notes',
            null,
            'Front desk',
          );
        }
        await admin(
          `INSERT INTO cc.device_update_batches(job_id,batch,attempt_id,execution_id,lease_expires_at,claimed_at)
          VALUES($1,0,$2,'integration-check',clock_timestamp()+interval '180 seconds',clock_timestamp())`,
          [job.job_id, attempt],
        );
        await admin(
          'UPDATE cc.device_update_jobs SET dispatch_token=$2 WHERE job_id=$1',
          [job.job_id, token],
        );
        // A Google call that never answered. The worker now sends null, and an older worker sent the
        // transport zero. The writer stores null for both (fix D1), so both routes stay readable.
        const [settled] = await statement(
          'SELECT cc.settle_device_update_operations($1,$2,$3,$4,$5,$6,$7) AS result',
          [
            customer,
            job.job_id,
            token,
            attempt,
            'write',
            JSON.stringify([
              {
                operationNumber: 1,
                outcome: 'unknown',
                outcomeReason: 'ambiguous',
                googleStatus: null,
              },
              {
                operationNumber: 2,
                outcome: 'unknown',
                outcomeReason: 'ambiguous',
                googleStatus: 0,
              },
            ]),
            new Date().toISOString(),
          ],
        );
        assert.equal(settled.result.outcome, 'settled');
        assert.deepEqual(
          settled.result.settled.map((one) => one.status),
          ['unknown', 'unknown'],
        );
        await statement(
          'SELECT cc.release_device_update_batch($1,$2,$3,$4,$5) AS result',
          [customer, job.job_id, token, 0, attempt],
        );
        const [finished] = await statement(
          'SELECT cc.finish_device_update_job($1,$2,$3,$4) AS result',
          [customer, job.job_id, token, null],
        );
        assert.equal(finished.result.status, 'needs-review');
        const routes = await startJobRoutes();
        try {
          const detailAnswer = await routes.get(`/api/jobs/${job.display_id}`);
          assert.equal(detailAnswer.status, 200);
          const detail = await detailAnswer.json();
          assert.equal(detail.status, 'needs-review');
          assert.equal(detail.latestActivity.unknown.count, 2);
          const pageAnswer = await routes.get(
            `/api/jobs/${job.display_id}/operations?limit=1000`,
          );
          assert.equal(pageAnswer.status, 200);
          const page = await pageAnswer.json();
          assert.deepEqual(
            page.operations.map((operation) => operation.operationId),
            [
              `${job.display_id}-1-annotatedUser`,
              `${job.display_id}-1-notes`,
              `${job.display_id}-2-annotatedUser`,
              `${job.display_id}-2-notes`,
            ],
            'Both fields of both devices answer one row each.',
          );
          for (const operation of page.operations) {
            assert.equal(operation.outcome, 'unknown');
            assert.equal(operation.outcomeReason, 'ambiguous');
            assert.equal(operation.googleStatus, null);
          }
        } finally {
          await routes.close();
        }
        const stored = await admin(
          `SELECT operation_number,google_status FROM cc.device_update_operations
            WHERE job_id=$1 ORDER BY operation_number`,
          [job.job_id],
        );
        assert.deepEqual(
          stored.map((one) => one.google_status),
          [null, null],
          'A stored no-answer status is null.',
        );
      },
    );

    await check(
      'J4 the value result route pages both views from ordinal zero with stable totals',
      async () => {
        await reset();
        const previewId = randomUUID();
        await admin(
          `INSERT INTO cc.user_attribute_previews(preview_id,customer_id,created_by,permission_version,
            generation,source,selection,selected,eligible,unchanged,conflicts,attribute_changes,
            prepared_at,expires_at)
           VALUES($1,$2,$3,1,$4,'selection','{"grid":"users","tab":"custom"}'::jsonb,2,2,0,0,4,
             clock_timestamp(),clock_timestamp()+interval '15 minutes')`,
          [previewId, customer, auditor, generation],
        );
        const valueUsers = ['j4-value-a', 'j4-value-b'];
        for (const [ordinal, userId] of valueUsers.entries()) {
          await admin(
            `INSERT INTO cc.users(customer_id,user_id,primary_email,org_unit_path,suspended,archived,
              two_step_enrolled,custom_schemas,last_entity_sync,full_name)
             VALUES($1,$2,$3,'/Students',false,false,false,'{}'::jsonb,
               clock_timestamp()-interval '1 hour',$4)
             ON CONFLICT(customer_id,user_id) DO UPDATE SET full_name=EXCLUDED.full_name,removed_at=NULL`,
            [
              customer,
              userId,
              `${userId}@example.org`,
              ordinal === 0 ? 'Ada Value' : 'Sam Value',
            ],
          );
          await admin(
            `INSERT INTO cc.user_attribute_preview_targets(preview_id,ordinal,user_id,primary_email,
              disposition,observed_at,outcome,failure,google_reason)
             VALUES($1,$2,$3,$4,'eligible',clock_timestamp(),$5,$6,$7)`,
            [
              previewId,
              ordinal,
              userId,
              `${userId}@example.org`,
              ordinal === 1 ? 'failed' : 'succeeded',
              ordinal === 1 ? 'not-found' : null,
              ordinal === 1 ? 'notFound' : null,
            ],
          );
          for (const [fieldName, current, requested] of [
            ['Grade', 5, 6],
            ['Homeroom', 'B11', 'B12'],
          ])
            await admin(
              `INSERT INTO cc.user_attribute_target_values(preview_id,ordinal,schema_name,field_name,
                current_value,requested_value,disposition)
               VALUES($1,$2,'ReviewInfo',$3,$4::jsonb,$5::jsonb,'eligible')`,
              [
                previewId,
                ordinal,
                fieldName,
                JSON.stringify(current),
                JSON.stringify(requested),
              ],
            );
        }
        const jobId = randomUUID();
        const displayId = (
          await adminRow(
            `SELECT cc.job_display_id('UAT',nextval('cc.job_number_uat')) AS display_id`,
          )
        ).display_id;
        await admin(
          `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,
            requested_by,generation,target_count,correlation_id,succeeded,failed,finished_at)
           VALUES($1,$2,$3,'user-attribute-update','devices','user','completed',$4,$5,2,$6,1,1,
             clock_timestamp())`,
          [jobId, displayId, customer, auditor, generation, randomUUID()],
        );
        await admin(
          `INSERT INTO cc.user_attribute_update_jobs(job_id,preview_id,confirmed_by,
            confirmer_permission_version) VALUES($1,$2,$3,1)`,
          [jobId, previewId, auditor],
        );

        const routes = await startJobRoutes();
        try {
          // The All view follows its own cursor from the first page to the last. The first two
          // cursors end inside the first user's ordinal zero, and every page repeats both totals.
          const seen = [];
          const cursors = [];
          let path = `/api/jobs/${displayId}/attribute-rows?limit=1`;
          for (let page = 0; page < 5; page += 1) {
            const answer = await routes.get(path);
            const payload = await answer.text();
            assert.equal(answer.status, 200, payload);
            const body = JSON.parse(payload);
            assert.deepEqual(body.totals, { all: 4, failed: 2 }, path);
            for (const row of body.rows)
              seen.push([
                row.operation,
                row.userId,
                row.attribute,
                row.outcome,
                row.failureText,
              ]);
            if (body.nextCursor === null) break;
            cursors.push(body.nextCursor);
            path = `/api/jobs/${displayId}/attribute-rows?limit=1&cursor=${encodeURIComponent(body.nextCursor)}`;
          }
          assert.deepEqual(seen, [
            [1, 'j4-value-a', 'attr:ReviewInfo.Grade', 'succeeded', null],
            [1, 'j4-value-a', 'attr:ReviewInfo.Homeroom', 'succeeded', null],
            [
              2,
              'j4-value-b',
              'attr:ReviewInfo.Grade',
              'failed',
              'Google could not find this user.',
            ],
            [
              2,
              'j4-value-b',
              'attr:ReviewInfo.Homeroom',
              'failed',
              'Google could not find this user.',
            ],
          ]);
          assert.deepEqual(cursors, [
            '0:ReviewInfo.Grade',
            '0:ReviewInfo.Homeroom',
            '1:ReviewInfo.Grade',
          ]);

          // The Failed view keeps the same totals and pages its two rows.
          const failedSeen = [];
          let failedPath = `/api/jobs/${displayId}/attribute-rows?view=failed&limit=1`;
          for (let page = 0; page < 3; page += 1) {
            const answer = await routes.get(failedPath);
            const payload = await answer.text();
            assert.equal(answer.status, 200, payload);
            const body = JSON.parse(payload);
            assert.deepEqual(body.totals, { all: 4, failed: 2 });
            failedSeen.push(
              ...body.rows.map((row) => [
                row.userId,
                row.attribute,
                row.outcome,
              ]),
            );
            if (body.nextCursor === null) break;
            failedPath = `/api/jobs/${displayId}/attribute-rows?view=failed&limit=1&cursor=${encodeURIComponent(body.nextCursor)}`;
          }
          assert.deepEqual(failedSeen, [
            ['j4-value-b', 'attr:ReviewInfo.Grade', 'failed'],
            ['j4-value-b', 'attr:ReviewInfo.Homeroom', 'failed'],
          ]);

          // An ordinal-zero cursor is a valid continuation, not an operation number.
          const zero = await routes.get(
            `/api/jobs/${displayId}/attribute-rows?limit=1&cursor=0%3AReviewInfo.Grade`,
          );
          const zeroPayload = await zero.text();
          assert.equal(zero.status, 200, zeroPayload);
          assert.deepEqual(
            JSON.parse(zeroPayload).rows.map((row) => row.attribute),
            ['attr:ReviewInfo.Homeroom'],
          );
        } finally {
          await routes.close();
        }
      },
    );

    await check(
      'J4 a maximum category edit with a rename pages through the detail route',
      async () => {
        await reset();
        const changes = Array.from({ length: 200 }, (_, index) =>
          index < 100
            ? {
                change: 'removed',
                fieldId: `fld-j4-bulk-${index}`,
                fieldName: `Field${index}`,
                displayName: `Field ${index}`,
                properties: [],
                holders: 0,
              }
            : {
                change: 'added',
                fieldName: `Field${index}`,
                displayName: `Field ${index}`,
                properties: [],
              },
        );
        const planId = randomUUID();
        await admin(
          `INSERT INTO cc.user_category_plans(plan_id,customer_id,created_by,permission_version,
            generation,action,schema_id,schema_name,base_etag,body,changes,limits,phrase,digest,
            expires_at,previous_display_name,change_field_types)
           VALUES($1,$2,$3,1,$4,'edit-category','schema-j4-bulk','J4Bulk','etag-j4-bulk',
             $5::jsonb,$6::jsonb,'{}','Field0',$7,clock_timestamp()+interval '15 minutes',
             'J4 bulk old',$8::jsonb)`,
          [
            planId,
            customer,
            auditor,
            generation,
            JSON.stringify({
              schemaName: 'J4Bulk',
              displayName: 'J4 bulk new',
              fields: [],
            }),
            JSON.stringify(changes),
            'd'.repeat(64),
            JSON.stringify(
              changes.map((change) => ({
                fieldName: change.fieldName,
                fieldType: 'STRING',
              })),
            ),
          ],
        );
        const jobId = randomUUID();
        const displayId = (
          await adminRow(
            `SELECT cc.job_display_id('CAT',nextval('cc.job_number_cat')) AS display_id`,
          )
        ).display_id;
        await admin(
          `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,
            requested_by,generation,target_count,correlation_id,succeeded,finished_at)
           VALUES($1,$2,$3,'user-schema-change','devices','user','completed',$4,$5,1,$6,1,
             clock_timestamp())`,
          [jobId, displayId, customer, auditor, generation, randomUUID()],
        );
        await admin(
          `INSERT INTO cc.user_schema_change_jobs(job_id,plan_id,confirmed_by,
            confirmer_permission_version) VALUES($1,$2,$3,1)`,
          [jobId, planId, auditor],
        );

        const routes = await startJobRoutes();
        try {
          const first = await routes.get(`/api/jobs/${displayId}`);
          const firstPayload = await first.text();
          assert.equal(first.status, 200, firstPayload);
          const one = JSON.parse(firstPayload);
          assert.equal(one.action, 'edit-category');
          assert.deepEqual(one.category.scopeName, 'J4 bulk new');
          assert.equal(one.category.previousName, 'J4 bulk old');
          assert.equal(one.category.total, 201);
          assert.equal(one.category.rows.length, 100);
          assert.equal(one.category.rows[0].change, 'rename');
          assert.equal(one.category.nextCursor, '99');

          const big = await routes.get(`/api/jobs/${displayId}?limit=200`);
          const bigPayload = await big.text();
          assert.equal(big.status, 200, bigPayload);
          const two = JSON.parse(bigPayload);
          assert.equal(two.category.rows.length, 200);
          assert.equal(two.category.total, 201);
          assert.equal(two.category.nextCursor, '199');

          const last = await routes.get(
            `/api/jobs/${displayId}?limit=200&cursor=199`,
          );
          const lastPayload = await last.text();
          assert.equal(last.status, 200, lastPayload);
          const three = JSON.parse(lastPayload);
          assert.equal(three.category.rows.length, 1);
          assert.equal(three.category.rows[0].displayName, 'Field 199');
          assert.equal(three.category.nextCursor, null);

          const filtered = await routes.get(
            '/api/jobs?action=edit-category&limit=50',
          );
          const filteredPayload = await filtered.text();
          assert.equal(filtered.status, 200, filteredPayload);
          assert.ok(
            JSON.parse(filteredPayload).jobs.some(
              (job) => job.displayId === displayId,
            ),
          );
        } finally {
          await routes.close();
        }
      },
    );

    await check(
      'J4 a stored same-name replacement reads each info type in the detail',
      async () => {
        await reset();
        const planManager = await principal(`j4-schema-${randomUUID()}`, [
          ['users:schema-manage', district()],
        ]);
        const schemaId = `j4-swap-${randomUUID()}`;
        const schemaName = `J4Swap${randomUUID().replace(/-/g, '').slice(0, 8)}`;
        await admin(
          `INSERT INTO cc.user_attribute_categories(customer_id,schema_id,schema_name,display_name,
            etag,fields,read_at)
           VALUES($1,$2,$3,'J4 swap','etag-j4-swap',$4,clock_timestamp())`,
          [
            customer,
            schemaId,
            schemaName,
            JSON.stringify([
              {
                fieldId: 'fld-j4-swap',
                fieldName: 'Example',
                displayName: 'Example',
                fieldType: 'STRING',
                multiValued: false,
                indexed: true,
                readAccessType: 'ADMINS_AND_SELF',
                numericIndexingSpec: null,
              },
            ]),
          ],
        );
        // The real plan store computes the types, so the read proves the stored shape.
        const [planned] = await statement(
          `SELECT cc.create_user_category_plan($1,1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) AS result`,
          [
            planManager,
            customer,
            generation,
            'edit-category',
            schemaId,
            'etag-j4-swap',
            schemaName,
            'J4 swap',
            JSON.stringify({
              schemaName,
              displayName: 'J4 swap',
              fields: [
                {
                  fieldId: null,
                  fieldName: 'Example',
                  displayName: 'Example',
                  fieldType: 'BOOL',
                  multiValued: false,
                  indexed: true,
                  readAccessType: 'ADMINS_AND_SELF',
                  numericIndexingSpec: null,
                },
              ],
            }),
            JSON.stringify([
              {
                change: 'removed',
                fieldId: 'fld-j4-swap',
                fieldName: 'Example',
                displayName: 'Example',
                properties: [],
                holders: 2,
              },
              {
                change: 'added',
                fieldName: 'Example',
                displayName: 'Example',
                properties: [],
                holders: null,
              },
            ]),
            'Example',
            'e'.repeat(64),
            15,
          ],
        );
        const plan = planned.result;
        assert.equal(plan.outcome, 'created', JSON.stringify(plan));
        const jobId = randomUUID();
        const displayId = (
          await adminRow(
            `SELECT cc.job_display_id('CAT',nextval('cc.job_number_cat')) AS display_id`,
          )
        ).display_id;
        await admin(
          `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,
            requested_by,generation,target_count,correlation_id,succeeded,finished_at)
           VALUES($1,$2,$3,'user-schema-change','devices','user','completed',$4,$5,1,$6,1,
             clock_timestamp())`,
          [jobId, displayId, customer, auditor, generation, randomUUID()],
        );
        await admin(
          `INSERT INTO cc.user_schema_change_jobs(job_id,plan_id,confirmed_by,
            confirmer_permission_version) VALUES($1,$2,$3,1)`,
          [jobId, plan.plan.planId, auditor],
        );

        const routes = await startJobRoutes();
        try {
          const answer = await routes.get(`/api/jobs/${displayId}`);
          const payload = await answer.text();
          assert.equal(answer.status, 200, payload);
          const detail = JSON.parse(payload);
          assert.deepEqual(
            detail.category.rows.map((row) => [
              row.change,
              row.fieldType,
              row.holders,
            ]),
            [
              ['removed', 'STRING', 2],
              ['added', 'BOOL', null],
            ],
          );
        } finally {
          await routes.close();
        }
        await admin(
          'DELETE FROM cc.user_attribute_categories WHERE customer_id=$1 AND schema_id=$2',
          [customer, schemaId],
        );
      },
    );

    await check(
      'the attention page selects failed, unknown, and expired operations in number order',
      async () => {
        await reset();
        // A command job suits the expired status (design section 4 step 9).
        const job = await writeJob({
          requestedBy: auditor,
          action: 'reboot',
          operations: 6,
          failed: 0,
          unknown: 0,
          status: 'needs-review',
        });
        await admin(
          `UPDATE cc.device_update_operations SET status='failed',outcome_reason='not-found',
            google_status=404,google_reason='notFound',updated_at=clock_timestamp()
          WHERE job_id=$1 AND operation_number=2`,
          [job.job_id],
        );
        await admin(
          `UPDATE cc.device_update_operations SET status='unknown',outcome_reason='ambiguous',
            updated_at=clock_timestamp()
          WHERE job_id=$1 AND operation_number=3`,
          [job.job_id],
        );
        await admin(
          `UPDATE cc.device_update_operations SET status='expired',outcome_reason='not-observed',
            command_id='4100000001',updated_at=clock_timestamp()
          WHERE job_id=$1 AND operation_number=4`,
          [job.job_id],
        );
        await admin(
          `UPDATE cc.device_update_operations SET status='issued',outcome_reason=NULL,
            command_id='4100000002',command_state='sent',poll_after=clock_timestamp(),
            poll_deadline_at=clock_timestamp()+interval '1 hour',updated_at=clock_timestamp()
          WHERE job_id=$1 AND operation_number=5`,
          [job.job_id],
        );
        await admin(
          `UPDATE cc.device_update_operations SET status='skipped',
            outcome_reason='permission-withdrawn',updated_at=clock_timestamp()
          WHERE job_id=$1 AND operation_number=6`,
          [job.job_id],
        );
        await admin(
          `UPDATE cc.jobs SET succeeded=1,failed=1,unknown=1,skipped=1,expired=1,
            revision=revision+1,changed_at=clock_timestamp() WHERE job_id=$1`,
          [job.job_id],
        );
        const numbers = (page) =>
          page.operations.map((operation) =>
            Number(operation.operationId.split('-').at(-1)),
          );
        // The matching operations span two pages: failed, unknown, then expired.
        const first = await jobs.operations(
          auditorSession,
          customer,
          job.display_id,
          true,
          undefined,
          2,
        );
        assert.deepEqual(numbers(first), [2, 3]);
        assert.deepEqual(
          first.operations.map((operation) => operation.outcome),
          ['failed', 'unknown'],
        );
        assert.equal(first.nextCursor, '3:0');
        const second = await jobs.operations(
          auditorSession,
          customer,
          job.display_id,
          true,
          first.nextCursor,
          2,
        );
        assert.deepEqual(numbers(second), [4]);
        assert.deepEqual(
          second.operations.map((operation) => operation.outcome),
          ['expired'],
        );
        assert.equal(second.nextCursor, null);
        const all = await jobs.operations(
          auditorSession,
          customer,
          job.display_id,
          false,
          undefined,
          10,
        );
        assert.deepEqual(numbers(all), [1, 2, 3, 4, 5, 6]);
        assert.equal(all.nextCursor, null);
      },
    );

    await check(
      'a refresh job returns empty Latest activity samples',
      async () => {
        await reset();
        const refreshId = randomUUID();
        await statement(
          'SELECT cc.create_entity_sync_job($1,$2,$3,$4,$5,$6,$7,$8)',
          [
            owner,
            1,
            customer,
            'device',
            JSON.stringify(['d1']),
            100,
            refreshId,
            randomUUID(),
          ],
        );
        const job = await adminRow('SELECT * FROM cc.jobs WHERE job_id=$1', [
          refreshId,
        ]);
        const detail = await jobs.detail(
          auditorSession,
          customer,
          job.display_id,
        );
        assert.deepEqual(detail.latestActivity.failed.operations, []);
        assert.deepEqual(detail.latestActivity.unknown.operations, []);
        assert.equal(detail.latestActivity.at, job.changed_at.toISOString());
      },
    );

    await check(
      'the list keyset keeps database microseconds and equal created times',
      async () => {
        await reset();
        const late = await header({
          requestedBy: auditor,
          status: 'completed',
          createdAt: '2026-10-06T12:00:00.123900Z',
        });
        const middle = await header({
          requestedBy: auditor,
          status: 'completed',
          createdAt: '2026-10-06T12:00:00.123800Z',
        });
        const early = await header({
          requestedBy: auditor,
          status: 'completed',
          createdAt: '2026-10-06T12:00:00.122000Z',
        });
        const seen = [];
        let cursor;
        for (let pageNumber = 0; pageNumber < 4; pageNumber += 1) {
          const page = await jobs.list(auditorSession, customer, {}, cursor, 1);
          assert.equal(page.matching, 3);
          seen.push(...page.jobs.map((entry) => entry.displayId));
          cursor = page.nextCursor ?? undefined;
          if (!cursor) break;
        }
        assert.deepEqual(seen, [
          late.display_id,
          middle.display_id,
          early.display_id,
        ]);

        await reset();
        const first = await header({
          requestedBy: auditor,
          status: 'completed',
          createdAt: '2026-10-06T12:00:00.123900Z',
        });
        const second = await header({
          requestedBy: auditor,
          status: 'completed',
          createdAt: '2026-10-06T12:00:00.123900Z',
        });
        const firstPage = await jobs.list(
          auditorSession,
          customer,
          {},
          undefined,
          1,
        );
        assert.equal(firstPage.jobs.length, 1);
        assert.ok(firstPage.nextCursor);
        const secondPage = await jobs.list(
          auditorSession,
          customer,
          {},
          firstPage.nextCursor,
          1,
        );
        assert.equal(secondPage.jobs.length, 1);
        assert.equal(secondPage.nextCursor, null);
        assert.deepEqual(
          [firstPage.jobs[0].displayId, secondPage.jobs[0].displayId].sort(),
          [first.display_id, second.display_id].sort(),
        );
      },
    );

    await check(
      'attention compares the stored seen time at database precision',
      async () => {
        await reset();
        await header({
          requestedBy: auditor,
          status: 'failed',
          failure: 'quota',
          createdAt: '2026-10-06T12:00:00.000000Z',
          finishedAt: '2026-10-06T12:00:00.123800Z',
        });
        await admin(
          `INSERT INTO cc.job_activity_seen(principal_id,seen_at)
          VALUES($1,'2026-10-06T12:00:00.123900Z')`,
          [auditor],
        );
        const activity = await jobs.activity(auditorSession, customer);
        assert.equal(
          activity.attention,
          false,
          'A job finished before the stored seen time needs no attention.',
        );
        assert.equal(
          activity.seenAt,
          '2026-10-06T12:00:00.123Z',
          'The wire answer rounds the stored time.',
        );
      },
    );

    await startStreams();

    await check(
      'the one stream sends only job-changed events of visible jobs',
      async () => {
        await reset();
        // One job runs at a time per customer, so the two jobs wait in the queue.
        const mine = await header({ requestedBy: owner, status: 'queued' });
        const theirs = await header({ requestedBy: reader, status: 'queued' });
        const readGrant = { action: 'devices:read', scope: district() };
        const jobsGrant = { action: 'jobs:read', scope: district() };
        const ownerStream = await openStream(owner, [readGrant]);
        const auditorStream = await openStream(auditor, [readGrant, jobsGrant]);
        // jobs:read alone opens the stream, without devices:read.
        const jobsOnlyStream = await openStream(jobReader, [jobsGrant]);
        const jobFrame = (row, revision = 2) => ({
          type: 'job-changed',
          jobId: row.job_id,
          displayId: row.display_id,
          revision,
          requestedBy: row.requested_by,
        });
        try {
          await publish(jobEventsChannel(customer), jobFrame(mine));
          await publish(jobEventsChannel(customer), jobFrame(theirs));
          // None of these may reach the one stream.
          await publish(jobEventsChannel(customer), {
            type: 'entity-batch',
            jobId: mine.job_id,
            entityType: 'device',
            batch: 0,
            batchCount: 1,
            deviceIds: ['device-1'],
            removedIds: [],
          });
          await publish(entityEventsChannel(customer), jobFrame(mine));
          await publish(jobEventsChannel('C-other'), jobFrame(mine));
          await until(
            () =>
              streamFrames(ownerStream.sink).length >= 1 &&
              streamFrames(auditorStream.sink).length >= 2 &&
              streamFrames(jobsOnlyStream.sink).length >= 2,
          );
          await sleep(300);
          const ownerFrames = streamFrames(ownerStream.sink);
          const auditorFrames = streamFrames(auditorStream.sink);
          const jobsOnlyFrames = streamFrames(jobsOnlyStream.sink);
          assert.deepEqual(
            ownerFrames.map((frame) => frame.data.jobId),
            [mine.job_id],
            'A requester sees its own job only.',
          );
          assert.deepEqual(
            auditorFrames.map((frame) => frame.data.jobId).sort(),
            [mine.job_id, theirs.job_id].sort(),
            'A jobs:read holder sees every job of the customer.',
          );
          assert.deepEqual(
            jobsOnlyFrames.map((frame) => frame.data.jobId).sort(),
            [mine.job_id, theirs.job_id].sort(),
            'The stream opened with jobs:read alone.',
          );
          for (const frame of [
            ...ownerFrames,
            ...auditorFrames,
            ...jobsOnlyFrames,
          ])
            assert.equal(frame.name, 'job-changed');
        } finally {
          ownerStream.sink.disconnect();
          auditorStream.sink.disconnect();
          jobsOnlyStream.sink.disconnect();
        }
      },
    );

    await check(
      'the one stream answers 503 when the subscription is unavailable',
      async () => {
        const sink = sseSink();
        const unavailable = new EventFanout(async () => {
          throw new Error('redis down');
        });
        const controller = new EventsController(
          jobsService,
          devicesService,
          usersService,
          streamAuth,
          { fanout: unavailable },
          streamConfiguration,
        );
        await assert.rejects(
          controller.events(
            {
              session: jobReaderSession,
              headers: { cookie: 'cc-b4-unavailable' },
              correlationId: randomUUID(),
            },
            sink,
          ),
          (error) => error.getStatus?.() === 503,
          'The stream answers 503.',
        );
        assert.deepEqual(sink.chunks, []);
      },
    );

    await check(
      'the one stream closes at the next ping when read access is revoked',
      async () => {
        await reset();
        await header({ requestedBy: owner, status: 'running' });
        const readGrant = { action: 'devices:read', scope: district() };
        const jobsGrant = { action: 'jobs:read', scope: district() };
        const everyJobStream = await openStream(auditor, [
          readGrant,
          jobsGrant,
        ]);
        const jobsOnlyStream = await openStream(jobReader, [jobsGrant]);
        try {
          await admin(
            "DELETE FROM cc.application_grants WHERE principal_id=$1 AND action='jobs:read'",
            [auditor],
          );
          liveSessions.set(
            everyJobStream.cookie,
            session(auditor, [readGrant]),
          );
          await admin(
            "DELETE FROM cc.application_grants WHERE principal_id=$1 AND action='jobs:read'",
            [jobReader],
          );
          liveSessions.set(jobsOnlyStream.cookie, session(jobReader, []));
          await until(
            () => everyJobStream.sink.ended && jobsOnlyStream.sink.ended,
            30_000,
          );
          assert.equal(
            everyJobStream.sink.ended,
            true,
            'A changed visibility closes the stream.',
          );
          assert.equal(
            jobsOnlyStream.sink.ended,
            true,
            'A removed read action closes the stream.',
          );
        } finally {
          everyJobStream.sink.disconnect();
          jobsOnlyStream.sink.disconnect();
        }
      },
    );

    await check(
      'the one stream gives A, B, and C their own columns and every device ID',
      async () => {
        await reset();
        const readGrant = { action: 'devices:read', scope: district() };
        const jobsGrant = { action: 'jobs:read', scope: district() };
        const a = await principal(`stream-a-${randomUUID()}`, [
          ['devices:read', district()],
        ]);
        const b = await principal(`stream-b-${randomUUID()}`, [
          ['devices:read', district()],
        ]);
        const c = await principal(`stream-c-${randomUUID()}`, [
          ['devices:read', district()],
          ['jobs:read', district()],
        ]);
        // Step 1 of section 2.1: B's Refresh all read the Directory and its telemetry read failed.
        await admin(
          `UPDATE cc.device_sync_state SET observed_at=clock_timestamp(),device_count=2,
          sync_id=NULL,sync_actor=NULL,sync_generation=NULL,sync_attempt=NULL,sync_expires_at=NULL,
          failure=NULL,failure_requested_by=NULL,
          telemetry_failure='quota',telemetry_failure_requested_by=$2 WHERE customer_id=$1`,
          [customer, b],
        );
        const aStream = await openStream(a, [readGrant]);
        const bStream = await openStream(b, [readGrant]);
        const cStream = await openStream(c, [readGrant, jobsGrant]);
        try {
          const stepOne = (
            await adminRow('SELECT cc.device_sync_projection($1) AS sync', [
              customer,
            ])
          ).sync;
          await publish(entityEventsChannel(customer), {
            type: 'full-sync',
            sync: stepOne,
          });
          await until(
            () =>
              streamFrames(aStream.sink).length >= 1 &&
              streamFrames(bStream.sink).length >= 1 &&
              streamFrames(cStream.sink).length >= 1,
          );
          const [aOne] = streamFrames(aStream.sink);
          const [bOne] = streamFrames(bStream.sink);
          const [cOne] = streamFrames(cStream.sink);
          assert.equal(aOne.data.sync.telemetryFailure, null);
          assert.equal(bOne.data.sync.telemetryFailure, 'quota');
          assert.equal(cOne.data.sync.telemetryFailure, 'quota');

          // Every readable device ID reaches every devices:read holder, without job identity.
          const job = await header({ requestedBy: b, status: 'running' });
          await publish(entityEventsChannel(customer), {
            type: 'entity-batch',
            jobId: job.job_id,
            entityType: 'device',
            batch: 0,
            batchCount: 1,
            deviceIds: ['device-alpha', 'device-beta'],
            removedIds: ['device-gone'],
          });
          await until(
            () =>
              streamFrames(aStream.sink).length >= 2 &&
              streamFrames(bStream.sink).length >= 2 &&
              streamFrames(cStream.sink).length >= 2,
          );
          const [, aBatch] = streamFrames(aStream.sink);
          assert.deepEqual(aBatch.data, {
            type: 'entity-batch',
            entityType: 'device',
            deviceIds: ['device-alpha', 'device-beta'],
            removedIds: ['device-gone'],
          });
          assert.deepEqual(Object.keys(aBatch.data).sort(), [
            'deviceIds',
            'entityType',
            'removedIds',
            'type',
          ]);

          // Step 3: A's Directory read fails. B keeps the telemetry failure it owns.
          await admin(
            `UPDATE cc.device_sync_state SET failure='network-failure',failure_requested_by=$2
            WHERE customer_id=$1`,
            [customer, a],
          );
          const stepThree = (
            await adminRow('SELECT cc.device_sync_projection($1) AS sync', [
              customer,
            ])
          ).sync;
          await publish(entityEventsChannel(customer), {
            type: 'full-sync',
            sync: stepThree,
          });
          await until(
            () =>
              streamFrames(aStream.sink).length >= 3 &&
              streamFrames(bStream.sink).length >= 3 &&
              streamFrames(cStream.sink).length >= 3,
          );
          const [, , aThree] = streamFrames(aStream.sink);
          const [, , bThree] = streamFrames(bStream.sink);
          const [, , cThree] = streamFrames(cStream.sink);
          assert.equal(aThree.data.sync.failure, 'network-failure');
          assert.equal(aThree.data.sync.telemetryFailure, null);
          assert.equal(bThree.data.sync.failure, null);
          assert.equal(bThree.data.sync.telemetryFailure, 'quota');
          assert.equal(cThree.data.sync.failure, 'network-failure');
          assert.equal(cThree.data.sync.telemetryFailure, 'quota');

          // The job failure of B reaches B and C, never A. This is DevicesService.jobFailure.
          await admin("UPDATE cc.jobs SET failure='quota' WHERE job_id=$1", [
            job.job_id,
          ]);
          await publish(entityEventsChannel(customer), {
            type: 'job-finished',
            job: {
              jobId: job.job_id,
              customerId: customer,
              entityType: 'device',
              batchCount: 1,
              completedBatches: 0,
              failedBatches: 1,
              failure: 'quota',
              createdAt: new Date(job.created_at).toISOString(),
              finishedAt: new Date().toISOString(),
            },
          });
          await until(
            () =>
              streamFrames(aStream.sink).length >= 4 &&
              streamFrames(bStream.sink).length >= 4 &&
              streamFrames(cStream.sink).length >= 4,
          );
          const [, , , aFinished] = streamFrames(aStream.sink);
          const [, , , bFinished] = streamFrames(bStream.sink);
          const [, , , cFinished] = streamFrames(cStream.sink);
          assert.equal(aFinished.data.failure, null);
          assert.equal(bFinished.data.failure, 'quota');
          assert.equal(cFinished.data.failure, 'quota');
          for (const frame of [aFinished, bFinished, cFinished])
            assert.deepEqual(Object.keys(frame.data).sort(), [
              'failure',
              'type',
            ]);

          // A job-finished event without a header row reads as a null failure.
          await publish(entityEventsChannel(customer), {
            type: 'job-finished',
            job: {
              jobId: randomUUID(),
              customerId: customer,
              entityType: 'device',
              batchCount: 1,
              completedBatches: 0,
              failedBatches: 1,
              failure: 'quota',
              createdAt: new Date().toISOString(),
              finishedAt: new Date().toISOString(),
            },
          });
          await until(
            () =>
              streamFrames(aStream.sink).length >= 5 &&
              streamFrames(bStream.sink).length >= 5,
          );
          assert.equal(
            streamFrames(aStream.sink)[4].data.failure,
            null,
            'A missing job row never carries a failure.',
          );
          assert.equal(streamFrames(bStream.sink)[4].data.failure, null);
        } finally {
          aStream.sink.disconnect();
          bStream.sink.disconnect();
          cStream.sink.disconnect();
        }
      },
    );

    await check(
      'a ping closes the one stream when jobs:read is revoked',
      async () => {
        await reset();
        const readGrant = { action: 'devices:read', scope: district() };
        const jobsGrant = { action: 'jobs:read', scope: district() };
        const c = await principal(`stream-r-${randomUUID()}`, [
          ['devices:read', district()],
          ['jobs:read', district()],
        ]);
        await admin(
          `UPDATE cc.device_sync_state SET observed_at=clock_timestamp(),device_count=0,
          sync_id=NULL,sync_actor=NULL,sync_generation=NULL,sync_attempt=NULL,sync_expires_at=NULL,
          failure=NULL,failure_requested_by=NULL,telemetry_failure=NULL,
          telemetry_failure_requested_by=NULL WHERE customer_id=$1`,
          [customer],
        );
        const stream = await openStream(c, [readGrant, jobsGrant]);
        try {
          await admin(
            "DELETE FROM cc.application_grants WHERE principal_id=$1 AND action='jobs:read'",
            [c],
          );
          liveSessions.set(stream.cookie, session(c, [readGrant]));
          await until(() => stream.sink.ended, 30_000);
          assert.equal(
            stream.sink.ended,
            true,
            'A changed visibility closes the Devices stream.',
          );
        } finally {
          stream.sink.disconnect();
        }
      },
    );
    await check(
      'a jobs:manage-only principal sees every job of the customer (S12)',
      async () => {
        const owner = await principal(`cancel-owner-${randomUUID()}`, [
          ['devices:read', district()],
          ['jobs:read', district()],
        ]);
        const manager = await principal(`cancel-manager-${randomUUID()}`, [
          ['jobs:manage', district()],
        ]);
        const job = await header({ requestedBy: owner, status: 'queued' });
        const visible = await statement(
          'SELECT cc.job_visible($1,$2,$3,$4) AS visible',
          [manager, 1, customer, owner],
        );
        assert.equal(visible[0].visible, true);
        const reader = await statement(
          'SELECT (cc.job_reader($1,$2)).customer_id AS customer',
          [manager, 1],
        );
        assert.equal(reader[0].customer, customer);
        const foreign = await principal(`cancel-foreign-${randomUUID()}`, [
          ['jobs:manage', district('C-other')],
        ]);
        assert.equal(
          (
            await statement('SELECT cc.job_visible($1,$2,$3,$4) AS visible', [
              foreign,
              1,
              customer,
              owner,
            ])
          )[0].visible,
          false,
        );
        await admin('DELETE FROM cc.jobs WHERE job_id=$1', [job.jobId]);
      },
    );
  } finally {
    await stopStreams().catch(() => undefined);
    await migrator
      .query('UPDATE cc.google_connection SET active=$1 WHERE customer_id=$2', [
        wasActive,
        customer,
      ])
      .catch(() => undefined);
    await reset().catch(() => undefined);
    for (const id of principals)
      await migrator
        .query('DELETE FROM cc.application_principals WHERE id=$1', [id])
        .catch(() => undefined);
  }
  // The caller prints the results and exits zero. A recorded failure must fail the target.
  if (failures.length)
    throw new Error(`Jobs API checks failed: ${failures.join(' | ')}`);
  return results;
}
