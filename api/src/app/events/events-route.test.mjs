import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import {
  ASSET_ACTIONS,
  entityEventsChannel,
  jobEventsChannel,
} from '@campus/application-contracts';
import esbuild from 'esbuild';

/**
 * Node's type stripping does not transform the Nest decorators of the API sources. Compile the
 * `api/src` TypeScript for this test only, as `jobs-cancel-route.test.mjs` does, so the real
 * Events controller and the real exception filter answer these requests.
 */
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.ts') && url.includes('/api/src/')) {
      const file = fileURLToPath(url);
      const { code } = esbuild.transformSync(readFileSync(file, 'utf8'), {
        loader: 'ts',
        format: 'esm',
        target: 'node22',
        tsconfigRaw: {
          compilerOptions: {
            experimentalDecorators: true,
            useDefineForClassFields: false,
          },
        },
        sourcefile: file,
      });
      return { format: 'module', shortCircuit: true, source: code };
    }
    return nextLoad(url, context);
  },
});

const require = createRequire(import.meta.url);
const { Module } = require('@nestjs/common');
const { Test } = require('@nestjs/testing');

const CUSTOMER = 'C0123456';
const OTHER = 'C0999999';
const ACTOR = '44444444-4444-4444-8444-444444444444';
const REQUESTER = '22222222-2222-4222-8222-222222222222';
const JOB_ID = '33333333-3333-4333-8333-333333333333';

/** The sync state of the customer. Its times sit next to the test clock. */
const syncState = (customerId = CUSTOMER) => {
  const now = Date.now();
  return {
    customerId,
    generation: 1,
    status: 'ready',
    observedAt: new Date(now - 60_000).toISOString(),
    deviceCount: 10,
    failure: null,
    telemetryFailure: null,
    startedAt: new Date(now - 120_000).toISOString(),
    checkedAt: new Date(now - 60_000).toISOString(),
    stale: false,
  };
};

const jobChanged = {
  type: 'job-changed',
  jobId: JOB_ID,
  displayId: 'UPD-006',
  revision: 3,
  requestedBy: ACTOR,
};

const entityBatch = {
  type: 'entity-batch',
  jobId: JOB_ID,
  entityType: 'device',
  batch: 0,
  batchCount: 1,
  ids: ['device-1'],
  removedIds: [],
};

const finishedJob = {
  type: 'job-finished',
  job: {
    jobId: JOB_ID,
    customerId: CUSTOMER,
    entityType: 'device',
    batchCount: 1,
    completedBatches: 0,
    failedBatches: 1,
    failure: 'quota',
    createdAt: new Date(Date.now() - 120_000).toISOString(),
    finishedAt: new Date(Date.now() - 60_000).toISOString(),
  },
};

/** A user refresh shares the entity channel. The Devices feed forwards device events alone. */
const userBatch = {
  type: 'entity-batch',
  jobId: JOB_ID,
  entityType: 'user',
  batch: 0,
  batchCount: 1,
  ids: ['user-1'],
  removedIds: [],
};
const userFinishedJob = {
  type: 'job-finished',
  job: { ...finishedJob.job, entityType: 'user' },
};
const userSyncState = {
  customerId: CUSTOMER,
  generation: 1,
  status: 'ready',
  observedAt: new Date(Date.now() - 60_000).toISOString(),
  userCount: 5,
  failure: null,
  startedAt: new Date(Date.now() - 120_000).toISOString(),
  checkedAt: new Date(Date.now() - 60_000).toISOString(),
  stale: false,
};

/**
 * A database whose answers match a needle of the statement text. Every call is recorded. A gate
 * read of either entity answers a full-access row unless the case names its own gate answer.
 */
function database(routes) {
  const calls = [];
  const table = [...routes, ['cc.entity_read_scope', gateRow()]];
  return {
    calls,
    connection: {
      async query(text, values = []) {
        calls.push([text, values]);
        for (const [needle, answer] of table) {
          if (text.includes(needle))
            return {
              rows:
                typeof answer === 'function' ? answer(values, text) : answer,
            };
        }
        throw new Error(`Unexpected statement: ${text}`);
      },
    },
  };
}

/** The gate row of one entity read. Coverage `all` answers full access (S1 design 3.1). */
const gateRow = (coverage = 'all') => [
  {
    customer_id: CUSTOMER,
    generation: 1,
    coverage,
    scope_revision: coverage === 'scoped' ? 7 : 1,
    covers_domain: coverage === 'all',
  },
];

const session = (actions) => ({
  identity: {
    id: ACTOR,
    displayName: 'Grace Hopper',
    permissions: ['identity:read'],
    permissionVersion: 1,
    grants: actions.map((action) => ({
      action,
      scope: { kind: 'district', customerId: CUSTOMER },
    })),
    // Each asset grant of the case holds the equal coverage entry (S1 design EC2).
    assetCoverage: actions
      .filter((action) => ASSET_ACTIONS.includes(action))
      .map((action) => ({ action, coverage: 'all' })),
    preferences: { theme: 'system', navigationCollapsed: false },
  },
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  csrfToken: 'a'.repeat(64),
});

