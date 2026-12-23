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

/** One created entry of cc.ensure_system_schedules. */
const seededEntry = (overrides = {}) => ({
  type: 'deviceFullSync',
  customerId: CUSTOMER,
  jobId: '66666666-6666-4666-8666-666666666666',
  displayId: 'FULL-001',
  requestedBy: '77777777-7777-4777-8777-777777777777',
  correlationId: '88888888-8888-4888-8888-888888888888',
  batchSize: 500,
  batchConcurrency: 6,
  createdOn: '2026-12-13T11:00:00.000Z',
  schedule: scheduleRow(),
  ...overrides,
});

/** One joined reader row with the aliases of the 11c1 SQL reads. */
const joinedRow = (overrides = {}) => {
  const row = scheduleRow(overrides);
  return {
    schedule_id: row.scheduleId,
    frequency: row.frequency,
    weekdays: row.weekdays,
    week_interval: row.weekInterval,
    month_edge: row.monthEdge,
    month_weekday: row.monthWeekday,
    month_weekday_position: row.monthWeekdayPosition,
    run_time: row.runTime,
    timezone: row.timeZone,
    start_date: row.startDate,
    end_date: row.endDate,
    enabled: row.enabled,
    paused_reason: row.pausedReason,
    system: overrides.system ?? false,
    display_number: overrides.displayNumber ?? '1',
    schedule_display_id: overrides.displayId ?? 'SCH-001',
    created_at: row.createdAt,
    changed_at: row.changedAt,
    paused_at: overrides.pausedAt ?? null,
    created_by_id: '44444444-4444-4444-8444-444444444444',
    created_by_name: 'Grace Hopper',
    changed_by_id: overrides.changedBy?.id ?? null,
    changed_by_name: overrides.changedBy?.displayName ?? null,
    paused_by_id: overrides.pausedBy?.id ?? null,
    paused_by_name: overrides.pausedBy?.displayName ?? null,
    job_display_id: DISPLAY,
    job_kind: 'device-update',
    job_type: 'deviceUpdate',
    job_action: null,
    job_detail_action: 'annotatedLocation',
    job_entity_type: 'device',
    job_target_count: 2,
    job_device_count: null,
    last_skip_due_at: row.lastSkip?.dueAt ?? null,
    last_skip_reason: row.lastSkip?.reason ?? null,
    last_run_number: overrides.lastRun?.number ?? null,
    last_run_status: overrides.lastRun?.status ?? null,
    last_run_created_at: overrides.lastRun?.createdAt ?? null,
    last_run_started_at: overrides.lastRun?.startedAt ?? null,
    last_run_finished_at: overrides.lastRun?.finishedAt ?? null,
    can_manage: overrides.canManage ?? false,
  };
};

const body = (patch = {}) => ({
  frequency: 'daily',
  runTime: '09:00',
  timeZone: 'America/New_York',
  startDate: '2026-12-01',
  ...patch,
});

