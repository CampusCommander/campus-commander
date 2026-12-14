import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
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

const require = createRequire(import.meta.url);
const { Module } = require('@nestjs/common');
const { Test } = require('@nestjs/testing');

const CUSTOMER = 'C0123456';
const DISPLAY = 'UPD-001';
const CORRELATION = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2026-12-13T12:00:00.000Z');

const scheduleRow = (overrides = {}) => ({
  scheduleId: '11111111-1111-4111-8111-111111111111',
  frequency: 'daily',
  weekdays: null,
  weekInterval: null,
  monthEdge: null,
  monthWeekday: null,
  monthWeekdayPosition: null,
  runTime: '09:00',
  timeZone: 'America/New_York',
  startDate: '2026-12-01',
  endDate: null,
  enabled: true,
  pausedReason: null,
  lastSkip: null,
  createdAt: '2026-12-13T11:00:00.000000+00:00',
  changedAt: '2026-12-13T11:00:00.000000+00:00',
  ...overrides,
});

const body = (patch = {}) => ({
  frequency: 'daily',
  runTime: '09:00',
  timeZone: 'America/New_York',
  startDate: '2026-12-01',
  ...patch,
});

/** A fake database keyed by a needle of the statement text, with the bind-count check. */
function database(routes) {
  const calls = [];
  return {
    calls,
    connection: {
      async query(text, values = []) {
        calls.push([text, values]);
        const used = new Set(
          [...text.matchAll(/\$(\d+)/g)].map((match) => Number(match[1])),
        );
        const highest = used.size ? Math.max(...used) : 0;
        if (used.size !== highest || highest !== values.length)
          throw Object.assign(new Error('bind count differs'), {
            code: '08P01',
          });
        for (const [needle, answer] of routes) {
          if (
            needle instanceof RegExp ? needle.test(text) : text.includes(needle)
          )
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

const refusal = (detail) =>
  Object.assign(new Error('The schedule was refused.'), {
    code: '22023',
    detail,
  });

function scheduleDatabase({
  result,
  error,
  zone = { timeZone: 'America/New_York' },
} = {}) {
  return database([
    ['cc.job_schedule_customer', [{ result: CUSTOMER }]],
    ['cc.job_schedule_time_zone', () => [{ result: zone?.timeZone ?? null }]],
    [
      /cc.(?:create|change)_job_schedule|cc.read_job_schedule|cc.set_job_schedule_enabled|cc.delete_job_schedule/,
      () => {
        if (error) throw error;
        return [{ result }];
      },
    ],
  ]);
}

const session = {
  identity: {
    id: '44444444-4444-4444-8444-444444444444',
    displayName: 'Grace Hopper',
    permissions: ['identity:read'],
    permissionVersion: 1,
    grants: [],
    preferences: { theme: 'system', navigationCollapsed: false },
  },
  expiresAt: '2026-12-14T13:00:00.000Z',
  csrfToken: 'a'.repeat(64),
};

let app;
let origin;
let activeDb;

before(async () => {
  const [controllerModule, securityModule, guardModule, schedulesModule] =
    await Promise.all([
      import('./job-schedules.controller.ts'),
      import('../security.ts'),
      import('../auth/auth.guard.ts'),
      import('./job-schedules.ts'),
    ]);
  const { JobSchedulesController } = controllerModule;
  const { ApplicationExceptionFilter, securityHeaders } = securityModule;
  const { AuthGuard } = guardModule;
  const { JobSchedulesService } = schedulesModule;

  Reflect.defineMetadata(
    'design:paramtypes',
    [JobSchedulesService],
    JobSchedulesController,
  );

  const service = new JobSchedulesService(
    { deployment: { phase: 3 } },
    {
      connection: {
        query: (text, values) => activeDb.connection.query(text, values),
      },
    },
    () => NOW,
  );

  class ScheduleRouteModule {}
  Module({
    controllers: [JobSchedulesController],
    providers: [{ provide: JobSchedulesService, useValue: service }],
  })(ScheduleRouteModule);

  const moduleRef = await Test.createTestingModule({
    imports: [ScheduleRouteModule],
  })
    .overrideGuard(AuthGuard)
    .useValue({
      canActivate: (context) => {
        context.switchToHttp().getRequest().session = session;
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
  await app?.close();
});

async function request(method, path, payload) {
  const response = await fetch(`${origin}${path}`, {
    method,
    ...(payload === undefined
      ? {}
      : {
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        }),
  });
  return { status: response.status, body: await response.json() };
}

const statements = (needle) =>
  activeDb.calls.filter(([text]) =>
    typeof needle === 'string' ? text.includes(needle) : needle.test(text),
  );

test('the read answers the schedule with its next run in the rule zone', async () => {
  activeDb = database([
    ['cc.job_schedule_customer', [{ result: CUSTOMER }]],
    ['cc.read_job_schedule', [{ result: scheduleRow() }]],
  ]);
  const answer = await request('GET', `/api/jobs/${DISPLAY}/schedule`);
  assert.equal(answer.status, 200);
  assert.equal(answer.body.schedule.timeZone, 'America/New_York');
  // 09:00 America/New_York on the test day is 14:00Z.
  assert.equal(answer.body.schedule.nextRunAt, '2026-12-13T14:00:00.000Z');
  assert.deepEqual(statements('cc.read_job_schedule')[0][1], [
    session.identity.id,
    1,
    CUSTOMER,
    DISPLAY,
  ]);
});

test('a job without a schedule answers { schedule: null }', async () => {
  activeDb = database([
    ['cc.job_schedule_customer', [{ result: CUSTOMER }]],
    ['cc.read_job_schedule', [{ result: null }]],
  ]);
  assert.deepEqual(await request('GET', `/api/jobs/${DISPLAY}/schedule`), {
    status: 200,
    body: { schedule: null },
  });
});

test('a person who cannot see the job gets 404 job-not-found (G3)', async () => {
  activeDb = scheduleDatabase({ error: refusal('job-not-found') });
  const answer = await request('GET', `/api/jobs/${DISPLAY}/schedule`);
  assert.equal(answer.status, 404);
  assert.deepEqual(answer.body, { error: 'job-not-found' });
});

test('create passes the rule and takes the saved customer zone when the body has none (G6)', async () => {
  activeDb = scheduleDatabase({
    result: {
      jobId: '55555555-5555-4555-8555-555555555555',
      schedule: scheduleRow(),
    },
    zone: { timeZone: 'Europe/Berlin' },
  });
  const answer = await request(
    'POST',
    `/api/jobs/${DISPLAY}/schedule`,
    body({ timeZone: undefined }),
  );
  assert.equal(answer.status, 200);
  assert.equal(answer.body.schedule.nextRunAt, '2026-12-13T14:00:00.000Z');
  const [call] = statements('cc.create_job_schedule');
  const correlation = call[1][4];
  assert.match(correlation, /^[a-f0-9-]{36}$/);
  assert.deepEqual(call[1], [
    session.identity.id,
    1,
    CUSTOMER,
    DISPLAY,
    correlation,
    'daily',
    null,
    null,
    null,
    null,
    null,
    '09:00',
    'Europe/Berlin',
    '2026-12-01',
    null,
  ]);
  assert.equal(statements('cc.job_schedule_time_zone').length, 1);
});

test('create without a saved zone takes America/New_York', async () => {
  activeDb = database([
    ['cc.job_schedule_customer', [{ result: CUSTOMER }]],
    ['cc.job_schedule_time_zone', [{ result: null }]],
    [
      'cc.create_job_schedule',
      () => [
        {
          result: {
            jobId: '55555555-5555-4555-8555-555555555555',
            schedule: scheduleRow(),
          },
        },
      ],
    ],
  ]);
  const answer = await request(
    'POST',
    `/api/jobs/${DISPLAY}/schedule`,
    body({ timeZone: undefined }),
  );
  assert.equal(answer.status, 200);
  assert.equal(
    statements('cc.create_job_schedule')[0][1][12],
    'America/New_York',
  );
});

test('a body of another kind, a bad zone, or a bad time answers 400 invalid-schedule and writes nothing (G5)', async () => {
  for (const payload of [
    body({ weekdays: [1], weekInterval: 2 }),
    body({ timeZone: 'Mars/Olympus' }),
    body({ runTime: '09:00:00' }),
    body({ weekdays: [] }),
    body({
      frequency: 'weekly',
      weekdays: [1],
      weekInterval: 2,
      startDate: '2026-12-01',
      endDate: '2026-11-30',
    }),
  ]) {
    activeDb = scheduleDatabase({ result: { schedule: scheduleRow() } });
    const answer = await request(
      'POST',
      `/api/jobs/${DISPLAY}/schedule`,
      payload,
    );
    assert.equal(answer.status, 400, JSON.stringify(payload));
    assert.deepEqual(answer.body, { error: 'invalid-schedule' });
    assert.equal(statements('cc.create_job_schedule').length, 0);
  }
});

test('each create refusal answers its status and reason', async () => {
  for (const [detail, status, expected] of [
    ['job-not-found', 404, { error: 'job-not-found' }],
    ['forbidden', 403, { error: 'forbidden' }],
    ['schedule-exists', 409, { error: 'schedule-exists' }],
    ['job-type-unavailable', 409, { error: 'job-type-unavailable' }],
    ['job-busy', 409, { error: 'job-busy' }],
    [
      'job-type-unschedulable|deviceCommand|wipe-users',
      409,
      {
        error: 'job-type-unschedulable',
        type: 'deviceCommand',
        action: 'wipe-users',
      },
    ],
  ]) {
    activeDb = scheduleDatabase({ error: refusal(detail) });
    const answer = await request(
      'POST',
      `/api/jobs/${DISPLAY}/schedule`,
      body(),
    );
    assert.equal(answer.status, status, detail);
    assert.deepEqual(answer.body, expected, detail);
  }
});

test('a weekly schedule is admitted with the fixed weekdays', async () => {
  activeDb = scheduleDatabase({
    result: {
      jobId: '55555555-5555-4555-8555-555555555555',
      schedule: scheduleRow({
        frequency: 'weekly',
        weekdays: [5],
        weekInterval: 1,
      }),
    },
  });
  const answer = await request(
    'POST',
    `/api/jobs/${DISPLAY}/schedule`,
    body({ frequency: 'weekly', weekdays: [5], weekInterval: 1 }),
  );
  assert.equal(answer.status, 200);
});

test('change replaces the rule and pause and resume set the enabled flag (G16)', async () => {
  activeDb = scheduleDatabase({ result: { schedule: scheduleRow() } });
  assert.equal(
    (await request('POST', `/api/jobs/${DISPLAY}/schedule/change`, body()))
      .status,
    200,
  );
  assert.equal(statements('cc.change_job_schedule').length, 1);

  activeDb = scheduleDatabase({
    result: {
      schedule: scheduleRow({ enabled: false, nextRunAt: null }),
    },
  });
  const paused = await request(
    'POST',
    `/api/jobs/${DISPLAY}/schedule/pause`,
    {},
  );
  assert.equal(paused.status, 200);
  assert.equal(paused.body.schedule.nextRunAt, null);
  const [pauseCall] = statements('cc.set_job_schedule_enabled');
  assert.equal(pauseCall[1][4], false);
  assert.match(pauseCall[1][5], /^[a-f0-9-]{36}$/);
  assert.deepEqual(pauseCall[1].slice(0, 4), [
    session.identity.id,
    1,
    CUSTOMER,
    DISPLAY,
  ]);

  activeDb = scheduleDatabase({ result: { schedule: scheduleRow() } });
  assert.equal(
    (await request('POST', `/api/jobs/${DISPLAY}/schedule/resume`, {})).status,
    200,
  );
  assert.equal(statements('cc.set_job_schedule_enabled')[0][1][4], true);
});

test('delete answers { schedule: null } and carries the correlation ID (G15)', async () => {
  activeDb = scheduleDatabase({
    result: { jobId: '55555555-5555-4555-8555-555555555555', schedule: null },
  });
  const answer = await request(
    'POST',
    `/api/jobs/${DISPLAY}/schedule/delete`,
    {},
  );
  assert.deepEqual(answer, { status: 200, body: { schedule: null } });
  const [call] = statements('cc.delete_job_schedule');
  assert.deepEqual(call[1].slice(0, 4), [
    session.identity.id,
    1,
    CUSTOMER,
    DISPLAY,
  ]);
  assert.match(call[1][4], /^[a-f0-9-]{36}$/);
});

test('a pause body with a field answers 400 and calls no writer', async () => {
  activeDb = scheduleDatabase({ result: { schedule: scheduleRow() } });
  const answer = await request('POST', `/api/jobs/${DISPLAY}/schedule/pause`, {
    enabled: true,
  });
  assert.equal(answer.status, 400);
  assert.equal(statements('cc.set_job_schedule_enabled').length, 0);
});

test('the customer lookup uses the session principal, not a jobs:read gate (B4)', async () => {
  activeDb = database([
    ['cc.job_schedule_customer', [{ result: CUSTOMER }]],
    ['cc.read_job_schedule', [{ result: scheduleRow() }]],
  ]);
  const answer = await request('GET', `/api/jobs/${DISPLAY}/schedule`);
  assert.equal(answer.status, 200);
  assert.equal(statements('cc.job_reader').length, 0);
  assert.deepEqual(statements('cc.job_schedule_customer')[0][1], [
    session.identity.id,
    1,
  ]);
  assert.deepEqual(statements('cc.read_job_schedule')[0][1], [
    session.identity.id,
    1,
    CUSTOMER,
    DISPLAY,
  ]);
});

test('a stale session at the customer lookup answers 403 forbidden (B4)', async () => {
  activeDb = database([
    [
      'cc.job_schedule_customer',
      () => {
        throw Object.assign(new Error('The session is stale.'), {
          code: '42501',
        });
      },
    ],
  ]);
  const answer = await request('GET', `/api/jobs/${DISPLAY}/schedule`);
  assert.equal(answer.status, 403);
  assert.deepEqual(answer.body, { error: 'forbidden' });
  assert.equal(statements('cc.read_job_schedule').length, 0);
});

test('a display ID of another shape answers 400 and reads no job', async () => {
  activeDb = scheduleDatabase({ result: { schedule: scheduleRow() } });
  assert.equal((await request('GET', '/api/jobs/UPD-1/schedule')).status, 400);
  assert.equal(statements('cc.job_schedule_customer').length, 0);
});
