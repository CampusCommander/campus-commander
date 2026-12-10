/**
 * The job-finished wiring of the Events controller (S1 design 3.1 and 3.4; OU design 10.4).
 *
 * The harness builds the real `EventsController` and the real feed rules. The services and the
 * session store are test doubles, so each check names the grants, the session, and the fake
 * answers first. Both entity feeds read the one Devices service, because both entity jobs share
 * `cc.jobs` (S1 design 3.4).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import esbuild from 'esbuild';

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

const { EventsController } = await import('./events.controller.ts');
const { authorizeCoverage } = await import('../auth/authorize-action.ts');
const { FULL_ACCESS } = await import('../entity-kit/entity-scope.ts');
const { seesEveryJob } = await import('../jobs/jobs.ts');

const CUSTOMER = 'C0123456';
const ACTOR = '44444444-4444-4444-8444-444444444444';
const JOB = '33333333-3333-4333-8333-333333333333';

const deviceSync = {
  customerId: CUSTOMER,
  generation: 1,
  status: 'ready',
  observedAt: '2026-12-06T12:00:00.000Z',
  deviceCount: 2,
  failure: null,
  telemetryFailure: null,
  startedAt: '2026-12-06T11:59:00.000Z',
  checkedAt: '2026-12-06T12:00:00.000Z',
  stale: false,
};
const userSync = {
  customerId: CUSTOMER,
  generation: 1,
  status: 'ready',
  observedAt: '2026-12-06T12:00:00.000Z',
  userCount: 3,
  failure: null,
  startedAt: '2026-12-06T11:59:00.000Z',
  checkedAt: '2026-12-06T12:00:00.000Z',
  stale: false,
};

/** One session with the grants and the coverage entries that the case names. */
const session = ({ grants = [], assetCoverage = [] } = {}) => ({
  identity: {
    id: ACTOR,
    displayName: 'Grace Hopper',
    permissions: ['identity:read'],
    permissionVersion: 1,
    grants,
    assetCoverage,
    preferences: { theme: 'system', navigationCollapsed: false },
  },
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  csrfToken: 'a'.repeat(64),
});

/** An SSE response stand-in. */
function sink() {
  const emitter = new EventEmitter();
  const response = {
    chunks: [],
    ended: false,
    headersSent: false,
    writableLength: 0,
    writeHead() {
      response.headersSent = true;
    },
    write(chunk) {
      response.chunks.push(chunk);
      return true;
    },
    end() {
      response.ended = true;
    },
    once: (name, listener) => emitter.once(name, listener),
    disconnect: () => emitter.emit('close'),
  };
  return response;
}

/** Poll until `done()` holds or two seconds pass. */
async function until(done) {
  const deadline = Date.now() + 2_000;
  while (!done() && Date.now() < deadline) await wait(5);
}

const frames = (response) =>
  response.chunks
    .filter((chunk) => chunk.startsWith('event: '))
    .map((chunk) => ({
      name: /^event: (.+)$/m.exec(chunk)?.[1],
      data: JSON.parse(/^data: (.+)$/m.exec(chunk)?.[1] ?? 'null'),
    }));

const finished = (entityType) => ({
  type: 'job-finished',
  job: {
    jobId: JOB,
    customerId: CUSTOMER,
    entityType,
    batchCount: 1,
    completedBatches: 0,
    failedBatches: 1,
    failure: 'quota',
    createdAt: '2026-12-06T12:00:00.000Z',
    finishedAt: '2026-12-06T12:01:00.000Z',
  },
});

/**
 * One open stream of the production controller. Both entity feeds read `visibleJob` on the one
 * Devices service, and the fake answer names the row of the case.
 */