/** PostgreSQL raises 42501 from cc.read_user_sync for a caller without users:read. */
const userDenied = () => {
  throw Object.assign(new Error('User read authority is required.'), {
    code: '42501',
  });
};

/** PostgreSQL raises 42501 from cc.read_device_sync for a caller without devices:read. */
const deviceDenied = () => {
  throw Object.assign(new Error('Device read authority is required.'), {
    code: '42501',
  });
};

/** PostgreSQL raises 42501 from cc.job_reader for a caller without one of its three actions. */
const jobDenied = () => {
  throw Object.assign(new Error('Job read authority is required.'), {
    code: '42501',
  });
};

/**
 * The cc.job_reader answer of the arranged caller. The gate admits jobs:read, jobs:manage, and
 * devices:read, and refuses every other caller with the SQLSTATE of 039-ou-scoped-access.sql.
 */
const jobReader =
  (rows = [{ customer_id: CUSTOMER }]) =>
  () =>
    currentSession.identity.grants.some((grant) =>
      ['jobs:read', 'jobs:manage', 'devices:read'].includes(grant.action),
    )
      ? rows
      : jobDenied();

/** PostgreSQL raises 42501 from cc.audit_reader for a caller without audit:read at platform scope. */
const auditDenied = () => {
  throw Object.assign(new Error('Audit read authority is required.'), {
    code: '42501',
  });
};

/**
 * The cc.audit_reader answer of the arranged caller. The Audit gate admits audit:read at platform
 * scope alone and refuses every other caller.
 */
const auditReader =
  (rows = [{ customer_id: CUSTOMER }]) =>
  () =>
    currentSession.identity.grants.some(
      (grant) =>
        grant.action === 'audit:read' && grant.scope.kind === 'platform',
    )
      ? rows
      : auditDenied();

/** A session that holds audit:read at platform scope and no entity read. */
const auditSession = () => {
  const base = session([]);
  return {
    ...base,
    identity: {
      ...base.identity,
      grants: [{ action: 'audit:read', scope: { kind: 'platform' } }],
    },
  };
};

/**
 * The one subscriber connection of the API instance. It answers the channel of each listener, as
 * `EventFanout.listen` does, and parses one published message with that channel's schema.
 */
const fanout = {
  feeds: [],
  listen(customerId, listener) {
    const feed = {
      customerId,
      listener,
      channel: listener.channel(customerId),
    };
    fanout.feeds.push(feed);
    return Promise.resolve(async () => {
      const index = fanout.feeds.indexOf(feed);
      if (index >= 0) fanout.feeds.splice(index, 1);
    });
  },
  /** Publish one channel message. A message outside the schema reaches no listener. */
  publish(channel, event) {
    for (const feed of [...fanout.feeds])
      if (feed.channel === channel) {
        const parsed = feed.listener.parse(JSON.stringify(event));
        if (parsed !== null) feed.listener.event(parsed);
      }
  },
};

let app;
let origin;
/** The signed-in caller of the next request. */
let currentSession;
/** The database behind the production services. */
let activeDb;
/** The audit rows that the production authorization wrote. */
let auditEvents;
/** The authorization decisions of the production rule. */
let authorizeCalls;
/** Every open response, so a failed assertion cannot hold the process open. */
const openStreams = [];

