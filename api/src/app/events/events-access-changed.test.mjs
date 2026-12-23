import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { ForbiddenException } from '@nestjs/common';
import esbuild from 'esbuild';

/**
 * The `access-changed` frame of OU slice S1 (S1 design 3.4 items 5 to 8, EC16).
 *
 * The ping compares the opening permission version and scope revision before `jobs.customer`,
 * before every feed check, and before the omitted feed probes. A changed counter writes one
 * `access-changed` frame and ends the stream. An unchanged counter keeps the base ping.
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
const ACTOR = '44444444-4444-4444-8444-444444444444';
const PING_MS = 25_000;

const syncState = () => ({
  customerId: CUSTOMER,
  generation: 1,
  status: 'ready',
  observedAt: new Date(Date.now() - 60_000).toISOString(),
  deviceCount: 10,
  failure: null,
  telemetryFailure: null,
  startedAt: new Date(Date.now() - 120_000).toISOString(),
  checkedAt: new Date(Date.now() - 60_000).toISOString(),
  stale: false,
});

const userSyncState = () => ({
  customerId: CUSTOMER,
  generation: 1,
  status: 'ready',
  observedAt: new Date(Date.now() - 60_000).toISOString(),
  userCount: 4,
  failure: null,
  startedAt: new Date(Date.now() - 120_000).toISOString(),
  checkedAt: new Date(Date.now() - 60_000).toISOString(),
  stale: false,
});

/** A session at one permission version, one scope revision, and one device coverage. */
const session = (
  permissionVersion,
  scopeRevision,
  everyJob = false,
  deviceCoverage = 'all',
) => ({
  identity: {
    id: ACTOR,
    displayName: 'Grace Hopper',
    permissions: ['identity:read'],
    permissionVersion,
    grants: everyJob
      ? [
          {
            action: 'jobs:read',
            scope: { kind: 'district', customerId: CUSTOMER },
          },
        ]
      : [],
    assetCoverage: [
      ...(deviceCoverage === null
        ? []
        : [{ action: 'devices:read', coverage: deviceCoverage }]),
      ...(everyJob ? [{ action: 'jobs:read', coverage: 'all' }] : []),
    ],
    scopeRevision,
    preferences: { theme: 'system', navigationCollapsed: false },
  },
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  csrfToken: 'a'.repeat(64),
});

/** A Users reader: users:read coverage, and no Jobs or Devices read. */
const usersReader = (permissionVersion, scopeRevision) => {
  const reader = session(permissionVersion, scopeRevision, false, null);
  reader.identity.assetCoverage = [{ action: 'users:read', coverage: 'all' }];
  return reader;
};

/** An Audit reader: audit:read at platform scope, and no Jobs, Devices, or Users read. */
const auditReader = (permissionVersion, scopeRevision) => {
  const reader = session(permissionVersion, scopeRevision, false, null);
  reader.identity.grants = [
    { action: 'audit:read', scope: { kind: 'platform' } },
  ];
  return reader;
};

/** A scoped Jobs reader: jobs:read at district scope with scoped coverage. */
const scopedJobsReader = (permissionVersion, scopeRevision) => {
  const reader = session(permissionVersion, scopeRevision, false, null);
  reader.identity.grants = [
    {
      action: 'jobs:read',
      scope: { kind: 'district', customerId: CUSTOMER },
    },
  ];
  reader.identity.assetCoverage = [{ action: 'jobs:read', coverage: 'scoped' }];
  return reader;
};

const scopedJobEvent = {
  type: 'job-changed',
  jobId: '55555555-5555-4555-8555-555555555555',
  displayId: 'UPD-006',
  revision: 3,
  requestedBy: ACTOR,
};

/** Publish one job-changed event into every captured listener, as the fanout does. */
const publishJobEvent = () => {
  for (const listener of [...feeds]) {
    const parsed = listener.parse(JSON.stringify(scopedJobEvent));
    if (parsed !== null) listener.event(parsed);
  }
};