async function open({ reader, answer = async () => null } = {}) {
  const calls = { visibleJob: [], authorize: [] };
  const listeners = [];
  const devices = {
    // The production rule of the controller: a district or platform job grant sees every job.
    jobVisibility: (seen, customerId) => seesEveryJob(seen, customerId),
    visibleJob: async (seen, customerId, jobId) => {
      calls.visibleJob.push([seen, customerId, jobId]);
      return answer(jobId);
    },
    sync: async () => deviceSync,
    readScope: async () => FULL_ACCESS,
    scopedIds: async (_scope, _customerId, ids) => ids,
    scopedSync: async (_seen, sync) => sync,
  };
  const users = {
    sync: async () => userSync,
    readScope: async () => FULL_ACCESS,
    scopedIds: async (_scope, _customerId, ids) => ids,
    scopedSync: async (_seen, sync) => sync,
  };
  const auth = {
    async authorizeCoverage(seen, action, correlationId) {
      calls.authorize.push([action, correlationId]);
      return authorizeCoverage(
        { phase: 3, audit: async () => undefined },
        seen,
        action,
        correlationId,
      );
    },
  };
  const controller = new EventsController(
    { customer: async () => CUSTOMER, visible: async () => true },
    devices,
    users,
    auth,
    {
      fanout: {
        async listen(_customerId, listener) {
          listeners.push(listener);
          return async () => undefined;
        },
      },
    },
    { deployment: { phase: 3 } },
  );
  const response = sink();
  await controller.events(
    { session: reader, headers: {}, correlationId: JOB },
    response,
  );
  assert.equal(response.headersSent, true, 'The stream opens.');
  return { response, listeners, calls };
}

/** A reader of both entities and no job grant. */
const jobReaderOnly = session({
  assetCoverage: [
    { action: 'devices:read', coverage: 'all' },
    { action: 'users:read', coverage: 'all' },
  ],
});
/** The same reader with the district job read of the fixture. */
const everyJobReader = session({
  grants: [
    {
      action: 'jobs:read',
      scope: { kind: 'district', customerId: CUSTOMER },
    },
  ],
  assetCoverage: [
    { action: 'devices:read', coverage: 'all' },
    { action: 'users:read', coverage: 'all' },
  ],
});

test('C1 both feeds read the visible job, and a jobs:read session reads none (S1 design 3.4)', async (t) => {
  // A reader without a job grant: the device feed and the users feed each read the one service.
  const stream = await open({
    reader: jobReaderOnly,
    answer: async () => null,
  });
  t.after(() => stream.response.disconnect());
  const [jobFeed, deviceFeed, userFeed] = stream.listeners;
  assert.ok(jobFeed, 'The job feed subscribes first.');
  assert.ok(deviceFeed, 'The device feed subscribes.');
  assert.ok(userFeed, 'The users feed subscribes.');

  deviceFeed.event(finished('device'));
  await until(() => stream.calls.visibleJob.length >= 1);
  assert.deepEqual(stream.calls.visibleJob, [[jobReaderOnly, CUSTOMER, JOB]]);
  await wait(20);
  assert.deepEqual(
    frames(stream.response),
    [],
    'A null answer sends no frame.',
  );
  assert.equal(stream.response.ended, false, 'The stream stays open.');

  userFeed.event(finished('user'));
  await until(() => stream.calls.visibleJob.length >= 2);
  // The users feed keeps the Devices read, because both entity jobs share cc.jobs.
  assert.deepEqual(stream.calls.visibleJob[1], [jobReaderOnly, CUSTOMER, JOB]);
  await wait(20);
  assert.deepEqual(
    frames(stream.response),
    [],
    'A null answer sends no user frame.',
  );
  assert.equal(stream.response.ended, false, 'The stream stays open.');

  // A jobs:read session receives the event failure without a read.
  const everyJob = await open({
    reader: everyJobReader,
    answer: async () => assert.fail('A jobs holder reads no visible job.'),
  });
  t.after(() => everyJob.response.disconnect());
  const everyJobDeviceFeed = everyJob.listeners[1];
  everyJobDeviceFeed.event(finished('device'));
  await until(() => frames(everyJob.response).length >= 1);
  assert.deepEqual(frames(everyJob.response), [
    { name: 'job-finished', data: { type: 'job-finished', failure: 'quota' } },
  ]);
  assert.deepEqual(everyJob.calls.visibleJob, []);
});