before(async () => {
  const [
    eventsControllerModule,
    securityModule,
    guardModule,
    jobsServiceModule,
    devicesServiceModule,
    usersServiceModule,
    authModule,
    authzModule,
    eventsModule,
  ] = await Promise.all([
    import('./events.controller.ts'),
    import('../security.ts'),
    import('../auth/auth.guard.ts'),
    import('../jobs/jobs.service.ts'),
    import('../devices/devices.service.ts'),
    import('../users/users.service.ts'),
    import('../auth/auth.service.ts'),
    import('../auth/authorize-action.ts'),
    import('../devices/device-events.service.ts'),
  ]);
  const { EventsController } = eventsControllerModule;
  const { ApplicationExceptionFilter, securityHeaders } = securityModule;
  const { AuthGuard } = guardModule;
  const { JobsService } = jobsServiceModule;
  const { DevicesService } = devicesServiceModule;
  const { UsersService } = usersServiceModule;
  const { AuthService } = authModule;
  const { authorizeAction, authorizeCoverage } = authzModule;
  const { DeviceEventsService } = eventsModule;

  // The real ConfigurationService reads the deployment file, which a unit test does not have.
  // The harness names the phase-3 configuration that the route reads its deployment phase from.
  class TestConfiguration {}
  const configuration = { deployment: { phase: 3 } };

  // esbuild does not emit decorator metadata, so the harness names the constructor tokens.
  Reflect.defineMetadata(
    'design:paramtypes',
    [
      JobsService,
      DevicesService,
      UsersService,
      AuthService,
      DeviceEventsService,
      TestConfiguration,
    ],
    EventsController,
  );

  const store = {
    connection: {
      query: (text, values) => activeDb.connection.query(text, values),
    },
    // The one gated read of a feed open runs in a transaction, as `DatabaseService` does.
    transaction: (run) =>
      run({ query: (text, values) => activeDb.connection.query(text, values) }),
  };
  // The production services decide. Each test names the rows that PostgreSQL answers.
  const jobs = new JobsService(store);
  const devices = new DevicesService(store, {}, {});
  const users = new UsersService(store, {}, {}, {}, {});

  class EventRoutesModule {}
  Module({
    controllers: [EventsController],
    providers: [
      { provide: JobsService, useValue: jobs },
      { provide: DevicesService, useValue: devices },
      { provide: UsersService, useValue: users },
      {
        // The session and the audit store are test doubles. The two permission decisions are the
        // real rules: `authorizeCoverage` for both entity feeds (S1 design 3.4 item 1).
        provide: AuthService,
        useValue: {
          authorize: (value, action, resource, correlationId) => {
            authorizeCalls.push([action, resource]);
            return authorizeAction(
              {
                phase: 3,
                audit: async (...entry) => auditEvents.push(entry),
              },
              value,
              action,
              resource,
              correlationId,
            );
          },
          authorizeCoverage: (value, action, correlationId) => {
            authorizeCalls.push([action]);
            return authorizeCoverage(
              {
                phase: 3,
                audit: async (...entry) => auditEvents.push(entry),
              },
              value,
              action,
              correlationId,
            );
          },
        },
      },
      { provide: DeviceEventsService, useValue: { fanout } },
      { provide: TestConfiguration, useValue: configuration },
    ],
  })(EventRoutesModule);

  const moduleRef = await Test.createTestingModule({
    imports: [EventRoutesModule],
  })
    .overrideGuard(AuthGuard)
    .useValue({
      canActivate: (context) => {
        context.switchToHttp().getRequest().session = currentSession;
        return true;
      },
    })
    .compile();
  app = moduleRef.createNestApplication({ logger: false });
  app.use(securityHeaders);
  app.useGlobalFilters(new ApplicationExceptionFilter());
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address();
  origin = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  for (const stream of openStreams.splice(0)) stream.close();
  app?.getHttpServer().closeAllConnections?.();
  await app?.close();
});

/**
 * Open one event stream and parse its frames. The pump reads the body as it arrives, so a test
 * awaits the next frame instead of the end of a stream that stays open.
 */
async function open(path) {
  const response = await fetch(`${origin}${path}`, {
    headers: { accept: 'text/event-stream' },
  });
  const reader = response.body?.getReader();
  const decoder = new TextDecoder();
  const frames = [];
  let buffer = '';
  let ended = reader === undefined;
  const pump = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        for (;;) {
          const end = buffer.indexOf('\n\n');
          if (end < 0) break;
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const type = /^event: (.+)$/m.exec(block)?.[1] ?? 'message';
          const data = /^data: (.+)$/m.exec(block)?.[1];
          // The `retry` frame carries no data and is not an event.
          if (data !== undefined) frames.push({ type, data: JSON.parse(data) });
        }
      }
    } catch {
      // A cancelled reader ends the stream too.
    } finally {
      ended = true;
    }
  })();
  const stream = {
    status: response.status,
    contentType: response.headers.get('content-type'),
    cacheControl: response.headers.get('cache-control'),
    frames,
    get ended() {
      return ended;
    },
    /** The next frame, or null when the body ended. */
    async next(ms = 3000) {
      const limit = Date.now() + ms;
      while (!frames.length) {
        if (ended) return null;
        if (Date.now() > limit) throw new Error('The stream sent no frame.');
        await wait(10);
      }
      return frames.shift();
    },
    /** True once the body ends, within `ms`. */
    async end(ms = 3000) {
      const limit = Date.now() + ms;
      while (!ended && Date.now() < limit) await wait(10);
      return ended;
    },
    close() {
      void reader?.cancel().catch(() => undefined);
      void pump.catch(() => undefined);
    },
  };
  openStreams.push(stream);
  return stream;
}

/** One plain answer, for a route that refuses the stream before it starts. */
async function answer(path, ms = 3000) {
  // A route that wrongly opens a stream would hold the body open, so bound the read.
  const response = await fetch(`${origin}${path}`, {
    headers: { accept: 'text/event-stream' },
    signal: AbortSignal.timeout(ms),
  });
  return { status: response.status, body: await response.json() };
}

/** Name one test's caller, rows, and audit store. */
function arrange(db, actions) {
  activeDb = db;
  currentSession = session(actions);
  auditEvents = [];
  authorizeCalls = [];
  fanout.feeds.splice(0);
}