/** The answers of the production services, named by the next test. */
const state = {
  /** The session of the opening request, which the guard sets. */
  opening: session(5, 1),
  /** The session that `authenticate` answers on the ping. */
  next: null,
  /** The refusal of `authenticate`, if any. */
  error: null,
  /** Whether the customer has a device sync and a user sync. */
  device: true,
  users: false,
  /** True when a revoke removes users:read, so the fallback read refuses. */
  usersRefused: false,
  /** The job visibility answer of the scoped job feed, when a case supplies one. */
  jobVisible: null,
};

const calls = {
  sync: 0,
  readScope: 0,
  authenticate: 0,
  customer: 0,
  visible: 0,
};

const devices = {
  async sync(seen = state.opening) {
    calls.sync += 1;
    // The protected sync read refuses a caller without the read coverage, so the feed stays out.
    if (
      !seen.identity.assetCoverage.some(
        (entry) => entry.action === 'devices:read',
      )
    )
      return null;
    return state.device ? syncState() : null;
  },
  async readScope() {
    calls.readScope += 1;
    return { coverage: 'all' };
  },
  async scopedIds(_scope, _customer, ids) {
    return ids;
  },
  async scopedSync(_session, sync) {
    return sync;
  },
  jobVisibility: () => false,
  async jobFailure() {
    return null;
  },
};

const users = {
  async sync() {
    // A revoke of users:read makes cc.read_user_sync raise 42501.
    if (state.usersRefused)
      throw new ForbiddenException({ reason: 'forbidden' });
    return state.users ? userSyncState() : null;
  },
  async readScope() {
    return { coverage: 'all' };
  },
  async scopedIds(_scope, _customer, ids) {
    return ids;
  },
  async scopedSync(_session, sync) {
    return sync;
  },
};

const jobs = {
  async customer(seen) {
    calls.customer += 1;
    // cc.job_reader admits jobs:read, jobs:manage, or devices:read alone (039-ou-scoped-access).
    const covered =
      seen.identity.grants.some((grant) =>
        ['jobs:read', 'jobs:manage'].includes(grant.action),
      ) ||
      seen.identity.assetCoverage.some(
        (entry) => entry.action === 'devices:read',
      );
    if (!covered) throw new ForbiddenException({ reason: 'forbidden' });
    return CUSTOMER;
  },
  async auditCustomer(seen) {
    // cc.audit_reader admits audit:read at platform scope and refuses every other caller.
    if (
      !seen.identity.grants.some(
        (grant) =>
          grant.action === 'audit:read' && grant.scope.kind === 'platform',
      )
    )
      throw new ForbiddenException({ reason: 'forbidden' });
    return CUSTOMER;
  },
  async visible(seen, _customerId, jobId) {
    calls.visible += 1;
    return state.jobVisible ? state.jobVisible(seen, jobId) : true;
  },
};

const auth = {
  async authenticate() {
    calls.authenticate += 1;
    if (state.error) throw state.error;
    return state.next ?? state.opening;
  },
  async authorizeCoverage() {
    return 'all';
  },
  async authorize() {
    return undefined;
  },
};

let app;
let origin;
const openStreams = [];
/** The fanout listeners of the open streams, as the production controller registers them. */
const feeds = [];

