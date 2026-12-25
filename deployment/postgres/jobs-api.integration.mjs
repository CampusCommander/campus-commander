import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ForbiddenException } from '@nestjs/common';
// The production Nest classes read decorator metadata. The API build emits it; this target transpiles
// the sources with esbuild, which does not, so the harness supplies the tokens itself.
import 'reflect-metadata';
import { createClient } from 'redis';
import {
  ASSET_ACTIONS,
  entityEventsChannel,
  jobEventsChannel,
} from '@campus/application-contracts';
import { redisImage } from '../redis/runtime.mjs';
import { clearAccessRows } from './access-cleanup.mjs';
import { clearJobs } from './job-cleanup.mjs';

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
    { JobFileNotFoundError, batchPath, jobConfigPath, resultsPath },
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
    load('libs/job-files/src/index.ts'),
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
  const platformScope = () => ({ kind: 'platform' });
  const session = (id, grants) => ({
    identity: {
      id,
      displayName: String(id).slice(0, 8),
      permissions: ['identity:read'],
      permissionVersion: 1,
      grants,
      // Each asset grant of the fixture holds the equal coverage entry (S1 design EC2).
      assetCoverage: grants
        .filter((grant) => ASSET_ACTIONS.includes(grant.action))
        .map((grant) => ({ action: grant.action, coverage: 'all' })),
      preferences: { theme: 'system', navigationCollapsed: false },
    },
    expiresAt: '2026-10-06T13:00:00.000Z',
    csrfToken: 'a'.repeat(64),
  });
  const reset = async () => {
    await clearJobs(migrator, 'customer_id=$1', [customer]);
    await migrator.query(
      'DELETE FROM cc.job_activity_seen WHERE principal_id=ANY($1::uuid[])',
      [principals.length ? principals : [randomUUID()]],
    );
    await migrator.query(
      `UPDATE cc.device_sync_state SET telemetry_failure=NULL,
        telemetry_failure_requested_by=NULL WHERE customer_id=$1`,
      [customer],
    );
    await migrator.query(
      'INSERT INTO cc.device_sync_state(customer_id) VALUES($1) ON CONFLICT(customer_id) DO NOTHING',
      [customer],
    );
    await migrator.query(
      'INSERT INTO cc.user_sync_state(customer_id) VALUES($1) ON CONFLICT(customer_id) DO NOTHING',
      [customer],
    );
  };
  /** Insert one header. The display number comes from the 017 sequence. */
  const header = async ({
    kind = 'device-update',
    scope = 'devices',
    status = 'completed',
    type = null,
    action = null,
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
        target_count,succeeded,failed,unknown,skipped,failure,correlation_id,created_at,started_at,finished_at,
        type,workflow,config_path,action)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,
        COALESCE($16,clock_timestamp()),COALESCE($17,$16,clock_timestamp()),$18,
        $19,CASE WHEN $19::text IS NULL THEN NULL ELSE 'job_execution' END,$21,$20)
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
        type,
        action,
        type === null ? null : `${jobId}/jobConfig.json`,
      ],
    );
    return row;
  };
  const displaySequences = {
    'device-update': ['UPD', 'cc.job_number_upd'],
    'inventory-refresh': ['REF', 'cc.job_number_ref'],
    'device-command': ['CMD', 'cc.job_number_cmd'],
    'device-status': ['STS', 'cc.job_number_sts'],
    'device-import': ['IMP', 'cc.job_number_imp'],
    'device-import-apply': ['CHG', 'cc.job_number_chg'],
  };
  const nextDisplay = async (kind) =>
    (
      await adminRow(
        'SELECT cc.job_display_id($1,nextval($2::regclass)) AS id',
        displaySequences[kind],
      )
    ).id;
  /** One write job with its stored action. */
  const writeJob = async ({
    requestedBy,
    action = 'annotated-location',
    operations = 1,
    failed = 0,
    unknown = 0,
    status = 'completed',
    createdAt = null,
  }) => {
    const commandActions = ['reboot', 'wipe-users', 'powerwash'];
    const kind =
      action === 'annotated-location'
        ? 'device-update'
        : commandActions.includes(action)
          ? 'device-command'
          : 'device-status';
    const job = await header({
      kind,
      requestedBy,
      targetCount: operations,
      status,
      failed,
      unknown,
      succeeded: operations - failed - unknown,
      createdAt,
      action,
    });
    return job;
  };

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
    // The coverage rule of the two entity feeds (S1 design 3.4 item 1). It reads the identity
    // coverage alone, so the stand-in answers the entry that `cc.asset_coverage` produced.
    async authorizeCoverage(streamSession, action) {
      const entry = streamSession.identity.assetCoverage.find(
        (item) => item.action === action,
      );
      if (!entry) throw new ForbiddenException('forbidden');
      return entry.coverage;
    },
  };
  const jobsService = new JobsService({
    connection: { query: (text, values) => runtime.query(text, values) },
  });
  // Every fixture job of this suite runs on the retained reads of the jobs store.
  const unusedPipeline = async (route) => {
    throw new Error(`The ${route} route reached a removed read.`);
  };
  const routeSwitch = new JobRouteSwitch({
    jobs: jobsService,
    reads: {
      activity: () => unusedPipeline('activity'),
    },
  });
  const runtimeStore = () => ({
    connection: { query: (text, values) => runtime.query(text, values) },
    // The scoped read opens one transaction through `transaction(run)` (design 3.2).
    transaction: (run) =>
      run({ query: (text, values) => runtime.query(text, values) }),
  });
  const devicesService = new DevicesService(runtimeStore(), {}, {});
  // The users feed reads its sync state through the users service (design card K9).
  const usersService = new UsersService(runtimeStore(), {}, {}, streamAuth, {});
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
    ['devices:read', platformScope()],
  ]);
  const reader = await principal(`reader-${randomUUID()}`, [
    ['devices:read', platformScope()],
  ]);
  const auditor = await principal(`auditor-${randomUUID()}`, [
    ['devices:read', platformScope()],
    ['jobs:read', platformScope()],
  ]);
  const jobReader = await principal(`jobreader-${randomUUID()}`, [
    ['jobs:read', platformScope()],
  ]);
  const platform = await principal(`platform-${randomUUID()}`, [
    ['devices:read', platformScope()],
    ['jobs:read', { kind: 'platform' }],
  ]);
  const foreign = await principal(`foreign-${randomUUID()}`, [
    ['devices:read', platformScope()],
  ]);
  const disabled = await principal(
    `disabled-${randomUUID()}`,
    [['jobs:read', platformScope()]],
    false,
  );
  const ownerSession = session(owner, [
    { action: 'devices:read', scope: platformScope() },
  ]);
  const auditorSession = session(auditor, [
    { action: 'devices:read', scope: platformScope() },
    { action: 'jobs:read', scope: platformScope() },
  ]);
  const jobReaderSession = session(jobReader, [
    { action: 'jobs:read', scope: platformScope() },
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
        const first = await jobs.seen(jobReaderSession);
        assert.ok(first.seenAt);
        assert.equal(
          await jobs.visible(jobReaderSession, customer, job.job_id),
          true,
        );
        assert.equal(
          await jobs.visible(ownerSession, customer, job.job_id),
          false,
        );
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
          'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
          [
            owner,
            1,
            customer,
            refreshId,
            'deviceSync',
            'job_execution',
            2,
            null,
            randomUUID(),
            null,
            null,
          ],
        );
        const syncId = randomUUID();
        await statement(
          'SELECT cc.create_full_sync_job($1,$2,$3,$4,$5,$6,$7,$8)',
          [
            owner,
            1,
            customer,
            syncId,
            'deviceFullSync',
            'job_execution',
            randomUUID(),
            null,
          ],
        );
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
        assert.equal(fullSync.status, 'accepted');
        const detail = await jobs.detail(
          auditorSession,
          customer,
          fullSync.displayId,
        );
        assert.equal(detail.confirmedBy, null);
        assert.deepEqual(detail.latestActivity.failed.operations, []);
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
          ['users:read', platformScope()],
          ['jobs:read', platformScope()],
        ]);
        const refreshId = randomUUID();
        const refresh = await statement(
          'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
          [
            userReader,
            1,
            customer,
            refreshId,
            'userSync',
            'job_execution',
            4,
            null,
            randomUUID(),
            null,
            null,
          ],
        );
        assert.ok(refresh[0].result.jobId);
        const syncId = randomUUID();
        await statement(
          'SELECT cc.create_full_sync_job($1,$2,$3,$4,$5,$6,$7,$8)',
          [
            userReader,
            1,
            customer,
            syncId,
            'userFullSync',
            'job_execution',
            randomUUID(),
            null,
          ],
        );
        // A device refresh beside the two user jobs keeps the device entity type.
        const deviceId = randomUUID();
        await statement(
          'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
          [
            owner,
            1,
            customer,
            deviceId,
            'deviceSync',
            'job_execution',
            1,
            null,
            randomUUID(),
            null,
            null,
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
          { action: 'users:read', scope: platformScope() },
          { action: 'jobs:read', scope: platformScope() },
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
      },
    );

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
        const job = await header({
          kind: 'device-status',
          type: 'deviceStatus',
          action: 'deprovision',
          requestedBy: auditor,
          targetCount: 1,
          status: 'completed',
        });
        assert.match(job.display_id, /^STS-/);
        const store = {
          readJson: async (path) => {
            if (path === `${job.job_id}/jobConfig.json`)
              return {
                options: { action: 'deprovision', deprovisionReason: reason },
              };
            throw new Error(`unexpected path ${path}`);
          },
        };
        const detailJobs = new Jobs(
          {
            connection: {
              query: (text, values) => runtime.query(text, values),
            },
          },
          { store: async () => store },
        );
        const detail = await detailJobs.detail(
          auditorSession,
          customer,
          job.display_id,
        );
        assert.equal(detail.action, 'deprovision-devices');
        assert.equal(detail.statusAction, 'deprovision');
        assert.equal(detail.commandType, null);
        assert.equal(detail.deprovisionReason, reason);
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

    // IMP-2 addendum sections 7 and 9: one import job counts distinct devices in its heading and
    // its plan jobs, and the validation job names it as the one plan job.
    await check(
      'an import job counts devices in its heading, and is the one plan job of its validation job',
      async () => {
        await reset();
        const executionId = randomUUID();
        const plan = await header({
          kind: 'device-import',
          type: 'deviceImportValidate',
          action: 'sync-changes',
          scope: 'rows',
          requestedBy: owner,
          targetCount: null,
          status: 'completed',
          startedAt: new Date(),
          finishedAt: new Date(),
        });
        assert.match(plan.display_id, /^IMP-/);
        await admin(
          `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,
            status,folder_path,started_at,finished_at,success_count,failure_count,run_subject)
          VALUES($1,$2,1,'start',$3,'completed',$4,clock_timestamp(),clock_timestamp(),0,0,(SELECT requested_by FROM cc.jobs WHERE job_id=$2))`,
          [
            executionId,
            plan.job_id,
            `kestra-${executionId}`,
            `${plan.job_id}/${executionId}`,
          ],
        );
        const importJob = await header({
          kind: 'device-import-apply',
          type: 'deviceImportApply',
          action: 'apply-device-import',
          requestedBy: owner,
          targetCount: 12,
          status: 'running',
          startedAt: new Date(),
          finishedAt: null,
        });
        assert.match(importJob.display_id, /^CHG-/);
        await admin(
          `INSERT INTO cc.import_plans(job_id,revision,state,changed_by,changed_at,apply_job_id)
          VALUES($1,2,'executed',$2,clock_timestamp(),$3)`,
          [plan.job_id, owner, importJob.job_id],
        );
        const update = await writeJob({
          requestedBy: owner,
          action: 'annotated-location',
          operations: 5,
        });
        const page = await jobs.list(
          auditorSession,
          customer,
          {},
          undefined,
          10,
        );
        const listed = new Map(page.jobs.map((job) => [job.jobId, job]));
        assert.equal(
          listed.get(importJob.job_id).action,
          'apply-device-import',
        );
        assert.equal(listed.get(importJob.job_id).scope.deviceCount, 12);
        assert.equal(listed.get(importJob.job_id).progress.total, 12);
        // Every other job keeps the item count as its heading.
        assert.equal(listed.get(update.job_id).scope.deviceCount, 5);
        const importDetail = await jobs.detail(
          auditorSession,
          customer,
          importJob.display_id,
        );
        assert.equal(importDetail.scope.deviceCount, 12);
        assert.equal(importDetail.progress.total, 12);
        assert.equal(importDetail.action, 'apply-device-import');
        const updateDetail = await jobs.detail(
          auditorSession,
          customer,
          update.display_id,
        );
        assert.equal(updateDetail.scope.deviceCount, 5);
        // The validation job detail names the one import job, and its counts stay as built.
        const files = {
          [`${plan.job_id}/${executionId}/results.json`]: {
            outputs: {
              counts: {
                rows: 12,
                unchanged: 0,
                noChangeNeeded: 0,
                proposed: 12,
                rejected: 0,
              },
              refresh: { staleDevicesRead: 0, oldestObservedAt: null },
              changes: {
                fieldChanges: 0,
                fieldChangeDevices: 0,
                disable: 0,
                reenable: 0,
                deprovision: [],
              },
              warnings: 0,
              refusal: null,
              source: {
                name: 'example.csv',
                sizeBytes: 100,
                mode: 'sync-changes',
              },
            },
          },
          [`${importJob.job_id}/jobConfig.json`]: {
            batchSize: 1,
            options: {},
            data: { devices: [] },
          },
        };
        const store = {
          readJson: async (path) => {
            if (Object.prototype.hasOwnProperty.call(files, path))
              return files[path];
            throw new JobFileNotFoundError();
          },
        };
        const importJobs = new Jobs(
          {
            connection: {
              query: (text, values) => runtime.query(text, values),
            },
          },
          { store: async () => store },
        );
        const planDetail = await importJobs.detail(
          auditorSession,
          customer,
          plan.display_id,
        );
        assert.deepEqual(
          planDetail.planJobs.map((job) => [job.displayId, job.action]),
          [[importJob.display_id, 'apply-device-import']],
        );
        assert.equal(planDetail.planJobs[0].scope.deviceCount, 12);
        assert.equal(planDetail.planJobs[0].progress.total, 12);
        assert.deepEqual(planDetail.executionCounts, {
          succeeded: 0,
          failed: 0,
          unknown: 0,
          skipped: 0,
          expired: 0,
          cancelled: 0,
          pending: 0,
          notRun: 0,
        });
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
            { action: 'devices:read', scope: platformScope() },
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
            { action: 'devices:read', scope: platformScope() },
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
        // The counters come from the header, and the page samples are empty (card B10a item 3).
        assert.deepEqual(second.latestActivity.unknown.operations, []);
        assert.deepEqual(second.latestActivity.failed.operations, []);
      },
    );

    await check(
      'the operations route answers the empty page for a job without a batch',
      async () => {
        await reset();
        const job = await header({
          kind: 'inventory-refresh',
          requestedBy: auditor,
          status: 'running',
          targetCount: 3,
          failed: 1,
        });
        const controller = new JobsController(
          jobsService,
          streamAuth,
          routeSwitch,
        );
        const request = {
          session: auditorSession,
          correlationId: randomUUID(),
        };
        // The cursor of the route domain is accepted and answers the empty page (item 4).
        const page = await controller.operations(request, job.display_id, {
          cursor: '1:0',
        });
        assert.deepEqual(page, { operations: [], nextCursor: null });
        // A malformed cursor answers 400 before the header read.
        await assert.rejects(
          () =>
            controller.operations(request, job.display_id, {
              cursor: 'not-a-cursor',
            }),
          (error) => error.name === 'ZodError',
        );
        // The detail of a refresh job holds no import.
        const detail = await jobs.detail(
          auditorSession,
          customer,
          job.display_id,
        );
        assert.equal(detail.importDisplayId, null);
      },
    );

    /**
     * The two job GET routes through the production Nest controller, router, and exception filter.
     * The integration target transpiles the API sources with esbuild, which does not emit decorator
     * metadata, so this harness supplies the constructor tokens that the production build emits.
     * Authentication is a synthetic session; this checks routing and storage, not sign-in.
     */
    const startJobRoutes = async (service = jobsService) => {
      const common = (await import('@nestjs/common')).default;
      const core = (await import('@nestjs/core')).default;
      class ConfigurationServiceToken {}
      Reflect.defineMetadata(
        'design:paramtypes',
        [JobsService, AuthService, JobRouteSwitch],
        JobsController,
      );
      Reflect.defineMetadata(
        'design:paramtypes',
        [AuthService, core.Reflector, ConfigurationServiceToken],
        AuthGuard,
      );
      class JobRoutesModule {}
      const routesForService = new JobRouteSwitch({
        jobs: service,
        reads: {
          activity: () => unusedPipeline('activity'),
        },
      });
      common.Module({
        controllers: [JobsController],
        providers: [
          { provide: JobsService, useValue: service },
          { provide: JobRouteSwitch, useValue: routesForService },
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

    /** One in-memory job file store for the J4 jobConfig and batch files. */
    const memoryJobStore = (files) => ({
      exists: async (path) => Object.hasOwn(files, path),
      readJson: async (path) => {
        if (!Object.hasOwn(files, path)) throw new JobFileNotFoundError();
        return files[path];
      },
    });
    const jobsFromFiles = (files) =>
      new JobsService(
        {
          connection: {
            query: (text, values) => runtime.query(text, values),
          },
        },
        { store: async () => memoryJobStore(files) },
      );

    await check(
      'J4 the typed value result route pages both views from ordinal zero with stable totals',
      async () => {
        await reset();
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
        }
        const jobId = randomUUID();
        const displayId = (
          await adminRow(
            `SELECT cc.job_display_id('UAT',nextval('cc.job_number_uat')) AS display_id`,
          )
        ).display_id;
        const executionId = randomUUID();
        await admin(
          `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,
            requested_by,generation,target_count,correlation_id,succeeded,failed,finished_at,
            type,workflow,config_path)
           VALUES($1,$2,$3,'user-attribute-update','devices','user','completed',$4,$5,2,$6,1,1,
             clock_timestamp(),'userAttributeUpdate','job_execution',$7)`,
          [
            jobId,
            displayId,
            customer,
            auditor,
            generation,
            randomUUID(),
            `${jobId}/jobConfig.json`,
          ],
        );
        await admin(
          `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,
            status,folder_path,started_at,finished_at,success_count,failure_count,run_subject)
           VALUES($1,$2,1,'start',$3,'completed',$4,clock_timestamp(),clock_timestamp(),1,1,(SELECT requested_by FROM cc.jobs WHERE job_id=$2))`,
          [
            executionId,
            jobId,
            `kestra-${executionId}`,
            `${jobId}/${executionId}`,
          ],
        );
        const rows = [
          {
            schemaName: 'ReviewInfo',
            fieldName: 'Grade',
            before: 5,
            requested: 6,
          },
          {
            schemaName: 'ReviewInfo',
            fieldName: 'Homeroom',
            before: 'B11',
            requested: 'B12',
          },
        ];
        const configUsers = [
          {
            'j4-value-a': {
              primaryEmail: 'j4-value-a@example.org',
              rows,
            },
          },
          {
            'j4-value-b': {
              primaryEmail: 'j4-value-b@example.org',
              rows,
            },
          },
        ];
        const files = {
          [jobConfigPath(jobId)]: {
            type: 'userAttributeUpdate',
            jobId,
            batchSize: 500,
            options: { rowCount: 4 },
            data: {
              users: configUsers,
              recorded: {
                'j4-value-a': {
                  name: 'Ada Recorded',
                  orgUnitPath: '/Schools/Old',
                },
                'j4-value-b': {
                  name: 'Sam Recorded',
                  orgUnitPath: '/Schools/Old',
                },
              },
            },
          },
          [batchPath(jobId, executionId, 'updateApiData', 0)]: {
            batch: 0,
            users: configUsers,
          },
          [resultsPath(jobId, executionId)]: {
            jobId,
            executionId,
            success: [{ 'j4-value-a': { outcome: 'succeeded' } }],
            failure: [
              {
                'j4-value-b': {
                  outcome: 'failed',
                  error: 'not-found',
                  googleReason: 'notFound',
                },
              },
            ],
          },
        };
        const routes = await startJobRoutes(jobsFromFiles(files));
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
                row.userName,
                row.attribute,
                row.outcome,
                row.failureText,
              ]);
            if (body.nextCursor === null) break;
            cursors.push(body.nextCursor);
            path = `/api/jobs/${displayId}/attribute-rows?limit=1&cursor=${encodeURIComponent(body.nextCursor)}`;
          }
          assert.deepEqual(seen, [
            [
              1,
              'j4-value-a',
              'Ada Recorded',
              'attr:ReviewInfo.Grade',
              'succeeded',
              null,
            ],
            [
              1,
              'j4-value-a',
              'Ada Recorded',
              'attr:ReviewInfo.Homeroom',
              'succeeded',
              null,
            ],
            [
              2,
              'j4-value-b',
              'Sam Recorded',
              'attr:ReviewInfo.Grade',
              'failed',
              'Google could not find this user.',
            ],
            [
              2,
              'j4-value-b',
              'Sam Recorded',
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
      'J4 a maximum typed category edit with a rename pages through the detail route',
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
        const jobId = randomUUID();
        const displayId = (
          await adminRow(
            `SELECT cc.job_display_id('CAT',nextval('cc.job_number_cat')) AS display_id`,
          )
        ).display_id;
        await admin(
          `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,
            requested_by,generation,target_count,correlation_id,succeeded,finished_at,action,
            type,workflow,config_path)
           VALUES($1,$2,$3,'user-schema-change','devices','user','completed',$4,$5,1,$6,1,
             clock_timestamp(),'edit-category','userSchemaChange','job_execution',$7)`,
          [
            jobId,
            displayId,
            customer,
            auditor,
            generation,
            randomUUID(),
            `${jobId}/jobConfig.json`,
          ],
        );
        const files = {
          [jobConfigPath(jobId)]: {
            type: 'userSchemaChange',
            jobId,
            batchSize: 500,
            options: {
              action: 'edit-category',
              schemaName: 'J4Bulk',
              displayName: 'J4 bulk new',
              body: {
                schemaName: 'J4Bulk',
                displayName: 'J4 bulk new',
                fields: [],
              },
              changes,
              fieldTypes: Object.fromEntries(
                changes.map((change) => [change.fieldName, 'STRING']),
              ),
              previousName: 'J4 bulk old',
              scopeName: 'J4 bulk new',
            },
            data: { categories: [] },
          },
        };
        const routes = await startJobRoutes(jobsFromFiles(files));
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
      'J4 a typed same-name replacement reads each info type in the detail',
      async () => {
        await reset();
        const schemaId = `j4-swap-${randomUUID()}`;
        const schemaName = `J4Swap${randomUUID().replace(/-/g, '').slice(0, 8)}`;
        const jobId = randomUUID();
        const displayId = (
          await adminRow(
            `SELECT cc.job_display_id('CAT',nextval('cc.job_number_cat')) AS display_id`,
          )
        ).display_id;
        await admin(
          `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,
            requested_by,generation,target_count,correlation_id,succeeded,finished_at,action,
            type,workflow,config_path)
           VALUES($1,$2,$3,'user-schema-change','devices','user','completed',$4,$5,1,$6,1,
             clock_timestamp(),'edit-category','userSchemaChange','job_execution',$7)`,
          [
            jobId,
            displayId,
            customer,
            auditor,
            generation,
            randomUUID(),
            `${jobId}/jobConfig.json`,
          ],
        );
        const files = {
          [jobConfigPath(jobId)]: {
            type: 'userSchemaChange',
            jobId,
            batchSize: 500,
            options: {
              action: 'edit-category',
              schemaName,
              displayName: 'J4 swap',
              body: {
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
              },
              changes: [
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
              ],
              fieldTypes: { Example: 'BOOL' },
              previousName: null,
              scopeName: 'J4 swap',
            },
            data: {
              categories: [
                {
                  [schemaId]: {
                    before: {
                      schemaName,
                      displayName: 'J4 swap',
                      etag: 'etag-j4-swap',
                      fields: [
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
                      ],
                    },
                  },
                },
              ],
            },
          },
        };
        const routes = await startJobRoutes(jobsFromFiles(files));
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
      },
    );

    await check(
      'S4-B3: the rows of a move need Job Read over both OUs, and a hidden move answers the 404 of an unknown ID',
      async () => {
        await reset();
        const tag = randomUUID().slice(0, 8);
        const [present, destination] = ['Present', 'New'].map((name) => ({
          id: `s4b3-${name}-${tag}`,
          path: `/S4B3 ${tag} ${name}`,
        }));
        const made = { roles: [], collections: [], assignments: [] };
        const jobId = randomUUID();
        const users = ['s4b3-user-1', 's4b3-user-2'];
        const files = {
          [jobConfigPath(jobId)]: {
            type: 'userAccountAction',
            jobId,
            batchSize: 500,
            data: {
              users: users.map((userId) => ({
                [userId]: {
                  primaryEmail: `${userId}@example.org`,
                  action: 'move-org-unit',
                  before: present.path,
                  after: destination.path,
                },
              })),
              recorded: Object.fromEntries(
                users.map((userId) => [
                  userId,
                  { name: `Example ${userId}`, orgUnitPath: present.path },
                ]),
              ),
            },
          },
        };
        /** One person whose single assignment gives Job Read over the named units. */
        const scopedReader = async (label, units) => {
          const id = await principal(`s4b3-${label}-${tag}`);
          const [role, collection, assignment] = [1, 2, 3].map(() =>
            randomUUID(),
          );
          made.roles.push(role);
          made.collections.push(collection);
          made.assignments.push(assignment);
          await admin(
            'INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)',
            [role, `S4B3 ${role}`],
          );
          await admin(
            "INSERT INTO cc.access_role_actions(role_id,action) VALUES($1,'jobs:read')",
            [role],
          );
          await admin(
            'INSERT INTO cc.org_unit_collections(collection_id,customer_id,name) VALUES($1,$2,$3)',
            [collection, customer, `S4B3 ${collection}`],
          );
          for (const unit of units)
            await admin(
              `INSERT INTO cc.org_unit_collection_entries(collection_id,org_unit_id,include_descendants,last_known_path)
               VALUES($1,$2,false,$3)`,
              [collection, unit.id, unit.path],
            );
          await admin(
            'INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id) VALUES($1,$2,$3,$4)',
            [assignment, id, role, collection],
          );
          await admin('SELECT cc.recompute_access_scope(ARRAY[$1::uuid])', [
            id,
          ]);
          return session(id, []);
        };
        try {
          for (const unit of [present, destination])
            await admin(
              `INSERT INTO cc.org_units(customer_id,org_unit_id,org_unit_path,name) VALUES($1,$2,$3,'S4B3')`,
              [customer, unit.id, unit.path],
            );
          const mover = await principal(`s4b3-mover-${tag}`, [
            ['users:read', platformScope()],
            ['users:write', platformScope()],
          ]);
          const auditReader = await principal(`s4b3-audit-${tag}`, [
            ['audit:read', { kind: 'platform' }],
          ]);
          // The confirmation records the present path of each user and the destination.
          const [{ result: job }] = await statement(
            'SELECT cc.create_job($1,1,$2,$3,$4,$5,$6,$7::text[],$8,NULL,$9) AS result',
            [
              mover,
              customer,
              jobId,
              'userAccountAction',
              'job_execution',
              users.length,
              [present.path, destination.path],
              randomUUID(),
              'move-org-unit',
            ],
          );
          assert.match(job.displayId, /^UAC-\d{3,}$/);

          let opened = 0;
          const service = new JobsService(
            {
              connection: {
                query: (text, values) => runtime.query(text, values),
              },
            },
            {
              store: async () => {
                opened += 1;
                return memoryJobStore(files);
              },
            },
          );
          /** The two calls of the route, in its order. */
          const readAs = async (reader, displayId) =>
            service.accountRows(
              reader,
              await service.readCustomer(reader),
              displayId,
            );
          const readers = {
            'the requester': session(mover, []),
            'Job Read over both OUs': await scopedReader('both', [
              present,
              destination,
            ]),
            Audit: session(auditReader, []),
          };
          for (const [label, reader] of Object.entries(readers)) {
            const page = await readAs(reader, job.displayId);
            assert.deepEqual(
              page.rows.map((row) => [
                row.userId,
                row.userName,
                row.currentValue,
                row.newValue,
                row.outcome,
              ]),
              users.map((userId) => [
                userId,
                `Example ${userId}`,
                present.path,
                destination.path,
                'pending',
              ]),
              label,
            );
            assert.equal(page.totals.all, 2, label);
          }
          assert.equal(opened, 3);

          for (const [label, units] of [
            ['the present OU alone', [present]],
            ['the destination alone', [destination]],
          ]) {
            const reader = await scopedReader(label, units);
            const refusalOf = (displayId) =>
              readAs(reader, displayId).then(
                () => assert.fail(`${label} reads ${displayId}`),
                (error) => ({
                  status: error.getStatus(),
                  body: error.getResponse(),
                }),
              );
            const unknown = await refusalOf('UAC-999999');
            assert.deepEqual(unknown, {
              status: 404,
              body: { reason: 'job-not-found' },
            });
            assert.deepEqual(await refusalOf(job.displayId), unknown, label);
          }
          assert.equal(opened, 3, 'a hidden move opens no file');
        } finally {
          await clearJobs(migrator, 'job_id=$1', [jobId]);
          await clearAccessRows(migrator, made);
          await admin(
            'DELETE FROM cc.org_units WHERE org_unit_id=ANY($1::text[])',
            [[present.id, destination.id]],
          );
        }
      },
    );

    await check(
      'a refresh job returns empty Latest activity samples',
      async () => {
        await reset();
        const refreshId = randomUUID();
        await statement(
          'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
          [
            owner,
            1,
            customer,
            refreshId,
            'deviceSync',
            'job_execution',
            1,
            null,
            randomUUID(),
            null,
            null,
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

    await startStreams();

    await check(
      'the one stream sends only job-changed events of visible jobs',
      async () => {
        await reset();
        // One job runs at a time per customer, so the two jobs wait in the queue.
        const mine = await header({ requestedBy: owner, status: 'queued' });
        const theirs = await header({ requestedBy: reader, status: 'queued' });
        const readGrant = { action: 'devices:read', scope: platformScope() };
        const jobsGrant = { action: 'jobs:read', scope: platformScope() };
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
            ids: ['device-1'],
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
        const readGrant = { action: 'devices:read', scope: platformScope() };
        const jobsGrant = { action: 'jobs:read', scope: platformScope() };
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
        const readGrant = { action: 'devices:read', scope: platformScope() };
        const jobsGrant = { action: 'jobs:read', scope: platformScope() };
        const a = await principal(`stream-a-${randomUUID()}`, [
          ['devices:read', platformScope()],
        ]);
        const b = await principal(`stream-b-${randomUUID()}`, [
          ['devices:read', platformScope()],
        ]);
        const c = await principal(`stream-c-${randomUUID()}`, [
          ['devices:read', platformScope()],
          ['jobs:read', platformScope()],
        ]);
        // Step 1 of section 2.1: B's Refresh all read the Directory and its telemetry read failed.
        await admin(
          `UPDATE cc.device_sync_state SET observed_at=clock_timestamp(),device_count=2,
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
            entityType: 'device',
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
            ids: ['device-alpha', 'device-beta'],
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
            ids: ['device-alpha', 'device-beta'],
            removedIds: ['device-gone'],
          });
          assert.deepEqual(Object.keys(aBatch.data).sort(), [
            'entityType',
            'ids',
            'removedIds',
            'type',
          ]);

          // Step 3: A's Directory read fails. B keeps the telemetry failure it owns. The full
          // sync job names A as the failure requester, as the job model answers it.
          const failedSync = await header({
            kind: 'inventory-refresh',
            scope: 'all-devices',
            status: 'running',
            requestedBy: a,
          });
          await admin(
            `UPDATE cc.jobs SET type='deviceFullSync',workflow='job_execution',
               config_path=job_id::text||'/jobConfig.json',entity_type='device'
             WHERE job_id=$1`,
            [failedSync.job_id],
          );
          const failedExecution = randomUUID();
          await admin(
            `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,
               status,folder_path,started_at,finished_at,failure,failure_count,run_subject)
             VALUES($1,$2,1,'start',$3,'failed',$4,clock_timestamp(),clock_timestamp(),
               'network-failure',1,(SELECT requested_by FROM cc.jobs WHERE job_id=$2))`,
            [
              failedExecution,
              failedSync.job_id,
              `kestra-${failedExecution}`,
              `${failedSync.job_id}/${failedExecution}`,
            ],
          );
          const stepThree = (
            await adminRow('SELECT cc.device_sync_projection($1) AS sync', [
              customer,
            ])
          ).sync;
          await publish(entityEventsChannel(customer), {
            type: 'full-sync',
            entityType: 'device',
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

          // P1, P2 (S1 design 3.4; OU design 10.4): the recorded failure of B's job reaches B,
          // C receives the event failure, and A receives no frame. The recorded failure differs
          // from the event failure, so the answer of each caller names its own path.
          await admin(
            "UPDATE cc.jobs SET failure='network-failure' WHERE job_id=$1",
            [job.job_id],
          );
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
              streamFrames(bStream.sink).length >= 4 &&
              streamFrames(cStream.sink).length >= 4,
          );
          const bFinished = streamFrames(bStream.sink)[3];
          const cFinished = streamFrames(cStream.sink)[3];
          assert.equal(
            bFinished.data.failure,
            'network-failure',
            'The requester reads the recorded failure through the visible job read.',
          );
          assert.equal(
            cFinished.data.failure,
            'quota',
            'A jobs:read holder reads the event failure and runs no read.',
          );
          for (const frame of [bFinished, cFinished])
            assert.deepEqual(Object.keys(frame.data).sort(), [
              'failure',
              'type',
            ]);

          // A later full-sync event reaches every stream, so the wait counts one frame that all
          // receive. A's fourth frame is that sync: it carries no job-finished frame of B's job.
          const barrier = stepThree;
          await publish(entityEventsChannel(customer), {
            type: 'full-sync',
            entityType: 'device',
            sync: barrier,
          });
          await until(
            () =>
              streamFrames(aStream.sink).length >= 4 &&
              streamFrames(bStream.sink).length >= 5 &&
              streamFrames(cStream.sink).length >= 5,
          );
          const aBarrier = streamFrames(aStream.sink)[3];
          assert.equal(
            aBarrier.name,
            'full-sync',
            'A receives no job-finished frame for a job that it cannot see.',
          );
          assert.deepEqual(
            streamFrames(aStream.sink).filter(
              (frame) => frame.name === 'job-finished',
            ),
            [],
            'No job-finished frame reaches A.',
          );
          assert.equal(streamFrames(bStream.sink)[4].name, 'full-sync');
          assert.equal(streamFrames(cStream.sink)[4].name, 'full-sync');

          // A job-finished event for a job ID without a cc.jobs row reaches C alone, and a later
          // full-sync event is the next frame of every other stream.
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
          await until(() => streamFrames(cStream.sink).length >= 6);
          const cMissing = streamFrames(cStream.sink)[5];
          assert.deepEqual(cMissing.data, {
            type: 'job-finished',
            failure: 'quota',
          });
          await publish(entityEventsChannel(customer), {
            type: 'full-sync',
            entityType: 'device',
            sync: barrier,
          });
          await until(
            () =>
              streamFrames(aStream.sink).length >= 5 &&
              streamFrames(bStream.sink).length >= 6 &&
              streamFrames(cStream.sink).length >= 7,
          );
          assert.equal(
            streamFrames(aStream.sink)[4].name,
            'full-sync',
            'The missing row sends no frame to A.',
          );
          assert.deepEqual(
            streamFrames(bStream.sink)[5].data.failure,
            undefined,
            'The missing row sends no frame to B.',
          );
          assert.equal(streamFrames(bStream.sink)[5].name, 'full-sync');
          assert.equal(streamFrames(cStream.sink)[6].name, 'full-sync');
        } finally {
          aStream.sink.disconnect();
          bStream.sink.disconnect();
          cStream.sink.disconnect();
        }
      },
    );

    await check(
      'P3 a dropped job-finished frame leaves the stream open, and the next batch is its next frame',
      async () => {
        await reset();
        const readGrant = { action: 'devices:read', scope: platformScope() };
        // A reads devices alone and B requests the job, so the job is hidden from A.
        const a = await principal(`stream-p3-a-${randomUUID()}`, [
          ['devices:read', platformScope()],
        ]);
        const b = await principal(`stream-p3-b-${randomUUID()}`, [
          ['devices:read', platformScope()],
        ]);
        await admin(
          `UPDATE cc.device_sync_state SET observed_at=clock_timestamp(),device_count=0,
          telemetry_failure=NULL,
          telemetry_failure_requested_by=NULL WHERE customer_id=$1`,
          [customer],
        );
        const job = await header({
          requestedBy: b,
          status: 'completed',
          failure: 'quota',
        });
        const stream = await openStream(a, [readGrant]);
        try {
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
          await publish(entityEventsChannel(customer), {
            type: 'entity-batch',
            jobId: job.job_id,
            entityType: 'device',
            batch: 0,
            batchCount: 1,
            ids: ['s1b9a-p3-device'],
            removedIds: [],
          });
          await until(() => streamFrames(stream.sink).length >= 1);
          await sleep(100);
          const frames = streamFrames(stream.sink);
          // The hidden job sends no frame, so the batch is A's first frame and the stream lives.
          assert.equal(frames.length, 1, 'Only the batch frame arrives.');
          assert.equal(frames[0].name, 'entity-batch');
          assert.deepEqual(frames[0].data.ids, ['s1b9a-p3-device']);
          assert.equal(stream.sink.ended, false, 'The stream stays open.');
        } finally {
          stream.sink.disconnect();
          await clearJobs(admin, 'job_id=$1', [job.job_id]);
        }
      },
    );

    await check(
      'P4 a stale permission version drops the job-finished frame of the requester own job',
      async () => {
        await reset();
        const readGrant = { action: 'devices:read', scope: platformScope() };
        const b = await principal(`stream-p4-b-${randomUUID()}`, [
          ['devices:read', platformScope()],
        ]);
        const version = (
          await adminRow(
            'SELECT permission_version FROM cc.application_principals WHERE id=$1',
            [b],
          )
        ).permission_version;
        await admin(
          `UPDATE cc.device_sync_state SET observed_at=clock_timestamp(),device_count=0,
          telemetry_failure=NULL,
          telemetry_failure_requested_by=NULL WHERE customer_id=$1`,
          [customer],
        );
        const job = await header({
          requestedBy: b,
          status: 'completed',
          failure: 'quota',
        });
        const event = {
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
        };
        const stream = await openStream(b, [readGrant]);
        try {
          // The session holds the stored version, so B's own job reaches B.
          await publish(entityEventsChannel(customer), event);
          await until(() => streamFrames(stream.sink).length >= 1);
          assert.equal(streamFrames(stream.sink)[0].data.failure, 'quota');
          // The stored version moves past the session version. The predicate then refuses.
          await admin(
            'UPDATE cc.application_principals SET permission_version=permission_version+1 WHERE id=$1',
            [b],
          );
          await publish(entityEventsChannel(customer), event);
          await publish(entityEventsChannel(customer), {
            type: 'entity-batch',
            jobId: job.job_id,
            entityType: 'device',
            batch: 0,
            batchCount: 1,
            ids: ['s1b9a-p4-device'],
            removedIds: [],
          });
          await until(() => streamFrames(stream.sink).length >= 2);
          const frames = streamFrames(stream.sink);
          assert.equal(
            frames.length,
            2,
            'The stale version sends no job-finished frame.',
          );
          assert.equal(frames[1].name, 'entity-batch');
          assert.equal(stream.sink.ended, false, 'The stream stays open.');
        } finally {
          stream.sink.disconnect();
          await admin(
            'UPDATE cc.application_principals SET permission_version=$2 WHERE id=$1',
            [b, version],
          );
          await clearJobs(admin, 'job_id=$1', [job.job_id]);
        }
      },
    );

    await check(
      'T1 the visible job read keeps its p95 under a second for a visible and a hidden job',
      async () => {
        await reset();
        const readerId = await principal(`stream-t1-${randomUUID()}`, [
          ['devices:read', platformScope()],
        ]);
        const otherId = await principal(`stream-t1-other-${randomUUID()}`, [
          ['devices:read', platformScope()],
        ]);
        const visible = await header({
          requestedBy: readerId,
          status: 'completed',
          failure: 'quota',
        });
        const hidden = await header({
          requestedBy: otherId,
          status: 'completed',
          failure: 'quota',
        });
        const reader = session(readerId, [
          { action: 'devices:read', scope: platformScope() },
        ]);
        const sample = async (jobId) => {
          const started = process.hrtime.bigint();
          await devicesService.visibleJob(reader, customer, jobId);
          return Number(process.hrtime.bigint() - started) / 1_000_000;
        };
        const percentile = (list, fraction) => {
          const sorted = [...list].sort((left, right) => left - right);
          return sorted[Math.ceil(fraction * sorted.length) - 1];
        };
        const report = (list) =>
          `p50=${percentile(list, 0.5).toFixed(2)}ms p95=${percentile(list, 0.95).toFixed(2)}ms`;
        try {
          // Three warm-ups of each read, then forty samples of each.
          for (let index = 0; index < 3; index += 1) {
            await sample(visible.job_id);
            await sample(hidden.job_id);
          }
          const visibleMs = [];
          const hiddenMs = [];
          for (let index = 0; index < 40; index += 1)
            visibleMs.push(await sample(visible.job_id));
          for (let index = 0; index < 40; index += 1)
            hiddenMs.push(await sample(hidden.job_id));
          const line = `T1 visible ${report(visibleMs)} hidden ${report(hiddenMs)}`;
          process.stdout.write(`${line}\n`);
          assert.ok(percentile(visibleMs, 0.95) < 1_000, line);
          assert.ok(percentile(hiddenMs, 0.95) < 1_000, line);
        } finally {
          await clearJobs(admin, 'job_id=ANY($1::uuid[])', [
            [visible.job_id, hidden.job_id],
          ]);
        }
      },
    );

    await check(
      'a ping closes the one stream when jobs:read is revoked',
      async () => {
        await reset();
        const readGrant = { action: 'devices:read', scope: platformScope() };
        const jobsGrant = { action: 'jobs:read', scope: platformScope() };
        const c = await principal(`stream-r-${randomUUID()}`, [
          ['devices:read', platformScope()],
          ['jobs:read', platformScope()],
        ]);
        await admin(
          `UPDATE cc.device_sync_state SET observed_at=clock_timestamp(),device_count=0,
          telemetry_failure=NULL,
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
          ['devices:read', platformScope()],
          ['jobs:read', platformScope()],
        ]);
        const manager = await principal(`cancel-manager-${randomUUID()}`, [
          ['jobs:manage', platformScope()],
        ]);
        const job = await header({ requestedBy: owner, status: 'queued' });
        const visible = await statement(
          'SELECT cc.job_visible($1,$2,$3,$4,NULL::text[]) AS visible',
          [manager, 1, customer, owner],
        );
        assert.equal(visible[0].visible, true);
        const reader = await statement(
          'SELECT (cc.job_reader($1,$2)).customer_id AS customer',
          [manager, 1],
        );
        assert.equal(reader[0].customer, customer);
        const foreign = await principal(`cancel-foreign-${randomUUID()}`, []);
        assert.equal(
          (
            await statement(
              'SELECT cc.job_visible($1,$2,$3,$4,NULL::text[]) AS visible',
              [foreign, 1, customer, owner],
            )
          )[0].visible,
          false,
        );
        await clearJobs(admin, 'job_id=$1', [job.jobId]);
      },
    );

    await check(
      'an audit:read principal at platform scope sees the job of another person and cc.audit_reader returns the connection',
      async () => {
        const owner = await principal(`audit-owner-${randomUUID()}`, [
          ['jobs:read', platformScope()],
        ]);
        const auditor = await principal(`audit-reader-${randomUUID()}`, [
          ['audit:read', { kind: 'platform' }],
        ]);
        const job = await header({ requestedBy: owner, status: 'queued' });
        try {
          const catalog = await admin(
            "SELECT scope_kinds FROM cc.application_actions WHERE action='audit:read'",
          );
          assert.deepEqual(catalog[0]?.scope_kinds, ['platform']);
          const visible = await statement(
            'SELECT cc.job_visible($1,$2,$3,$4,NULL::text[]) AS visible',
            [auditor, 1, customer, owner],
          );
          assert.equal(visible[0].visible, true);
          const connection = await statement(
            'SELECT (cc.audit_reader($1,$2)).customer_id AS customer',
            [auditor, 1],
          );
          assert.equal(connection[0].customer, customer);
          // The Audit gate is SECURITY DEFINER with EXECUTE for the runtime role alone.
          const gate = await adminRow(
            `SELECT p.prosecdef,
                has_function_privilege('cc-app', p.oid, 'EXECUTE') AS runtime,
                has_function_privilege('public', p.oid, 'EXECUTE') AS open,
                has_function_privilege('cc-kestra', p.oid, 'EXECUTE') AS kestra
               FROM pg_proc p
               WHERE p.oid=to_regprocedure('cc.audit_reader(uuid,integer)')`,
          );
          assert.deepEqual(gate, {
            prosecdef: true,
            runtime: true,
            open: false,
            kestra: false,
          });
        } finally {
          await clearJobs(admin, 'job_id=$1', [job.jobId]);
        }
      },
    );

    await check(
      'a disabled or stale audit reader sees no job and cc.audit_reader refuses with 42501',
      async () => {
        const owner = await principal(`audit-owner-${randomUUID()}`, []);
        const auditor = await principal(`audit-stale-${randomUUID()}`, [
          ['audit:read', { kind: 'platform' }],
        ]);
        const job = await header({ requestedBy: owner, status: 'queued' });
        try {
          // A stale permission version sees nothing.
          await admin(
            'UPDATE cc.application_principals SET permission_version=2 WHERE id=$1',
            [auditor],
          );
          assert.equal(
            (
              await statement(
                'SELECT cc.job_visible($1,$2,$3,$4,NULL::text[]) AS visible',
                [auditor, 1, customer, owner],
              )
            )[0].visible,
            false,
          );
          await rejects(
            statement('SELECT cc.audit_reader($1,$2) AS connection', [
              auditor,
              1,
            ]),
            '42501',
          );
          // The same principal at its current version sees the job.
          assert.equal(
            (
              await statement(
                'SELECT cc.job_visible($1,$2,$3,$4,NULL::text[]) AS visible',
                [auditor, 2, customer, owner],
              )
            )[0].visible,
            true,
          );
          // A disabled principal sees nothing at its current version either.
          await admin(
            'UPDATE cc.application_principals SET enabled=false WHERE id=$1',
            [auditor],
          );
          assert.equal(
            (
              await statement(
                'SELECT cc.job_visible($1,$2,$3,$4,NULL::text[]) AS visible',
                [auditor, 2, customer, owner],
              )
            )[0].visible,
            false,
          );
          await assert.rejects(
            statement('SELECT cc.audit_reader($1,$2) AS connection', [
              auditor,
              2,
            ]),
            (error) =>
              error.code === '42501' &&
              error.message === 'Audit read authority is required.',
          );
        } finally {
          await clearJobs(admin, 'job_id=$1', [job.jobId]);
        }
      },
    );

    await check(
      'a principal without audit:read keeps the visibility and cc.audit_reader answers as today',
      async () => {
        const owner = await principal(`audit-owner-${randomUUID()}`, []);
        const other = await principal(`audit-none-${randomUUID()}`, [
          ['devices:read', platformScope()],
          ['users:read', platformScope()],
        ]);
        const job = await header({ requestedBy: owner, status: 'queued' });
        try {
          assert.equal(
            (
              await statement(
                'SELECT cc.job_visible($1,$2,$3,$4,NULL::text[]) AS visible',
                [other, 1, customer, owner],
              )
            )[0].visible,
            false,
          );
          await assert.rejects(
            statement('SELECT cc.audit_reader($1,$2) AS connection', [
              other,
              1,
            ]),
            (error) =>
              error.code === '42501' &&
              error.message === 'Audit read authority is required.',
          );
          // The requester still sees its own job without audit:read.
          assert.equal(
            (
              await statement(
                'SELECT cc.job_visible($1,$2,$3,$4,NULL::text[]) AS visible',
                [owner, 1, customer, owner],
              )
            )[0].visible,
            true,
          );
        } finally {
          await clearJobs(admin, 'job_id=$1', [job.jobId]);
        }
      },
    );

    await check(
      'the grant trigger refuses a district or school grant of audit:read',
      async () => {
        const target = await principal(`audit-grant-${randomUUID()}`, []);
        for (const scope of [
          { kind: 'district', customerId: customer },
          { kind: 'school', customerId: customer, schoolId: randomUUID() },
        ])
          await assert.rejects(
            admin(
              'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
              [target, 'audit:read', JSON.stringify(scope)],
            ),
            (error) =>
              /The action does not support this resource scope\./.test(
                error.message,
              ),
          );
        await admin(
          'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
          [target, 'audit:read', JSON.stringify({ kind: 'platform' })],
        );
        const stored = await admin(
          "SELECT scope->>'kind' AS kind FROM cc.application_grants WHERE principal_id=$1 AND action='audit:read'",
          [target],
        );
        assert.deepEqual(stored, [{ kind: 'platform' }]);
      },
    );

    await check(
      'audit:read is no asset action and an Asset Super Admin assignment sees the job',
      async () => {
        const superAdmin = await principal(`audit-super-${randomUUID()}`, []);
        const owner = await principal(`audit-owner-${randomUUID()}`, [
          ['jobs:read', platformScope()],
        ]);
        const job = await header({ requestedBy: owner, status: 'queued' });
        try {
          await admin(
            `INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id)
             VALUES($1,$2,'00000000-0000-4000-8000-000000000002',NULL)`,
            [randomUUID(), superAdmin],
          );
          await assert.rejects(
            statement('SELECT cc.asset_coverage($1,$2,$3) AS coverage', [
              superAdmin,
              1,
              'audit:read',
            ]),
            (error) =>
              error.code === '22023' &&
              error.message === 'The action is not an asset action.',
          );
          // The assignment covers every asset action, so the refusal is the audit row alone.
          assert.equal(
            (
              await statement(
                'SELECT cc.asset_coverage($1,$2,$3) AS coverage',
                [superAdmin, 1, 'jobs:read'],
              )
            )[0].coverage,
            'all',
          );
          // The Asset Super Admin assignment covers jobs:read for the whole domain, and S3-B4
          // gives every person with whole-domain coverage every job (card acceptance 8).
          assert.equal(
            (
              await statement(
                'SELECT cc.job_visible($1,$2,$3,$4,NULL::text[]) AS visible',
                [superAdmin, 1, customer, owner],
              )
            )[0].visible,
            true,
          );
        } finally {
          await clearJobs(admin, 'job_id=$1', [job.jobId]);
          await admin(
            'DELETE FROM cc.access_assignments WHERE principal_id=$1',
            [superAdmin],
          );
        }
      },
    );

    await check(
      'cc.full_platform_administrator requires audit:read at platform scope',
      async () => {
        const complete = await principal(`audit-full-${randomUUID()}`, []);
        await admin(
          `INSERT INTO cc.application_grants(principal_id,action,scope)
           SELECT $1,action,'{"kind":"platform"}'::jsonb FROM cc.application_actions`,
          [complete],
        );
        const missing = await principal(`audit-missing-${randomUUID()}`, []);
        await admin(
          `INSERT INTO cc.application_grants(principal_id,action,scope)
           SELECT $1,action,'{"kind":"platform"}'::jsonb FROM cc.application_actions
           WHERE action<>'audit:read'`,
          [missing],
        );
        assert.equal(
          (
            await admin('SELECT cc.full_platform_administrator($1) AS full', [
              complete,
            ])
          )[0].full,
          true,
        );
        assert.equal(
          (
            await admin('SELECT cc.full_platform_administrator($1) AS full', [
              missing,
            ])
          )[0].full,
          false,
        );
      },
    );
    await check(
      'C7 S2: an abandoned job keeps its stamped row and the list, read, cancel, and begin treat it as missing',
      async () => {
        await reset();
        const reader = await principal(`c7-reader-${randomUUID()}`, [
          ['jobs:read', platformScope()],
        ]);
        const readerSession = session(reader, [
          { action: 'jobs:read', scope: platformScope() },
        ]);
        const job = await header({
          requestedBy: owner,
          status: 'accepted',
          type: 'deviceUpdate',
          action: 'annotated-location',
          targetCount: 1,
        });
        const listedBefore = await jobs.list(
          readerSession,
          customer,
          {},
          undefined,
          10,
        );
        assert.equal(
          listedBefore.jobs.some((entry) => entry.displayId === job.display_id),
          true,
        );
        const abandoned = (
          await statement(
            'SELECT cc.abandon_job($1::uuid,$2::integer,$3::text,$4::uuid) AS result',
            [owner, 1, customer, job.job_id],
          )
        )[0].result;
        assert.deepEqual(abandoned, { outcome: 'abandoned' });
        const row = await adminRow(
          'SELECT deleted_at,deleted_by,status FROM cc.jobs WHERE job_id=$1',
          [job.job_id],
        );
        assert.ok(
          row?.deleted_at instanceof Date,
          'the abandoned row keeps deleted_at',
        );
        assert.equal(row?.deleted_by, owner);
        assert.equal(row?.status, 'accepted');
        const page = await jobs.list(
          readerSession,
          customer,
          {},
          undefined,
          10,
        );
        assert.equal(
          page.jobs.some((entry) => entry.displayId === job.display_id),
          false,
        );
        await assert.rejects(
          jobs.detail(readerSession, customer, job.display_id),
          (error) =>
            error.status === 404 &&
            error.getResponse?.().reason === 'job-not-found',
        );
        await assert.rejects(
          query(
            'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
            [owner, 1, customer, job.display_id, randomUUID()],
          ),
          (error) => error.code === 'P0001' && error.detail === 'job-not-found',
        );
        await assert.rejects(
          query('SELECT cc.begin_job_execution($1,$2,$3,$4,$5) AS result', [
            customer,
            job.job_id,
            'start',
            `kestra-c7-${randomUUID()}`,
            ['updateApiData'],
          ]),
          (error) =>
            error.code === '22023' &&
            /The job does not exist/.test(error.message),
        );
        await reset();
      },
    );

    await check(
      'C7 S3: a deleted schedule keeps its stamped row and its job returns to the job list',
      async () => {
        await reset();
        const reader = await principal(`c7-list-${randomUUID()}`, [
          ['jobs:read', platformScope()],
        ]);
        const readerSession = session(reader, [
          { action: 'jobs:read', scope: platformScope() },
        ]);
        const job = await header({
          requestedBy: owner,
          status: 'accepted',
          type: 'deviceUpdate',
          action: 'annotated-location',
          targetCount: 1,
        });
        const scheduleId = randomUUID();
        await admin(
          `INSERT INTO cc.job_schedules(schedule_id,job_id,frequency,run_time,timezone,
            start_date,kestra_flow_id,created_by)
           VALUES($1,$2,'daily','09:00','UTC','2026-12-01','c7-list-schedule',$3)`,
          [scheduleId, job.job_id, owner],
        );
        const before = await jobs.list(
          readerSession,
          customer,
          {},
          undefined,
          10,
        );
        assert.equal(
          before.jobs.some((entry) => entry.displayId === job.display_id),
          false,
          'a scheduled job without an execution stays off the list',
        );
        const removed = (
          await statement(
            'SELECT cc.delete_job_schedule($1,$2,$3,$4,$5) AS result',
            [owner, 1, customer, job.display_id, randomUUID()],
          )
        )[0].result;
        assert.equal(removed.deletedScheduleId, scheduleId);
        assert.equal(removed.schedule, null);
        const stamped = await adminRow(
          'SELECT deleted_at,deleted_by FROM cc.job_schedules WHERE schedule_id=$1',
          [scheduleId],
        );
        assert.ok(
          stamped?.deleted_at instanceof Date,
          'the deleted schedule keeps deleted_at',
        );
        assert.equal(stamped?.deleted_by, owner);
        const after = await jobs.list(
          readerSession,
          customer,
          {},
          undefined,
          10,
        );
        assert.equal(
          after.jobs.some((entry) => entry.displayId === job.display_id),
          true,
          'the job of a deleted schedule returns to the job list',
        );
        await reset();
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