test('one stream carries the job feed and the device feed of a caller with devices:read', async () => {
  const db = database([
    ['cc.job_reader', jobReader()],
    ['cc.read_device_sync', [{ result: syncState() }]],
    ['cc.job_visible', [{ visible: true }]],
    ['cc.read_user_sync', userDenied],
  ]);
  arrange(db, ['jobs:read', 'devices:read']);

  const stream = await open('/api/events');

  assert.equal(stream.status, 200);
  assert.equal(stream.contentType, 'text/event-stream; charset=utf-8');
  assert.equal(stream.cacheControl, 'no-store');
  // Both feeds of the customer are subscribed before the stream writes its first byte.
  assert.deepEqual(
    fanout.feeds.map((feed) => feed.channel),
    [jobEventsChannel(CUSTOMER), entityEventsChannel(CUSTOMER)],
  );
  // The device feed opens under devices:read for the customer of the job feed.
  assert.deepEqual(authorizeCalls, [['devices:read']]);

  fanout.publish(jobEventsChannel(CUSTOMER), jobChanged);
  assert.deepEqual(await stream.next(), {
    type: 'job-changed',
    data: jobChanged,
  });

  fanout.publish(entityEventsChannel(CUSTOMER), entityBatch);
  assert.deepEqual(await stream.next(), {
    type: 'entity-batch',
    data: {
      type: 'entity-batch',
      entityType: 'device',
      ids: ['device-1'],
      removedIds: [],
    },
  });

  fanout.publish(entityEventsChannel(CUSTOMER), finishedJob);
  assert.deepEqual(await stream.next(), {
    type: 'job-finished',
    data: { type: 'job-finished', failure: 'quota' },
  });

  const sync = syncState();
  fanout.publish(entityEventsChannel(CUSTOMER), {
    type: 'full-sync',
    entityType: 'device',
    sync,
  });
  assert.deepEqual(await stream.next(), {
    type: 'full-sync',
    data: { type: 'full-sync', entityType: 'device', sync },
  });

  // A user refresh shares the channel, and the Devices feed drops its events.
  fanout.publish(entityEventsChannel(CUSTOMER), userBatch);
  fanout.publish(entityEventsChannel(CUSTOMER), userFinishedJob);
  fanout.publish(entityEventsChannel(CUSTOMER), {
    type: 'full-sync',
    entityType: 'user',
    sync: userSyncState,
  });
  fanout.publish(entityEventsChannel(CUSTOMER), entityBatch);
  assert.deepEqual(
    await stream.next(),
    {
      type: 'entity-batch',
      data: {
        type: 'entity-batch',
        entityType: 'device',
        ids: ['device-1'],
        removedIds: [],
      },
    },
    'The next device event arrives after the user events.',
  );
});

test('a caller without devices:read receives the job feed alone when the sync read denies it', async () => {
  // PostgreSQL raises 42501 from cc.read_device_sync through cc.entity_job_reader for a caller without
  // devices:read, and DevicesService answers it with ForbiddenException.
  const db = database([
    ['cc.job_reader', jobReader()],
    [
      'cc.read_device_sync',
      () => {
        throw Object.assign(new Error('Device read authority is required.'), {
          code: '42501',
        });
      },
    ],
    ['cc.read_user_sync', userDenied],
  ]);
  arrange(db, ['jobs:read']);

  const stream = await open('/api/events');

  assert.equal(stream.status, 200);
  // Only the job channel is subscribed.
  assert.deepEqual(
    fanout.feeds.map((feed) => feed.channel),
    [jobEventsChannel(CUSTOMER)],
  );
  // The protected read denies the caller before the audit rule runs, as the Devices stream does.
  assert.deepEqual(authorizeCalls, []);
  assert.deepEqual(auditEvents, []);
  assert.equal(
    stream.ended,
    false,
    'The refused device open leaves the stream open.',
  );

  // An entity event reaches no caller on this stream. The job event after it still arrives.
  fanout.publish(entityEventsChannel(CUSTOMER), entityBatch);
  fanout.publish(jobEventsChannel(CUSTOMER), jobChanged);
  assert.deepEqual(await stream.next(), {
    type: 'job-changed',
    data: jobChanged,
  });
  assert.equal(stream.ended, false, 'The job-only stream stays open.');
});

test('a jobs:manage-only caller receives the job feed alone', async () => {
  // cc.job_reader admits jobs:manage, so this caller opens the job feed. cc.entity_job_reader still
  // denies the protected sync read of the device feed.
  const db = database([
    ['cc.job_reader', jobReader()],
    [
      'cc.read_device_sync',
      () => {
        throw Object.assign(new Error('Device read authority is required.'), {
          code: '42501',
        });
      },
    ],
    ['cc.read_user_sync', userDenied],
  ]);
  arrange(db, ['jobs:manage']);

  const stream = await open('/api/events');

  assert.equal(stream.status, 200);
  assert.deepEqual(
    fanout.feeds.map((feed) => feed.channel),
    [jobEventsChannel(CUSTOMER)],
  );
  assert.deepEqual(authorizeCalls, []);

  // jobs:manage holds the visibility of every job, so another requester's event arrives unchanged.
  const otherJob = { ...jobChanged, requestedBy: REQUESTER };
  fanout.publish(jobEventsChannel(CUSTOMER), otherJob);
  assert.deepEqual(await stream.next(), {
    type: 'job-changed',
    data: otherJob,
  });
  assert.equal(stream.ended, false, 'The job-only stream stays open.');
  assert.equal(
    db.calls.some(([text]) => text.includes('cc.job_visible')),
    false,
    'A coverage-all jobs:manage holder forwards every job event without a read.',
  );
});