before(async () => {
  const controllerModule = await import('./events.controller.ts');
  const guardModule = await import('../auth/auth.guard.ts');
  const { EventsController } = controllerModule;
  const { ApplicationExceptionFilter, securityHeaders } = await import(
    '../security.ts'
  );
  const { AuthGuard } = guardModule;
  const { JobsService } = await import('../jobs/jobs.service.ts');
  const { DevicesService } = await import('../devices/devices.service.ts');
  const { UsersService } = await import('../users/users.service.ts');
  const { AuthService } = await import('../auth/auth.service.ts');
  const { DeviceEventsService } = await import(
    '../devices/device-events.service.ts'
  );

  class TestConfiguration {}
  class EventsModule {}
  Module({
    controllers: [EventsController],
    providers: [
      { provide: JobsService, useValue: jobs },
      { provide: DevicesService, useValue: devices },
      { provide: UsersService, useValue: users },
      { provide: AuthService, useValue: auth },
      {
        provide: DeviceEventsService,
        useValue: {
          fanout: {
            listen: async (_customerId, listener) => {
              feeds.push(listener);
              return async () => {
                const index = feeds.indexOf(listener);
                if (index >= 0) feeds.splice(index, 1);
              };
            },
          },
        },
      },
      { provide: TestConfiguration, useValue: { deployment: { phase: 3 } } },
    ],
  })(EventsModule);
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

  const moduleRef = await Test.createTestingModule({ imports: [EventsModule] })
    .overrideGuard(AuthGuard)
    .useValue({
      canActivate: (context) => {
        context.switchToHttp().getRequest().session = state.opening;
        return true;
      },
    })
    .compile();
  app = moduleRef.createNestApplication({ logger: false });
  app.use(securityHeaders);
  app.useGlobalFilters(new ApplicationExceptionFilter());
  await app.listen(0, '127.0.0.1');
  origin = `http://127.0.0.1:${app.getHttpServer().address().port}`;
});

after(async () => {
  for (const stream of openStreams.splice(0)) stream.close();
  app?.getHttpServer().closeAllConnections?.();
  await app?.close();
});

/** Open the one event stream and collect its frames as they arrive. */
async function open() {
  const response = await fetch(`${origin}/api/events`, {
    headers: { accept: 'text/event-stream' },
  });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const frames = [];
  let buffer = '';
  let ended = false;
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
    frames,
    get ended() {
      return ended;
    },
    /** The next frame, or null when the body ended. */
    async next(ms = 2000) {
      const limit = Date.now() + ms;
      while (!frames.length) {
        if (ended) return null;
        if (Date.now() > limit) return null;
        await wait(10);
      }
      return frames.shift();
    },
    /** The frame after the stream ends, or null when it stays open. */
    async endedAfter(ms = 200) {
      const limit = Date.now() + ms;
      while (!ended) {
        if (Date.now() > limit) return false;
        await wait(10);
      }
      await pump;
      return true;
    },
    close() {
      void reader.cancel().catch(() => undefined);
    },
  };
  openStreams.push(stream);
  return stream;
}

/** Reset the service answers and the call counts before each case. */
function reset(overrides = {}) {
  state.opening = session(5, 1);
  state.next = null;
  state.error = null;
  state.device = true;
  state.users = false;
  state.usersRefused = false;
  state.jobVisible = null;
  feeds.splice(0);
  Object.assign(state, overrides);
  for (const name of Object.keys(calls)) calls[name] = 0;
}

test('S1: a changed permissionVersion and a changed scopeRevision answer accessChanged first', async () => {
  const { recheckJobStream } = await import('../jobs/jobs-stream.ts');
  // The scoped check needs both counters; the stream check compares them before any read.
  for (const changed of [session(6, 1), session(5, 2)]) {
    const asked = [];
    const checked = await recheckJobStream({
      auth: { authenticate: async () => changed },
      jobs: {
        customer: async () => {
          asked.push('customer');
          return CUSTOMER;
        },
      },
      cookie: 'sid=abc',
      correlationId: 'correlation-1',
      customerId: CUSTOMER,
      everyJob: false,
      opening: { permissionVersion: 5, scopeRevision: 1 },
    });
    assert.deepEqual(checked, {
      allowed: false,
      session: null,
      accessChanged: true,
    });
    assert.deepEqual(asked, []);
  }
});

test('S2: a stream without entity feeds writes one frame and ends', async (context) => {
  context.mock.timers.enable({ apis: ['setInterval'] });
  reset({ device: false, users: false, next: session(6, 1) });
  const stream = await open();
  assert.equal(stream.status, 200);
  assert.equal(await stream.next(), null, 'no frame before the ping');
  context.mock.timers.tick(PING_MS);
  assert.deepEqual(await stream.next(), {
    type: 'access-changed',
    data: { type: 'access-changed' },
  });
  assert.equal(await stream.endedAfter(), true, 'the stream ends');
  // No `ping` frame follows the frame that names the change.
  assert.deepEqual(stream.frames, []);
});