/** A fake database keyed by a needle of the statement text, with the bind-count check. */
function database(routes, state = {}) {
  const calls = [];
  const events = [];
  const connection = {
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
      if (text === 'SET LOCAL idle_in_transaction_session_timeout = 0')
        return { rows: [{ result: null }] };
      for (const [needle, answer] of routes) {
        if (
          needle instanceof RegExp ? needle.test(text) : text.includes(needle)
        )
          return {
            rows: typeof answer === 'function' ? answer(values, text) : answer,
          };
      }
      throw new Error(`Unexpected statement: ${text}`);
    },
  };
  return {
    calls,
    events,
    state,
    connection,
    transaction: async (run) => {
      events.push('begin');
      try {
        const value = await run(connection);
        if (state.commitError) {
          const error = state.commitError;
          state.commitError = undefined;
          events.push('commit-failed');
          throw error;
        }
        events.push('commit');
        return value;
      } catch (error) {
        events.push('rollback');
        throw error;
      }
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
  jobType = 'deviceUpdate',
} = {}) {
  const complete = (value) =>
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    'jobId' in value
      ? {
          jobId: '55555555-5555-4555-8555-555555555555',
          correlationId: CORRELATION,
          settings: { batchConcurrency: 4 },
          ...value,
        }
      : value;
  const answer = (value) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value))
      return value;
    if ('schedule' in value && value.schedule !== null) {
      const {
        displayId: _displayId,
        system: _system,
        pausedBy: _pausedBy,
        pausedAt: _pausedAt,
        changedBy: _changedBy,
        lastRun: _lastRun,
        nextRunAt: _nextRunAt,
        ...schedule
      } = value.schedule;
      return {
        jobId: '55555555-5555-4555-8555-555555555555',
        correlationId: CORRELATION,
        settings: { batchConcurrency: 4 },
        ...value,
        schedule,
      };
    }
    return complete(value);
  };
  return database([
    ['cc.job_schedule_customer', [{ result: CUSTOMER }]],
    ['cc.job_schedule_time_zone', () => [{ result: zone?.timeZone ?? null }]],
    [
      'SELECT type FROM cc.jobs',
      () => (jobType === null ? [] : [{ type: jobType }]),
    ],
    ['cc.lock_job_schedule_flow', [{ result: true }]],
    [
      'AS schedule_display_id',
      () => {
        if (error) throw error;
        if (result?.schedule === null) return [{ schedule_id: null }];
        return [{ ...joinedRow(result?.schedule ?? {}) }];
      },
    ],
    [
      /cc.(?:create|change)_job_schedule|cc.set_job_schedule_enabled|cc.delete_job_schedule/,
      () => {
        if (error) throw error;
        return [{ result: answer(result) }];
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
let orchestrationCalls;
let deployedWorkflows;
let writtenFiles;
let orchestrationFailAt = null;
let orchestrationReject = false;
let orchestrationHold = null;
let orchestrationMatches = true;
let orchestrationMatchResults = [];
let serviceInstance;

const resetActivity = () => {
  orchestrationCalls.length = 0;
  deployedWorkflows.length = 0;
  writtenFiles.length = 0;
  orchestrationFailAt = null;
  orchestrationReject = false;
  orchestrationHold = null;
  orchestrationMatches = true;
  orchestrationMatchResults = [];
};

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

  const orchestration = {
    deployJobFlows: async (limit, workflow) => {
      orchestrationCalls.push(['deployJobFlows', limit]);
      deployedWorkflows.push(workflow);
      if (orchestrationHold !== null) await orchestrationHold;
      if (orchestrationReject || orchestrationFailAt === 'deployJobFlows')
        throw new Error('Kestra failed.');
    },
    deployDetailExpiryFlow: async () => {
      orchestrationCalls.push(['deployDetailExpiryFlow']);
      if (orchestrationHold !== null) await orchestrationHold;
      if (
        orchestrationReject ||
        orchestrationFailAt === 'deployDetailExpiryFlow'
      )
        throw new Error('Kestra failed.');
    },
    putScheduleFlow: async (id, document) => {
      orchestrationCalls.push(['putScheduleFlow', id, document]);
      if (orchestrationFailAt === 'putScheduleFlow')
        throw new Error('Kestra failed.');
    },
    deleteScheduleFlow: async (id) => {
      orchestrationCalls.push(['deleteScheduleFlow', id]);
      if (orchestrationFailAt === 'deleteScheduleFlow')
        throw new Error('Kestra failed.');
    },
    scheduleFlowMatches: async (id, document) => {
      orchestrationCalls.push(['scheduleFlowMatches', id, document]);
      if (orchestrationFailAt === 'scheduleFlowMatches')
        throw new Error('Kestra failed.');
      return orchestrationMatchResults.length > 0
        ? orchestrationMatchResults.shift()
        : orchestrationMatches;
    },
  };
  const storeFactory = async () => ({
    writeJson: async (path, value) => {
      writtenFiles.push([path, value]);
    },
  });
  orchestrationCalls = [];
  deployedWorkflows = [];
  writtenFiles = [];
  const databaseFacade = {
    get connection() {
      return activeDb.connection;
    },
    async transaction(run) {
      return await activeDb.transaction(run);
    },
  };
  const service = new JobSchedulesService(
    { deployment: { phase: 3 } },
    databaseFacade,
    () => NOW,
    orchestration,
    storeFactory,
  );
  serviceInstance = service;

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
  activeDb = scheduleDatabase({ result: { schedule: scheduleRow() } });
  const answer = await request('GET', `/api/jobs/${DISPLAY}/schedule`);
  assert.equal(answer.status, 200);
  assert.equal(answer.body.schedule.timeZone, 'America/New_York');
  // 09:00 America/New_York on the test day is 14:00Z.
  assert.equal(answer.body.schedule.nextRunAt, '2026-12-13T14:00:00.000Z');
  assert.equal(answer.body.schedule.displayId, 'SCH-001');
  assert.equal(answer.body.schedule.status, 'active');
  assert.deepEqual(answer.body.schedule.job, {
    displayId: 'UPD-001',
    action: 'update-device-annotations',
    entityType: 'device',
    targetCount: 2,
  });
  assert.deepEqual(statements('AS schedule_display_id')[0][1], [
    session.identity.id,
    1,
    CUSTOMER,
    DISPLAY,
  ]);
});

test('a job without a schedule answers { schedule: null }', async () => {
  activeDb = scheduleDatabase({ result: { schedule: null } });
  assert.deepEqual(await request('GET', `/api/jobs/${DISPLAY}/schedule`), {
    status: 200,
    body: { schedule: null },
  });
});

test('a person who cannot see the job gets 404 job-not-found (G3)', async () => {
  activeDb = database([
    ['cc.job_schedule_customer', [{ result: CUSTOMER }]],
    ['AS schedule_display_id', []],
  ]);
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
  activeDb = scheduleDatabase({
    result: { schedule: scheduleRow() },
    zone: null,
  });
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

test('the change route answers the new run and changedBy, and pause and resume record the actor (G14)', async () => {
  activeDb = scheduleDatabase({
    result: {
      schedule: scheduleRow({
        runTime: '10:15',
        changedBy: {
          id: session.identity.id,
          displayName: session.identity.displayName,
        },
      }),
    },
  });
  const changed = await request(
    'POST',
    `/api/jobs/${DISPLAY}/schedule/change`,
    body({ runTime: '10:15' }),
  );
  assert.equal(changed.status, 200);
  assert.equal(changed.body.schedule.nextRunAt, '2026-12-13T15:15:00.000Z');
  assert.equal(changed.body.schedule.displayId, 'SCH-001');
  assert.equal(changed.body.schedule.status, 'active');
  assert.deepEqual(changed.body.schedule.changedBy, {
    id: session.identity.id,
    displayName: session.identity.displayName,
  });
  assert.deepEqual(changed.body.schedule.job, {
    displayId: DISPLAY,
    action: 'update-device-annotations',
    entityType: 'device',
    targetCount: 2,
  });

  activeDb = scheduleDatabase({
    result: {
      schedule: scheduleRow({
        enabled: false,
        pausedBy: {
          id: session.identity.id,
          displayName: session.identity.displayName,
        },
        pausedAt: '2026-12-13T12:00:00.000Z',
      }),
    },
  });
  const paused = await request(
    'POST',
    `/api/jobs/${DISPLAY}/schedule/pause`,
    {},
  );
  assert.equal(paused.status, 200);
  assert.equal(paused.body.schedule.status, 'paused');
  assert.equal(paused.body.schedule.nextRunAt, null);
  assert.deepEqual(paused.body.schedule.pausedBy, {
    id: session.identity.id,
    displayName: session.identity.displayName,
  });
  assert.equal(paused.body.schedule.pausedAt, '2026-12-13T12:00:00.000Z');

  activeDb = scheduleDatabase({ result: { schedule: scheduleRow() } });
  const resumed = await request(
    'POST',
    `/api/jobs/${DISPLAY}/schedule/resume`,
    {},
  );
  assert.equal(resumed.status, 200);
  assert.equal(resumed.body.schedule.pausedBy, null);
  assert.equal(resumed.body.schedule.pausedAt, null);
  assert.equal(resumed.body.schedule.nextRunAt, '2026-12-13T14:00:00.000Z');
});

test('delete answers { schedule: null } and carries the correlation ID (G15)', async () => {
  activeDb = scheduleDatabase({
    result: {
      jobId: '55555555-5555-4555-8555-555555555555',
      schedule: null,
      deletedScheduleId: scheduleRow().scheduleId,
    },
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
  activeDb = scheduleDatabase({ result: { schedule: scheduleRow() } });
  const answer = await request('GET', `/api/jobs/${DISPLAY}/schedule`);
  assert.equal(answer.status, 200);
  assert.equal(statements('cc.job_reader').length, 0);
  assert.deepEqual(statements('cc.job_schedule_customer')[0][1], [
    session.identity.id,
    1,
  ]);
  assert.deepEqual(statements('AS schedule_display_id')[0][1], [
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
  assert.equal(statements('AS schedule_display_id').length, 0);
});

test('a display ID of another shape answers 400 and reads no job', async () => {
  activeDb = scheduleDatabase({ result: { schedule: scheduleRow() } });
  assert.equal((await request('GET', '/api/jobs/UPD-1/schedule')).status, 400);
  assert.equal(statements('cc.job_schedule_customer').length, 0);
});

test('create runs the SQL insert, both job flows with the effective setting, and the schedule flow in one committed transaction (Rulings 1, 4)', async () => {
  resetActivity();
  const schedule = scheduleRow();
  activeDb = scheduleDatabase({
    result: {
      jobId: '55555555-5555-4555-8555-555555555555',
      schedule,
      settings: { batchConcurrency: 6 },
    },
  });
  const answer = await request('POST', `/api/jobs/${DISPLAY}/schedule`, body());
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(activeDb.events, ['begin', 'commit']);
  assert.deepEqual(
    orchestrationCalls.map(([name, value]) => [name, value]),
    [
      ['deployJobFlows', 6],
      ['putScheduleFlow', `schedule-${schedule.scheduleId}`],
    ],
  );
  const put = orchestrationCalls[1];
  const document = JSON.parse(put[2]);
  assert.equal(document.id, `schedule-${schedule.scheduleId}`);
  assert.equal(document.namespace, 'campus.application');
  assert.equal(document.triggers[0].timezone, 'America/New_York');
  assert.equal(document.triggers[0].recoverMissedSchedules, 'NONE');
  const claim = JSON.parse(document.tasks[0].body);
  assert.deepEqual(
    {
      step: claim.step,
      customerId: claim.customerId,
      jobId: claim.jobId,
      scheduleId: claim.scheduleId,
    },
    {
      step: 'scheduleClaim',
      customerId: CUSTOMER,
      jobId: '55555555-5555-4555-8555-555555555555',
      scheduleId: schedule.scheduleId,
    },
  );
});

test('create, change, and resume upload the mapped workflow and create deploys its flow', async () => {
  const JOB_ID = '55555555-5555-4555-8555-555555555555';
  for (const [jobType, workflow] of [
    ['deviceCommand', 'job_execution_poll'],
    ['deviceUpdate', 'job_execution'],
  ]) {
    resetActivity();
    activeDb = scheduleDatabase({
      result: {
        jobId: JOB_ID,
        correlationId: CORRELATION,
        schedule: scheduleRow(),
        settings: { batchConcurrency: 6 },
      },
      jobType,
    });
    const created = await request(
      'POST',
      `/api/jobs/${DISPLAY}/schedule`,
      body(),
    );
    assert.equal(created.status, 200, `create ${jobType}`);
    assert.deepEqual(deployedWorkflows, [workflow], `create ${jobType}`);
    const put = orchestrationCalls.find(([name]) => name === 'putScheduleFlow');
    assert.ok(put, `create ${jobType} uploads the schedule flow`);
    assert.equal(
      JSON.parse(put[2]).tasks[1].then[0].flowId,
      workflow,
      `create ${jobType}`,
    );
    const typeCalls = statements('SELECT type FROM cc.jobs');
    assert.equal(typeCalls.length, 1, `create ${jobType}`);
    assert.deepEqual(typeCalls[0][1], [CUSTOMER, DISPLAY], `create ${jobType}`);

    for (const action of ['change', 'resume']) {
      resetActivity();
      activeDb = scheduleDatabase({
        result: {
          jobId: JOB_ID,
          correlationId: CORRELATION,
          schedule: scheduleRow(),
        },
        jobType,
      });
      const answer = await request(
        'POST',
        `/api/jobs/${DISPLAY}/schedule/${action}`,
        action === 'change' ? body() : {},
      );
      assert.equal(answer.status, 200, `${action} ${jobType}`);
      const uploaded = orchestrationCalls.find(
        ([name]) => name === 'putScheduleFlow',
      );
      assert.ok(uploaded, `${action} ${jobType} uploads the schedule flow`);
      assert.equal(
        JSON.parse(uploaded[2]).tasks[1].then[0].flowId,
        workflow,
        `${action} ${jobType}`,
      );
      assert.deepEqual(
        statements('SELECT type FROM cc.jobs')[0]?.[1],
        [CUSTOMER, DISPLAY],
        `${action} ${jobType} reads the job type in its transaction`,
      );
    }
  }
});

test('ensureSystemSchedules uploads and deploys the mapped workflow of each seeded type', async () => {
  resetActivity();
  const first = seededEntry({
    schedule: scheduleRow({
      scheduleId: '99999999-9999-4999-8999-999999999999',
    }),
  });
  const second = seededEntry({
    type: 'deviceCommand',
    jobId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    displayId: 'CMD-001',
    correlationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    batchConcurrency: 4,
    schedule: scheduleRow({
      scheduleId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      runTime: '03:00',
    }),
  });
  activeDb = database([
    [
      'cc.ensure_system_schedules',
      [{ result: { ready: true, created: [first, second] } }],
    ],
  ]);
  const configuration = serviceInstance.configuration;
  const originalDeployment = configuration.deployment;
  const originalConcurrency = configuration.jobBatchConcurrency;
  configuration.deployment = {
    phase: 3,
    artifacts: { location: '/tmp/artifacts' },
  };
  configuration.jobBatchConcurrency = 6;
  try {
    await serviceInstance.ensureSystemSchedules();
  } finally {
    configuration.deployment = originalDeployment;
    configuration.jobBatchConcurrency = originalConcurrency;
  }
  assert.deepEqual(deployedWorkflows, ['job_execution', 'job_execution_poll']);
  const puts = orchestrationCalls.filter(
    ([name]) => name === 'putScheduleFlow',
  );
  assert.equal(puts.length, 2);
  assert.equal(JSON.parse(puts[0][2]).tasks[1].then[0].flowId, 'job_execution');
  assert.equal(
    JSON.parse(puts[1][2]).tasks[1].then[0].flowId,
    'job_execution_poll',
  );
});

test('a job type without a registered workflow refuses with 409 before any upload', async () => {
  const JOB_ID = '55555555-5555-4555-8555-555555555555';
  for (const [action, jobType] of [
    ['create', 'deviceUnknown'],
    ['create', null],
    ['change', 'deviceUnknown'],
    ['resume', 'deviceUnknown'],
  ]) {
    resetActivity();
    activeDb = scheduleDatabase({
      result: {
        jobId: JOB_ID,
        correlationId: CORRELATION,
        schedule: scheduleRow(),
      },
      jobType,
    });
    const answer = await request(
      'POST',
      action === 'create'
        ? `/api/jobs/${DISPLAY}/schedule`
        : `/api/jobs/${DISPLAY}/schedule/${action}`,
      action === 'change' ? body() : action === 'create' ? body() : {},
    );
    assert.equal(answer.status, 409, `${action} ${String(jobType)}`);
    assert.deepEqual(
      answer.body,
      { error: 'job-type-unavailable' },
      `${action} ${String(jobType)}`,
    );
    assert.deepEqual(orchestrationCalls, [], `${action} ${String(jobType)}`);
    assert.equal(
      statements('SELECT type FROM cc.jobs').length,
      1,
      `${action} ${String(jobType)}`,
    );
    assert.deepEqual(activeDb.events, ['begin', 'rollback']);
  }
});

test('ensureSystemSchedules refuses a seeded type without a workflow before any upload', async () => {
  resetActivity();
  const entry = seededEntry({ type: 'deviceUnknown' });
  activeDb = database([
    [
      'cc.ensure_system_schedules',
      [{ result: { ready: true, created: [entry] } }],
    ],
  ]);
  const configuration = serviceInstance.configuration;
  const originalDeployment = configuration.deployment;
  const originalConcurrency = configuration.jobBatchConcurrency;
  configuration.deployment = {
    phase: 3,
    artifacts: { location: '/tmp/artifacts' },
  };
  configuration.jobBatchConcurrency = 6;
  try {
    await assert.rejects(serviceInstance.ensureSystemSchedules(), (error) => {
      assert.equal(error.getStatus(), 409);
      assert.deepEqual(error.getResponse(), { error: 'job-type-unavailable' });
      return true;
    });
  } finally {
    configuration.deployment = originalDeployment;
    configuration.jobBatchConcurrency = originalConcurrency;
  }
  assert.deepEqual(orchestrationCalls, []);
  assert.equal(writtenFiles.length, 0);
  assert.deepEqual(activeDb.events, ['begin', 'rollback']);
});

test('a Kestra fault during create, change, pause, or resume answers 503 and rolls the transaction back (G3)', async () => {
  for (const scenario of [
    { action: 'create', fault: 'deployJobFlows', calls: 1 },
    { action: 'create', fault: 'putScheduleFlow', calls: 2 },
    { action: 'change', fault: 'deleteScheduleFlow', calls: 1 },
    { action: 'change', fault: 'putScheduleFlow', calls: 2 },
    { action: 'pause', fault: 'deleteScheduleFlow', calls: 1 },
    { action: 'resume', fault: 'deleteScheduleFlow', calls: 1 },
    { action: 'resume', fault: 'putScheduleFlow', calls: 2 },
  ]) {
    resetActivity();
    orchestrationFailAt = scenario.fault;
    activeDb = scheduleDatabase({
      result: {
        jobId: '55555555-5555-4555-8555-555555555555',
        schedule: scheduleRow(
          scenario.action === 'pause' ? { enabled: false } : {},
        ),
      },
    });
    const answer =
      scenario.action === 'create'
        ? await request('POST', `/api/jobs/${DISPLAY}/schedule`, body())
        : scenario.action === 'change'
          ? await request(
              'POST',
              `/api/jobs/${DISPLAY}/schedule/change`,
              body(),
            )
          : await request(
              'POST',
              `/api/jobs/${DISPLAY}/schedule/${scenario.action}`,
              {},
            );
    assert.equal(answer.status, 503, `${scenario.action}/${scenario.fault}`);
    assert.deepEqual(answer.body, { error: 'orchestration-unavailable' });
    assert.deepEqual(
      activeDb.events,
      ['begin', 'rollback'],
      `${scenario.action}/${scenario.fault}`,
    );
    assert.equal(
      orchestrationCalls.length,
      scenario.calls,
      `${scenario.action}/${scenario.fault}`,
    );
    if (scenario.action === 'pause' || scenario.action === 'resume')
      assert.equal(orchestrationCalls[0][0], 'deleteScheduleFlow');
    if (scenario.fault === 'deployJobFlows')
      assert.equal(orchestrationCalls[0][0], 'deployJobFlows');
    if (scenario.fault === 'putScheduleFlow' && scenario.action === 'create')
      assert.deepEqual(
        orchestrationCalls.map(([name]) => name),
        ['deployJobFlows', 'putScheduleFlow'],
      );
    if (scenario.action === 'change')
      assert.deepEqual(
        orchestrationCalls.map(([name]) => name),
        scenario.fault === 'deleteScheduleFlow'
          ? ['deleteScheduleFlow']
          : ['deleteScheduleFlow', 'putScheduleFlow'],
      );
  }
});

test('a commit fault after upload deletes the uploaded flow once and rolls back (Ruling 4)', async () => {
  resetActivity();
  activeDb = scheduleDatabase({
    result: {
      jobId: '55555555-5555-4555-8555-555555555555',
      schedule: scheduleRow(),
    },
  });
  activeDb.state.commitError = Object.assign(new Error('commit failed'), {
    code: '40001',
  });
  const created = await request(
    'POST',
    `/api/jobs/${DISPLAY}/schedule`,
    body(),
  );
  assert.equal(created.status, 503);
  assert.deepEqual(activeDb.events, [
    'begin',
    'commit-failed',
    'rollback',
    'begin',
    'commit',
  ]);
  assert.deepEqual(
    orchestrationCalls.map(([name]) => name),
    [
      'deployJobFlows',
      'putScheduleFlow',
      'scheduleFlowMatches',
      'scheduleFlowMatches',
      'deleteScheduleFlow',
    ],
  );
  assert.equal(
    orchestrationCalls[2][2],
    orchestrationCalls[1][2],
    'The first cleanup check names the exact uploaded document.',
  );
  assert.equal(
    orchestrationCalls[3][2],
    orchestrationCalls[1][2],
    'The locked cleanup check names the exact uploaded document.',
  );
  assert.equal(
    activeDb.calls.filter(([text]) =>
      text.includes('cc.lock_job_schedule_flow'),
    ).length,
    1,
    'The locked cleanup takes the job row lock once.',
  );

  resetActivity();
  activeDb = scheduleDatabase({
    result: {
      jobId: '55555555-5555-4555-8555-555555555555',
      schedule: scheduleRow(),
    },
  });
  activeDb.state.commitError = new Error('commit failed');
  const resumed = await request(
    'POST',
    `/api/jobs/${DISPLAY}/schedule/resume`,
    {},
  );
  assert.equal(resumed.status, 503);
  assert.deepEqual(
    orchestrationCalls.map(([name]) => name),
    [
      'deleteScheduleFlow',
      'putScheduleFlow',
      'scheduleFlowMatches',
      'scheduleFlowMatches',
      'deleteScheduleFlow',
    ],
  );
});

test('cleanup leaves a newer flow when the source differs before or under the lock (R3)', async () => {
  for (const plan of [[false], [true, false]]) {
    resetActivity();
    orchestrationMatchResults = [...plan];
    activeDb = scheduleDatabase({
      result: {
        jobId: '55555555-5555-4555-8555-555555555555',
        schedule: scheduleRow(),
      },
    });
    activeDb.state.commitError = new Error('commit failed');
    const answer = await request(
      'POST',
      `/api/jobs/${DISPLAY}/schedule`,
      body(),
    );
    assert.equal(answer.status, 503);
    assert.equal(
      orchestrationCalls.some(([name]) => name === 'deleteScheduleFlow'),
      false,
      `no DELETE runs when the source differs (${plan.length} checks)`,
    );
    assert.equal(
      activeDb.calls.filter(([text]) =>
        text.includes('cc.lock_job_schedule_flow'),
      ).length,
      plan.length === 1 ? 0 : 1,
    );
  }
});

test('change deletes the old flow then posts the new flow; pause deletes only; resume deletes then posts (Ruling 4, G4)', async () => {
  resetActivity();
  activeDb = scheduleDatabase({
    result: {
      jobId: '55555555-5555-4555-8555-555555555555',
      schedule: scheduleRow({ runTime: '10:15' }),
    },
  });
  const changed = await request(
    'POST',
    `/api/jobs/${DISPLAY}/schedule/change`,
    body({ runTime: '10:15' }),
  );
  assert.equal(changed.status, 200);
  assert.deepEqual(activeDb.events, ['begin', 'commit']);
  assert.deepEqual(
    orchestrationCalls.map(([name, value]) => [name, value]),
    [
      ['deleteScheduleFlow', 'schedule-11111111-1111-4111-8111-111111111111'],
      ['putScheduleFlow', 'schedule-11111111-1111-4111-8111-111111111111'],
    ],
  );
  assert.equal(
    JSON.parse(orchestrationCalls[1][2]).triggers[0].cron,
    '15 10 * * *',
  );

  resetActivity();
  activeDb = scheduleDatabase({
    result: {
      jobId: '55555555-5555-4555-8555-555555555555',
      schedule: scheduleRow({ enabled: false }),
    },
  });
  const paused = await request(
    'POST',
    `/api/jobs/${DISPLAY}/schedule/pause`,
    {},
  );
  assert.equal(paused.status, 200);
  assert.deepEqual(
    orchestrationCalls.map(([name]) => name),
    ['deleteScheduleFlow'],
  );
  const [pauseCall] = statements('cc.set_job_schedule_enabled');
  assert.equal(pauseCall[1][4], false);
  assert.deepEqual(activeDb.events, ['begin', 'commit']);

  resetActivity();
  activeDb = scheduleDatabase({
    result: {
      jobId: '55555555-5555-4555-8555-555555555555',
      schedule: scheduleRow({
        enabled: true,
        pausedReason: null,
      }),
    },
  });
  const resumed = await request(
    'POST',
    `/api/jobs/${DISPLAY}/schedule/resume`,
    {},
  );
  assert.equal(resumed.status, 200);
  assert.deepEqual(
    orchestrationCalls.map(([name]) => name),
    ['deleteScheduleFlow', 'putScheduleFlow'],
  );
  const [resumeCall] = statements('cc.set_job_schedule_enabled');
  assert.equal(resumeCall[1][4], true);
  assert.deepEqual(activeDb.events, ['begin', 'commit']);
});

test('delete takes the flow identity from the locked writer, not a pre-read (G5, R1)', async () => {
  resetActivity();
  const schedule = scheduleRow();
  activeDb = database([
    ['cc.job_schedule_customer', [{ result: CUSTOMER }]],
    [
      'cc.delete_job_schedule',
      [
        {
          result: {
            jobId: '55555555-5555-4555-8555-555555555555',
            schedule: null,
            deletedScheduleId: schedule.scheduleId,
          },
        },
      ],
    ],
  ]);
  const answer = await request(
    'POST',
    `/api/jobs/${DISPLAY}/schedule/delete`,
    {},
  );
  assert.deepEqual(answer, { status: 200, body: { schedule: null } });
  assert.equal(statements('cc.delete_job_schedule').length, 1);
  assert.equal(statements('AS schedule_display_id').length, 0);
  const setIndex = activeDb.calls.findIndex(
    ([text]) => text === 'SET LOCAL idle_in_transaction_session_timeout = 0',
  );
  const deleteIndex = activeDb.calls.findIndex(([text]) =>
    text.includes('cc.delete_job_schedule'),
  );
  assert.ok(setIndex >= 0 && setIndex < deleteIndex);
  assert.deepEqual(
    orchestrationCalls.map(([name]) => name),
    ['deleteScheduleFlow'],
  );
  assert.equal(orchestrationCalls[0][1], `schedule-${schedule.scheduleId}`);
  assert.deepEqual(activeDb.events, ['begin', 'commit']);
});

test('delete rolls back and answers 503 when the flow DELETE faults (G3, G5)', async () => {
  resetActivity();
  orchestrationFailAt = 'deleteScheduleFlow';
  const schedule = scheduleRow();
  activeDb = database([
    ['cc.job_schedule_customer', [{ result: CUSTOMER }]],
    [
      'cc.delete_job_schedule',
      [
        {
          result: {
            jobId: '55555555-5555-4555-8555-555555555555',
            schedule: null,
            deletedScheduleId: schedule.scheduleId,
          },
        },
      ],
    ],
  ]);
  const answer = await request(
    'POST',
    `/api/jobs/${DISPLAY}/schedule/delete`,
    {},
  );
  assert.equal(answer.status, 503);
  assert.deepEqual(answer.body, { error: 'orchestration-unavailable' });
  assert.deepEqual(activeDb.events, ['begin', 'rollback']);
});

test('ensureSystemSchedules writes each created jobConfig, deploys flows, and posts each flow once (Ruling 11)', async () => {
  resetActivity();
  const first = {
    type: 'deviceFullSync',
    customerId: CUSTOMER,
    jobId: '66666666-6666-4666-8666-666666666666',
    displayId: 'FULL-001',
    requestedBy: '77777777-7777-4777-8777-777777777777',
    correlationId: '88888888-8888-4888-8888-888888888888',
    batchSize: 500,
    batchConcurrency: 6,
    createdOn: '2026-12-13T11:00:00.000Z',
    schedule: scheduleRow({
      scheduleId: '99999999-9999-4999-8999-999999999999',
    }),
  };
  const second = {
    ...first,
    type: 'userFullSync',
    jobId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    displayId: 'FULL-002',
    correlationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    schedule: scheduleRow({
      scheduleId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      runTime: '03:00',
    }),
  };
  activeDb = database([
    [
      'cc.ensure_system_schedules',
      [
        {
          result: {
            ready: true,
            created: [first, second],
          },
        },
      ],
    ],
  ]);
  const configuration = serviceInstance.configuration;
  const originalDeployment = configuration.deployment;
  const originalConcurrency = configuration.jobBatchConcurrency;
  configuration.deployment = {
    phase: 3,
    artifacts: { location: '/tmp/artifacts' },
  };
  configuration.jobBatchConcurrency = 6;
  try {
    await serviceInstance.ensureSystemSchedules();
  } finally {
    configuration.deployment = originalDeployment;
    configuration.jobBatchConcurrency = originalConcurrency;
  }
  assert.deepEqual(activeDb.events, ['begin', 'commit']);
  assert.equal(statements('cc.ensure_system_schedules')[0][1][0], 6);
  assert.equal(writtenFiles.length, 2);
  assert.ok(writtenFiles[0][0].endsWith('jobConfig.json'));
  assert.equal(writtenFiles[0][0].includes(first.jobId), true);
  assert.equal(writtenFiles[0][1].type, 'deviceFullSync');
  assert.equal(writtenFiles[0][1].createdBy, first.requestedBy);
  assert.equal(writtenFiles[0][1].jobId, first.jobId);
  assert.equal(writtenFiles[0][1].batchSize, 500);
  assert.equal(writtenFiles[1][1].type, 'userFullSync');
  assert.deepEqual(
    orchestrationCalls.map(([name, value]) => [name, value]),
    [
      ['deployJobFlows', 6],
      ['putScheduleFlow', `schedule-${first.schedule.scheduleId}`],
      ['deployJobFlows', 6],
      ['putScheduleFlow', `schedule-${second.schedule.scheduleId}`],
    ],
  );
  assert.equal(
    JSON.parse(orchestrationCalls[3][2]).triggers[0].cron,
    '0 3 * * *',
  );

  resetActivity();
  activeDb = database([
    ['cc.ensure_system_schedules', [{ result: { ready: true, created: [] } }]],
  ]);
  configuration.deployment = {
    phase: 3,
    artifacts: { location: '/tmp/artifacts' },
  };
  try {
    await serviceInstance.ensureSystemSchedules();
  } finally {
    configuration.deployment = originalDeployment;
    configuration.jobBatchConcurrency = originalConcurrency;
  }
  assert.equal(writtenFiles.length, 0);
  assert.equal(orchestrationCalls.length, 0);
  assert.deepEqual(activeDb.events, ['begin', 'commit']);
});

test('ensureSystemSchedules deletes each uploaded flow once after a commit fault and rethrows (Ruling 4, 11)', async () => {
  resetActivity();
  const entry = {
    type: 'deviceFullSync',
    customerId: CUSTOMER,
    jobId: '66666666-6666-4666-8666-666666666666',
    displayId: 'FULL-001',
    requestedBy: '77777777-7777-4777-8777-777777777777',
    correlationId: '88888888-8888-4888-8888-888888888888',
    batchSize: 500,
    batchConcurrency: 6,
    createdOn: '2026-12-13T11:00:00.000Z',
    schedule: scheduleRow(),
  };
  activeDb = database([
    ['cc.lock_job_schedule_flow', [{ result: true }]],
    [
      'cc.ensure_system_schedules',
      [{ result: { ready: true, created: [entry] } }],
    ],
  ]);
  activeDb.state.commitError = new Error('commit failed');
  const configuration = serviceInstance.configuration;
  const originalDeployment = configuration.deployment;
  const originalConcurrency = configuration.jobBatchConcurrency;
  configuration.deployment = {
    phase: 3,
    artifacts: { location: '/tmp/artifacts' },
  };
  configuration.jobBatchConcurrency = 6;
  try {
    await assert.rejects(
      serviceInstance.ensureSystemSchedules(),
      /commit failed/,
    );
  } finally {
    configuration.deployment = originalDeployment;
    configuration.jobBatchConcurrency = originalConcurrency;
  }
  assert.deepEqual(activeDb.events, [
    'begin',
    'commit-failed',
    'rollback',
    'begin',
    'commit',
  ]);
  assert.deepEqual(
    orchestrationCalls.map(([name]) => name),
    [
      'deployJobFlows',
      'putScheduleFlow',
      'scheduleFlowMatches',
      'scheduleFlowMatches',
      'deleteScheduleFlow',
    ],
  );
  assert.equal(
    orchestrationCalls[2][1],
    `schedule-${entry.schedule.scheduleId}`,
  );
  assert.equal(orchestrationCalls[2][2], orchestrationCalls[1][2]);
  assert.equal(orchestrationCalls[3][2], orchestrationCalls[1][2]);
  assert.equal(
    orchestrationCalls[4][1],
    `schedule-${entry.schedule.scheduleId}`,
  );
});

/** Run the start hook and wait for the start-time Kestra work when the service exposes it. */
const bootstrap = async (instance) => {
  await instance.onApplicationBootstrap();
  await instance.startupSettled?.();
};

test('onApplicationBootstrap logs an ensure fault and does not stop startup (Ruling 11)', async () => {
  resetActivity();
  activeDb = scheduleDatabase({
    error: refusal('job-not-found'),
  });
  const configuration = serviceInstance.configuration;
  const originalDeployment = configuration.deployment;
  const originalError = console.error;
  const messages = [];
  configuration.deployment = {
    phase: 3,
    artifacts: { location: '/tmp/artifacts' },
    services: { kestra: true, applicationDatabase: true },
  };
  console.error = (message) => messages.push(String(message));
  try {
    await bootstrap(serviceInstance);
  } finally {
    console.error = originalError;
    configuration.deployment = originalDeployment;
  }
  assert.equal(messages.length, 1);
  assert.match(messages[0], /^System schedule ensure failed cause=/);
  assert.deepEqual(orchestrationCalls, [['deployDetailExpiryFlow']]);
});

test('onApplicationBootstrap uploads the detail expiry flow once (G13)', async () => {
  resetActivity();
  activeDb = database([
    ['cc.ensure_system_schedules', [{ result: { ready: true, created: [] } }]],
  ]);
  const configuration = serviceInstance.configuration;
  const originalDeployment = configuration.deployment;
  configuration.deployment = {
    phase: 3,
    artifacts: { location: '/tmp/artifacts' },
    services: { kestra: true, applicationDatabase: true },
  };
  try {
    await bootstrap(serviceInstance);
  } finally {
    configuration.deployment = originalDeployment;
  }
  assert.equal(statements('cc.ensure_system_schedules').length, 1);
  assert.deepEqual(orchestrationCalls, [['deployDetailExpiryFlow']]);
});

test('a detail expiry deploy fault logs its cause and leaves the system schedule ensure running (G13)', async () => {
  resetActivity();
  orchestrationFailAt = 'deployDetailExpiryFlow';
  activeDb = database([
    ['cc.ensure_system_schedules', [{ result: { ready: true, created: [] } }]],
  ]);
  const configuration = serviceInstance.configuration;
  const originalDeployment = configuration.deployment;
  const originalError = console.error;
  const messages = [];
  configuration.deployment = {
    phase: 3,
    artifacts: { location: '/tmp/artifacts' },
    services: { kestra: true, applicationDatabase: true },
  };
  console.error = (message) => messages.push(String(message));
  try {
    await bootstrap(serviceInstance);
  } finally {
    console.error = originalError;
    configuration.deployment = originalDeployment;
  }
  assert.equal(statements('cc.ensure_system_schedules').length, 1);
  assert.deepEqual(orchestrationCalls, [['deployDetailExpiryFlow']]);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /^Detail expiry flow deploy failed cause=Error$/);
});

test('onApplicationBootstrap returns while the Kestra client never answers (Q1b S5)', async () => {
  resetActivity();
  let releaseOrchestration;
  orchestrationHold = new Promise((resolve) => {
    releaseOrchestration = resolve;
  });
  activeDb = database([
    [
      'cc.ensure_system_schedules',
      [{ result: { ready: true, created: [seededEntry()] } }],
    ],
  ]);
  const configuration = serviceInstance.configuration;
  const originalDeployment = configuration.deployment;
  const originalConcurrency = configuration.jobBatchConcurrency;
  const originalError = console.error;
  const messages = [];
  configuration.deployment = {
    phase: 3,
    artifacts: { location: '/tmp/artifacts' },
    services: { kestra: true, applicationDatabase: true },
  };
  configuration.jobBatchConcurrency = 6;
  console.error = (message) => messages.push(String(message));
  let hook;
  let timer;
  try {
    hook = Promise.resolve(serviceInstance.onApplicationBootstrap());
    const outcome = await Promise.race([
      hook.then(() => 'returned'),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve('blocked'), 100);
      }),
    ]);
    assert.equal(
      outcome,
      'returned',
      'onApplicationBootstrap waited for the Kestra client.',
    );
  } finally {
    clearTimeout(timer);
    releaseOrchestration();
    await hook;
    await serviceInstance.startupSettled?.();
    orchestrationHold = null;
    console.error = originalError;
    configuration.deployment = originalDeployment;
    configuration.jobBatchConcurrency = originalConcurrency;
  }
  assert.equal(statements('cc.ensure_system_schedules').length, 1);
  assert.deepEqual(
    orchestrationCalls.map(([name]) => name),
    ['deployJobFlows', 'putScheduleFlow', 'deployDetailExpiryFlow'],
  );
  assert.equal(messages.length, 0);
});

test('onApplicationBootstrap logs both Kestra faults and completes while the Kestra client rejects', async () => {
  resetActivity();
  orchestrationReject = true;
  activeDb = database([
    [
      'cc.ensure_system_schedules',
      [{ result: { ready: true, created: [seededEntry()] } }],
    ],
  ]);
  const configuration = serviceInstance.configuration;
  const originalDeployment = configuration.deployment;
  const originalConcurrency = configuration.jobBatchConcurrency;
  const originalError = console.error;
  const messages = [];
  configuration.deployment = {
    phase: 3,
    artifacts: { location: '/tmp/artifacts' },
    services: { kestra: true, applicationDatabase: true },
  };
  configuration.jobBatchConcurrency = 6;
  console.error = (message) => messages.push(String(message));
  try {
    await bootstrap(serviceInstance);
  } finally {
    console.error = originalError;
    configuration.deployment = originalDeployment;
    configuration.jobBatchConcurrency = originalConcurrency;
  }
  assert.equal(statements('cc.ensure_system_schedules').length, 1);
  assert.deepEqual(
    orchestrationCalls.map(([name]) => name),
    ['deployJobFlows', 'deployDetailExpiryFlow'],
  );
  assert.deepEqual(messages, [
    'System schedule ensure failed cause=ServiceUnavailableException',
    'Detail expiry flow deploy failed cause=Error',
  ]);
});