test('an audit:read caller opens the job feed and receives every job-changed event', async () => {
  const db = database([
    ['cc.job_reader', jobReader()],
    ['cc.audit_reader', auditReader()],
    ['cc.read_device_sync', deviceDenied],
    ['cc.read_user_sync', userDenied],
  ]);
  arrange(db, []);
  currentSession = auditSession();

  const stream = await open('/api/events');

  assert.equal(stream.status, 200);
  // No entity feed opens: the audit grant carries no devices:read or users:read coverage.
  assert.deepEqual(
    fanout.feeds.map((feed) => feed.channel),
    [jobEventsChannel(CUSTOMER)],
  );
  assert.deepEqual(authorizeCalls, []);

  // Every job-changed event reaches the audit caller, whatever its requester.
  const otherJob = { ...jobChanged, requestedBy: REQUESTER };
  fanout.publish(jobEventsChannel(CUSTOMER), otherJob);
  assert.deepEqual(await stream.next(), {
    type: 'job-changed',
    data: otherJob,
  });
  assert.equal(stream.ended, false, 'The job-only stream stays open.');
  assert.equal(
    db.calls.some(([text]) => text.includes('cc.job_visible')),
    false,
    'The job feed forwards the event without a visibility read.',
  );
});

test('a customer without a sync receives the job feed alone', async () => {
  const db = database([
    ['cc.job_reader', jobReader()],
    ['cc.read_device_sync', [{ result: null }]],
    ['cc.read_user_sync', userDenied],
  ]);
  arrange(db, ['jobs:read', 'devices:read']);

  const stream = await open('/api/events');

  assert.equal(stream.status, 200);
  assert.deepEqual(
    fanout.feeds.map((feed) => feed.channel),
    [jobEventsChannel(CUSTOMER)],
  );
  // No sync is no device feed, and no refusal of devices:read either.
  assert.deepEqual(authorizeCalls, []);
  assert.deepEqual(auditEvents, []);

  fanout.publish(entityEventsChannel(CUSTOMER), entityBatch);
  fanout.publish(jobEventsChannel(CUSTOMER), jobChanged);
  assert.deepEqual(await stream.next(), {
    type: 'job-changed',
    data: jobChanged,
  });
  assert.equal(stream.ended, false, 'The job-only stream stays open.');
});

test('a sync of another customer leaves the device feed out', async () => {
  const db = database([
    ['cc.job_reader', jobReader()],
    ['cc.read_device_sync', [{ result: syncState(OTHER) }]],
    ['cc.read_user_sync', userDenied],
  ]);
  arrange(db, ['jobs:read', 'devices:read']);

  const stream = await open('/api/events');

  assert.equal(stream.status, 200);
  // The stream never reads the entity channel of another customer.
  assert.deepEqual(
    fanout.feeds.map((feed) => feed.channel),
    [jobEventsChannel(CUSTOMER)],
  );
  assert.deepEqual(authorizeCalls, []);
});

test('a failed device open refuses the stream', async () => {
  const db = database([
    ['cc.job_reader', jobReader()],
    [
      'cc.read_device_sync',
      () => {
        throw Object.assign(new Error('store down'), { code: '08006' });
      },
    ],
  ]);
  arrange(db, ['jobs:read', 'devices:read']);

  const refused = await answer('/api/events');

  assert.equal(refused.status, 503);
  assert.deepEqual(refused.body, { reason: 'device-store-unavailable' });
  assert.deepEqual(fanout.feeds, [], 'A refused stream subscribes nothing.');
});

test('a caller that the Jobs stream refuses receives the same refusal', async () => {
  const db = database([['cc.job_reader', jobReader([])]]);
  arrange(db, ['jobs:read', 'devices:read']);

  const refused = await answer('/api/events');

  assert.equal(refused.status, 503);
  assert.deepEqual(refused.body, { reason: 'connection-required' });
  assert.deepEqual(fanout.feeds, [], 'A refused stream subscribes nothing.');
});

test('a failed job read ends the stream', async () => {
  const db = database([
    ['cc.job_reader', jobReader()],
    ['cc.read_device_sync', [{ result: syncState() }]],
    [
      'cc.job_visible',
      () => {
        throw new Error('store down');
      },
    ],
    ['cc.read_user_sync', userDenied],
  ]);
  // The caller has no jobs:read, so the job feed decides each event with one read.
  arrange(db, ['devices:read']);

  const stream = await open('/api/events');
  assert.equal(stream.status, 200);

  fanout.publish(jobEventsChannel(CUSTOMER), jobChanged);

  assert.equal(await stream.end(), true, 'The failed read ends the stream.');
  assert.deepEqual(
    stream.frames,
    [],
    'The job feed sends no event after a failed read.',
  );
  assert.deepEqual(fanout.feeds, [], 'Both feeds leave the stream.');
});