test('S3: an omitted feed that the caller may now open is not probed', async (context) => {
  context.mock.timers.enable({ apis: ['setInterval'] });
  // Preconditions: the opening session reads jobs and holds no devices:read coverage, so the
  // stream leaves the device feed out, and the customer has a sync. The next session holds the
  // coverage and would open the feed: the access gain is real before the ping runs.
  reset({
    device: true,
    users: false,
    opening: session(5, 1, true, null),
    next: session(6, 1),
  });
  assert.equal(
    state.next.identity.assetCoverage.find(
      (entry) => entry.action === 'devices:read',
    )?.coverage,
    'all',
  );
  const wouldOpen = await devices.sync(state.next);
  assert.equal(wouldOpen?.customerId, CUSTOMER);
  calls.sync = 0;
  const stream = await open();
  // The open read the sync once and left the feed out.
  assert.equal(calls.sync, 1, 'the stream carries the job feed alone');
  context.mock.timers.tick(PING_MS);
  assert.equal((await stream.next())?.type, 'access-changed');
  assert.equal(await stream.endedAfter(), true);
  // `canOpenDevice` reads the sync again. The counter check answers before it runs.
  assert.equal(calls.sync, 1);
});

test('S4: an open device feed is not read when the counter changed', async (context) => {
  context.mock.timers.enable({ apis: ['setInterval'] });
  // Preconditions: the device feed opens at coverage `all`, and the next session holds the same
  // read action at coverage `scoped`, so the coverage of the open feed changed.
  reset({ device: true, users: false, next: session(6, 1, false, 'scoped') });
  assert.equal(
    state.next.identity.assetCoverage.find(
      (entry) => entry.action === 'devices:read',
    )?.coverage,
    'scoped',
  );
  const stream = await open();
  assert.ok(calls.sync > 0, 'the device feed opened');
  const atOpen = { sync: calls.sync, scope: calls.readScope };
  context.mock.timers.tick(PING_MS);
  assert.equal((await stream.next())?.type, 'access-changed');
  assert.equal(await stream.endedAfter(), true);
  // The feed check and the omitted feed probe both read the sync and the scope.
  assert.equal(calls.sync, atOpen.sync);
  assert.equal(calls.readScope, atOpen.scope);
});

test('S5: equal counters keep the ping frame at the same period', async (context) => {
  context.mock.timers.enable({ apis: ['setInterval'] });
  reset({ device: false, users: false, next: session(5, 1) });
  const stream = await open();
  context.mock.timers.tick(PING_MS - 1);
  assert.equal(stream.frames.length, 0, 'no frame before the interval');
  context.mock.timers.tick(1);
  assert.deepEqual(await stream.next(), { type: 'ping', data: {} });
  assert.equal(stream.ended, false, 'the stream stays open');
});

test('S5: a refused authenticate ends the stream with no frame', async (context) => {
  context.mock.timers.enable({ apis: ['setInterval'] });
  reset({
    device: false,
    users: false,
    error: Object.assign(new Error('session-expired'), { status: 401 }),
  });
  const stream = await open();
  context.mock.timers.tick(PING_MS);
  assert.equal(await stream.endedAfter(), true);
  assert.deepEqual(stream.frames, []);
});

test('S6: a job visibility change still ends the stream with no frame', async (context) => {
  context.mock.timers.enable({ apis: ['setInterval'] });
  reset({
    device: false,
    users: false,
    opening: session(5, 1, false),
    next: session(5, 1, true),
  });
  const stream = await open();
  context.mock.timers.tick(PING_MS);
  assert.equal(await stream.endedAfter(), true);
  assert.deepEqual(stream.frames, []);
});