test('a failed device read sends no job-finished frame and ends the stream', async () => {
  const db = database([
    ['cc.job_reader', jobReader()],
    ['cc.read_device_sync', [{ result: syncState() }]],
    [
      'FROM cc.jobs j WHERE j.customer_id',
      () => {
        throw new Error('store down');
      },
    ],
    ['cc.read_user_sync', userDenied],
  ]);
  // The caller reads devices and no jobs, so the failure of a finished job needs a read.
  arrange(db, ['devices:read']);

  const stream = await open('/api/events');
  assert.equal(stream.status, 200);

  fanout.publish(entityEventsChannel(CUSTOMER), finishedJob);

  // The read fails, so the caller that reads its own jobs receives no frame of that job.
  assert.equal(await stream.end(), true, 'The failed read ends the stream.');
  assert.deepEqual(
    stream.frames,
    [],
    'The stream sends no job-finished frame and no null failure.',
  );
  assert.deepEqual(fanout.feeds, [], 'Both feeds leave the stream.');
});

test('a caller without users:read receives no user event', async () => {
  // The device feed subscribes the entity channel. The users feed is left out before authorize.
  const db = database([
    ['cc.job_reader', jobReader()],
    ['cc.read_device_sync', [{ result: syncState() }]],
    ['cc.read_user_sync', userDenied],
  ]);
  arrange(db, ['jobs:read', 'devices:read']);

  const stream = await open('/api/events');

  assert.equal(stream.status, 200);
  assert.deepEqual(
    fanout.feeds.map((feed) => feed.channel),
    [jobEventsChannel(CUSTOMER), entityEventsChannel(CUSTOMER)],
  );
  assert.deepEqual(authorizeCalls, [['devices:read']]);

  // A user batch, a user job, and a user sync reach no frame of this stream.
  fanout.publish(entityEventsChannel(CUSTOMER), userBatch);
  fanout.publish(entityEventsChannel(CUSTOMER), userFinishedJob);
  fanout.publish(entityEventsChannel(CUSTOMER), {
    type: 'full-sync',
    entityType: 'user',
    sync: userSyncState,
  });
  // The device event after them still arrives.
  fanout.publish(entityEventsChannel(CUSTOMER), entityBatch);
  assert.deepEqual(
    await stream.next(),
    {
      type: 'entity-batch',
      data: {
        type: 'entity-batch',
        entityType: 'device',
        ids: ['device-1'],
        removedIds: [],
      },
    },
    'The next device event arrives after the user events.',
  );
  assert.equal(stream.ended, false, 'The device feed stays open.');
});

test('a caller with users:read receives the users feed and no device event', async () => {
  const db = database([
    ['cc.job_reader', jobReader()],
    ['cc.read_device_sync', deviceDenied],
    ['cc.read_user_sync', [{ result: userSyncState }]],
    ['FROM cc.jobs j WHERE j.customer_id', [{ failure: 'quota' }]],
  ]);
  // The caller reads users and no jobs or devices, so the job visibility rule decides the failure.
  arrange(db, ['users:read']);

  const stream = await open('/api/events');

  assert.equal(stream.status, 200);
  assert.deepEqual(
    fanout.feeds.map((feed) => feed.channel),
    [jobEventsChannel(CUSTOMER), entityEventsChannel(CUSTOMER)],
  );
  // The device feed is left out before authorize. The users feed opens under users:read.
  assert.deepEqual(authorizeCalls, [['users:read']]);

  fanout.publish(entityEventsChannel(CUSTOMER), userBatch);
  assert.deepEqual(
    await stream.next(),
    {
      type: 'entity-batch',
      data: {
        type: 'entity-batch',
        entityType: 'user',
        ids: ['user-1'],
        removedIds: [],
      },
    },
    'Every users feed event names the user entity type.',
  );

  fanout.publish(entityEventsChannel(CUSTOMER), userFinishedJob);
  assert.deepEqual(await stream.next(), {
    type: 'job-finished',
    data: { type: 'job-finished', entityType: 'user', failure: 'quota' },
  });

  fanout.publish(entityEventsChannel(CUSTOMER), {
    type: 'full-sync',
    entityType: 'user',
    sync: userSyncState,
  });
  assert.deepEqual(await stream.next(), {
    type: 'full-sync',
    data: {
      type: 'full-sync',
      entityType: 'user',
      sync: userSyncState,
    },
  });

  // A device event stays off the users feed, and the next user event still arrives.
  fanout.publish(entityEventsChannel(CUSTOMER), entityBatch);
  fanout.publish(entityEventsChannel(CUSTOMER), userBatch);
  assert.deepEqual(await stream.next(), {
    type: 'entity-batch',
    data: {
      type: 'entity-batch',
      entityType: 'user',
      ids: ['user-1'],
      removedIds: [],
    },
  });
  assert.equal(stream.ended, false, 'The users feed stays open.');
});