test('S6a: an access save raises the permission version; the old stream hides a job and the ping answers access-changed', async (context) => {
  context.mock.timers.enable({ apis: ['setInterval'] });
  reset({
    device: false,
    users: false,
    opening: scopedJobsReader(5, 1),
    next: scopedJobsReader(6, 1),
    jobVisible: (seen) => seen.identity.permissionVersion !== 5,
  });
  const stream = await open();
  publishJobEvent();
  await wait(50);
  assert.equal(
    calls.visible,
    1,
    'The scoped job feed asks the visibility read.',
  );
  assert.deepEqual(stream.frames, [], 'The old session receives no job frame.');
  context.mock.timers.tick(PING_MS);
  assert.deepEqual(await stream.next(), {
    type: 'access-changed',
    data: { type: 'access-changed' },
  });
  assert.equal(
    await stream.endedAfter(),
    true,
    'The stream ends after the frame.',
  );
});

test('S6b: a hierarchy publish raises only the scope revision; the next event uses the new paths and the ping answers access-changed', async (context) => {
  context.mock.timers.enable({ apis: ['setInterval'] });
  let scopePaths = ['/Schools/Smith'];
  reset({
    device: false,
    users: false,
    opening: scopedJobsReader(5, 1),
    next: scopedJobsReader(5, 2),
    jobVisible: (seen) =>
      seen.identity.permissionVersion === 5 &&
      scopePaths.includes('/Schools/Jones'),
  });
  const stream = await open();
  // Before the publish the event path is outside the unit: no frame.
  publishJobEvent();
  await wait(50);
  assert.deepEqual(
    stream.frames,
    [],
    'The event outside the old paths sends no frame.',
  );
  // The hierarchy publish replaces the path of the unit; the same open stream uses it.
  scopePaths = ['/Schools/Jones'];
  publishJobEvent();
  assert.deepEqual(await stream.next(), {
    type: 'job-changed',
    data: scopedJobEvent,
  });
  context.mock.timers.tick(PING_MS);
  assert.deepEqual(await stream.next(), {
    type: 'access-changed',
    data: { type: 'access-changed' },
  });
  assert.equal(
    await stream.endedAfter(),
    true,
    'The stream ends after the frame.',
  );
});

test('S7: a Users reader stays open across two pings and closes when users.sync refuses', async (context) => {
  context.mock.timers.enable({ apis: ['setInterval'] });
  reset({
    device: false,
    users: true,
    opening: usersReader(5, 1),
    next: usersReader(5, 1),
  });
  const stream = await open();
  assert.equal(stream.status, 200);

  // The Jobs gate refuses this caller, so the Users gate names the customer of the stream.
  assert.ok(calls.customer >= 1, 'The opening read asks the Jobs gate first.');
  assert.equal(
    calls.sync,
    1,
    'The device sync read runs and leaves the feed out.',
  );

  context.mock.timers.tick(PING_MS);
  assert.deepEqual(await stream.next(), { type: 'ping', data: {} });
  context.mock.timers.tick(PING_MS);
  assert.deepEqual(await stream.next(), { type: 'ping', data: {} });
  assert.equal(
    stream.ended,
    false,
    'The stream stays open while users:read holds.',
  );

  // A revoke of users:read makes the fallback read refuse, so the next ping ends the stream.
  state.usersRefused = true;
  context.mock.timers.tick(PING_MS);
  assert.equal(
    await stream.endedAfter(),
    true,
    'The stream ends after the refusal.',
  );
  assert.deepEqual(stream.frames, [], 'No frame follows the refusal.');
});

test('S8: an Audit reader stays open across two pings', async (context) => {
  context.mock.timers.enable({ apis: ['setInterval'] });
  reset({
    device: false,
    users: false,
    usersRefused: true,
    opening: auditReader(5, 1),
    next: auditReader(5, 1),
  });
  const stream = await open();
  assert.equal(stream.status, 200);

  // The Jobs and Users gates refuse this caller, so the Audit gate names the customer.
  assert.ok(calls.customer >= 1, 'The opening read asks the Jobs gate first.');

  context.mock.timers.tick(PING_MS);
  assert.deepEqual(await stream.next(), { type: 'ping', data: {} });
  context.mock.timers.tick(PING_MS);
  assert.deepEqual(await stream.next(), { type: 'ping', data: {} });
  assert.equal(
    stream.ended,
    false,
    'The stream stays open while audit:read holds.',
  );
});