test('a users:read-only caller receives the job-changed event of its own job alone', async () => {
  const ownJob = { ...jobChanged, requestedBy: ACTOR };
  const otherJob = {
    ...jobChanged,
    jobId: '55555555-5555-4555-8555-555555555555',
    displayId: 'UPD-007',
    requestedBy: REQUESTER,
  };
  const db = database([
    ['cc.job_reader', jobReader()],
    ['cc.read_device_sync', deviceDenied],
    ['cc.read_user_sync', [{ result: userSyncState }]],
    // The job feed asks by job ID: the job of the caller's own event passes, another job does not.
    [
      'cc.job_visible',
      (values) => (values[3] === JOB_ID ? [{ visible: true }] : []),
    ],
  ]);
  arrange(db, ['users:read']);

  const stream = await open('/api/events');

  assert.equal(stream.status, 200);
  assert.deepEqual(
    fanout.feeds.map((feed) => feed.channel),
    [jobEventsChannel(CUSTOMER), entityEventsChannel(CUSTOMER)],
    'The stream carries the job feed and the users feed.',
  );

  // The event of another requester reaches no frame, and the caller's own event follows it.
  fanout.publish(jobEventsChannel(CUSTOMER), otherJob);
  fanout.publish(jobEventsChannel(CUSTOMER), ownJob);
  assert.deepEqual(await stream.next(), {
    type: 'job-changed',
    data: ownJob,
  });
  assert.equal(stream.ended, false, 'The job feed stays open.');
});

test('a scoped job feed sends one frame for another person job in view and none for a hidden job', async () => {
  const otherInView = {
    ...jobChanged,
    jobId: '66666666-6666-4666-8666-666666666666',
    displayId: 'UPD-008',
    requestedBy: REQUESTER,
  };
  const hidden = {
    ...jobChanged,
    jobId: '77777777-7777-4777-8777-777777777777',
    displayId: 'UPD-009',
    requestedBy: REQUESTER,
  };
  const asked = [];
  const db = database([
    ['cc.job_reader', jobReader()],
    [
      'cc.job_visible',
      (values) => {
        asked.push(values[3]);
        return values[3] === otherInView.jobId ? [{ visible: true }] : [];
      },
    ],
    ['cc.read_device_sync', deviceDenied],
    ['cc.read_user_sync', userDenied],
  ]);
  arrange(db, ['jobs:read']);
  currentSession = session(['jobs:read']);
  currentSession.identity.assetCoverage = [
    { action: 'jobs:read', coverage: 'scoped' },
  ];

  const stream = await open('/api/events');

  assert.equal(stream.status, 200);
  fanout.publish(jobEventsChannel(CUSTOMER), hidden);
  fanout.publish(jobEventsChannel(CUSTOMER), otherInView);
  assert.deepEqual(await stream.next(), {
    type: 'job-changed',
    data: otherInView,
  });
  assert.deepEqual(asked, [hidden.jobId, otherInView.jobId]);
  assert.equal(stream.ended, false, 'The hidden event leaves the stream open.');
});

test('a failed job visibility read for a scoped feed sends no frame and ends the stream', async () => {
  const db = database([
    ['cc.job_reader', jobReader()],
    [
      'cc.job_visible',
      () => {
        throw new Error('store down');
      },
    ],
    ['cc.read_device_sync', deviceDenied],
    ['cc.read_user_sync', userDenied],
  ]);
  arrange(db, ['jobs:read']);
  currentSession = session(['jobs:read']);
  currentSession.identity.assetCoverage = [
    { action: 'jobs:read', coverage: 'scoped' },
  ];

  const stream = await open('/api/events');
  assert.equal(stream.status, 200);
  fanout.publish(jobEventsChannel(CUSTOMER), jobChanged);

  assert.equal(await stream.end(), true, 'The failed read ends the stream.');
  assert.deepEqual(stream.frames, [], 'The failure sends no job frame.');
});

test('one stream carries both feeds and each forwards its own entity type', async () => {
  const db = database([
    ['cc.job_reader', jobReader()],
    ['cc.read_device_sync', [{ result: syncState() }]],
    ['cc.read_user_sync', [{ result: userSyncState }]],
  ]);
  arrange(db, ['jobs:read', 'devices:read', 'users:read']);

  const stream = await open('/api/events');

  assert.equal(stream.status, 200);
  // Both feeds subscribe the one entity channel.
  assert.deepEqual(
    fanout.feeds.map((feed) => feed.channel),
    [
      jobEventsChannel(CUSTOMER),
      entityEventsChannel(CUSTOMER),
      entityEventsChannel(CUSTOMER),
    ],
  );
  assert.deepEqual(authorizeCalls, [['devices:read'], ['users:read']]);

  // A device batch reaches the device feed alone, and a user batch the users feed alone.
  fanout.publish(entityEventsChannel(CUSTOMER), userBatch);
  fanout.publish(entityEventsChannel(CUSTOMER), entityBatch);
  assert.deepEqual(await stream.next(), {
    type: 'entity-batch',
    data: {
      type: 'entity-batch',
      entityType: 'user',
      ids: ['user-1'],
      removedIds: [],
    },
  });
  assert.deepEqual(await stream.next(), {
    type: 'entity-batch',
    data: {
      type: 'entity-batch',
      entityType: 'device',
      ids: ['device-1'],
      removedIds: [],
    },
  });
  assert.equal(stream.ended, false, 'Both feeds stay open.');
});

test('a failed user read refuses the stream', async () => {
  const db = database([
    ['cc.job_reader', jobReader()],
    ['cc.read_device_sync', deviceDenied],
    [
      'cc.read_user_sync',
      () => {
        throw Object.assign(new Error('store down'), { code: '08006' });
      },
    ],
  ]);
  arrange(db, ['jobs:read', 'users:read']);

  const refused = await answer('/api/events');

  assert.equal(refused.status, 503);
  assert.deepEqual(refused.body, { reason: 'user-store-unavailable' });
  assert.deepEqual(fanout.feeds, [], 'A refused stream subscribes nothing.');
});

test('a user sync of another customer leaves the users feed out', async () => {
  const db = database([
    ['cc.job_reader', jobReader()],
    ['cc.read_device_sync', deviceDenied],
    [
      'cc.read_user_sync',
      [{ result: { ...userSyncState, customerId: OTHER } }],
    ],
  ]);
  arrange(db, ['jobs:read', 'users:read']);

  const stream = await open('/api/events');

  assert.equal(stream.status, 200);
  // The stream never reads the entity channel of another customer.
  assert.deepEqual(
    fanout.feeds.map((feed) => feed.channel),
    [jobEventsChannel(CUSTOMER)],
  );
  assert.deepEqual(authorizeCalls, []);
});

test('a customer without a user sync receives no user event', async () => {
  const db = database([
    ['cc.job_reader', jobReader()],
    ['cc.read_device_sync', deviceDenied],
    ['cc.read_user_sync', [{ result: null }]],
  ]);
  arrange(db, ['jobs:read', 'users:read']);

  const stream = await open('/api/events');

  assert.equal(stream.status, 200);
  assert.deepEqual(
    fanout.feeds.map((feed) => feed.channel),
    [jobEventsChannel(CUSTOMER)],
  );
  assert.deepEqual(authorizeCalls, []);

  fanout.publish(entityEventsChannel(CUSTOMER), userBatch);
  fanout.publish(jobEventsChannel(CUSTOMER), jobChanged);
  assert.deepEqual(await stream.next(), {
    type: 'job-changed',
    data: jobChanged,
  });
  assert.equal(stream.ended, false, 'The job-only stream stays open.');
});

test('a devices:read-only caller receives no user event', async () => {
  // The caller opens the job feed through devices:read. cc.read_user_sync refuses the sync read,
  // so the users feed is left out before its coverage rule runs.
  const db = database([
    ['cc.job_reader', jobReader()],
    ['cc.read_device_sync', [{ result: syncState() }]],
    ['cc.read_user_sync', userDenied],
  ]);
  arrange(db, ['devices:read']);

  const stream = await open('/api/events');

  assert.equal(stream.status, 200);
  assert.deepEqual(
    fanout.feeds.map((feed) => feed.channel),
    [jobEventsChannel(CUSTOMER), entityEventsChannel(CUSTOMER)],
    'The stream carries the job feed and the device feed alone.',
  );
  assert.deepEqual(authorizeCalls, [['devices:read']]);
  assert.equal(
    authorizeCalls.some(([action]) => action === 'users:read'),
    false,
    'The refused users feed never authorizes users:read.',
  );

  // A user batch reaches no frame, and the device batch after it still arrives.
  fanout.publish(entityEventsChannel(CUSTOMER), userBatch);
  fanout.publish(entityEventsChannel(CUSTOMER), entityBatch);
  assert.deepEqual(await stream.next(), {
    type: 'entity-batch',
    data: {
      type: 'entity-batch',
      entityType: 'device',
      ids: ['device-1'],
      removedIds: [],
    },
  });
  assert.equal(stream.ended, false, 'The device feed stays open.');
});

test('a caller without a read action is refused and subscribes nothing', async () => {
  const db = database([
    ['cc.job_reader', jobReader()],
    ['cc.read_user_sync', userDenied],
    ['cc.audit_reader', auditDenied],
  ]);
  arrange(db, []);

  const refused = await answer('/api/events');

  assert.equal(refused.status, 403);
  assert.deepEqual(refused.body, { reason: 'forbidden' });
  assert.deepEqual(fanout.feeds, [], 'A refused stream subscribes nothing.');
});

test('a users:read-only caller without a connection is refused', async () => {
  // The Jobs gate refuses the caller, and cc.read_user_sync answers null without a connection.
  const db = database([
    ['cc.job_reader', jobReader()],
    ['cc.read_user_sync', [{ result: null }]],
  ]);
  arrange(db, ['users:read']);

  const refused = await answer('/api/events');

  assert.equal(refused.status, 503);
  assert.deepEqual(refused.body, { reason: 'connection-required' });
  assert.deepEqual(fanout.feeds, [], 'A refused stream subscribes nothing.');
});
