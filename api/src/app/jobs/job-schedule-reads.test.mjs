import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import esbuild from 'esbuild';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { jobScheduleListQuerySchema } from '@campus/application-contracts';
import {
  nextRuns,
  resolveJobScheduleBody,
} from '@campus/application-contracts';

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

const { JobScheduleReads } = await import('./job-schedule-reads.ts');
const { JobScheduleListController } = await import(
  './job-schedule-list.controller.ts'
);

const CUSTOMER = 'C0123456';
const ACTOR = '44444444-4444-4444-8444-444444444444';
const CREATOR = '22222222-2222-4222-8222-222222222222';

const session = {
  identity: {
    id: ACTOR,
    displayName: 'Grace Hopper',
    permissions: ['identity:read'],
    permissionVersion: 3,
    grants: [],
    preferences: { theme: 'system', navigationCollapsed: false },
  },
  expiresAt: '2026-12-14T13:00:00.000Z',
  csrfToken: 'a'.repeat(64),
};

/** One joined row of the reader SQL, with the aliases of job-schedule-reads.ts. */
const joinedRow = (overrides = {}) => ({
  schedule_id: '11111111-1111-4111-8111-111111111111',
  frequency: 'daily',
  weekdays: null,
  week_interval: null,
  month_edge: null,
  month_weekday: null,
  month_weekday_position: null,
  run_time: '09:00',
  timezone: 'America/New_York',
  start_date: '2026-12-01',
  end_date: null,
  enabled: true,
  paused_reason: null,
  system: false,
  display_number: 7,
  schedule_display_id: 'SCH-007',
  created_at: '2026-12-13T11:00:00.000Z',
  changed_at: '2026-12-13T11:00:00.000Z',
  paused_at: null,
  created_by_id: CREATOR,
  created_by_name: 'Schedule Creator',
  changed_by_id: null,
  changed_by_name: null,
  paused_by_id: null,
  paused_by_name: null,
  job_display_id: 'UPD-001',
  job_kind: 'device-update',
  job_type: 'deviceUpdate',
  job_action: null,
  job_detail_action: 'annotatedLocation',
  job_entity_type: 'device',
  job_target_count: 2,
  job_device_count: null,
  last_skip_due_at: null,
  last_skip_reason: null,
  last_run_number: null,
  last_run_status: null,
  last_run_created_at: null,
  last_run_started_at: null,
  last_run_finished_at: null,
  can_manage: false,
  ...overrides,
});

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

const clockAt = (iso) => {
  let reads = 0;
  const now = () => {
    reads += 1;
    return new Date(iso);
  };
  return { now, reads: () => reads };
};

test('the answer carries the Ruling 1 fields, the newest run, and one observed clock (G7)', async () => {
  const observed = clockAt('2026-12-13T12:00:00.000Z');
  const db = database([
    [
      'FROM cc.job_schedules s',
      [
        joinedRow({
          system: true,
          display_number: 7,
          schedule_display_id: 'SCH-007',
          changed_by_id: ACTOR,
          changed_by_name: 'Grace Hopper',
          last_skip_due_at: '2026-12-12T14:00:00.000Z',
          last_skip_reason: 'overlap',
          last_run_number: 5,
          last_run_status: 'completed-with-errors',
          last_run_created_at: '2026-12-12T14:00:01.000Z',
          last_run_started_at: '2026-12-12T14:00:02.000Z',
          last_run_finished_at: '2026-12-12T14:05:00.000Z',
        }),
      ],
    ],
  ]);
  const reads = new JobScheduleReads(db, observed.now);
  const answer = await reads.readByScheduleId(session, CUSTOMER, 'SCH-007');
  assert.equal(observed.reads(), 1);
  assert.deepEqual(answer, {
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
    lastSkip: { dueAt: '2026-12-12T14:00:00.000Z', reason: 'overlap' },
    createdAt: '2026-12-13T11:00:00.000Z',
    changedAt: '2026-12-13T11:00:00.000Z',
    nextRunAt: '2026-12-13T14:00:00.000Z',
    displayId: 'SCH-007',
    system: true,
    status: 'active',
    job: {
      displayId: 'UPD-001',
      action: 'update-device-annotations',
      entityType: 'device',
      targetCount: 2,
    },
    createdBy: { id: CREATOR, displayName: 'Schedule Creator' },
    changedBy: { id: ACTOR, displayName: 'Grace Hopper' },
    pausedBy: null,
    pausedAt: null,
    lastRun: {
      number: 5,
      status: 'completed-with-errors',
      createdAt: '2026-12-12T14:00:01.000Z',
      startedAt: '2026-12-12T14:00:02.000Z',
      finishedAt: '2026-12-12T14:05:00.000Z',
    },
    canManage: false,
  });
  assert.deepEqual(db.calls[0][1], [ACTOR, 3, CUSTOMER, 7]);
  assert.match(
    db.calls[0][0],
    /cc\.job_visible\(\$1,\$2,\$3,j\.requested_by,j\.target_org_unit_paths\)/,
  );
  assert.match(
    db.calls[0][0],
    /cc\.job_in_view\(cc\.job_viewer\(\$1,\$2,ARRAY\['jobs:manage'\]\),NULL::uuid,j\.target_org_unit_paths\)/,
  );
  assert.match(db.calls[0][0], /s\.created_by=\$1 OR/);
});

test('the job block reads target_count for a new-model import apply row', async () => {
  const observed = clockAt('2026-12-13T12:00:00.000Z');
  const db = database([
    [
      'FROM cc.job_schedules s',
      [
        joinedRow({
          job_display_id: 'CHG-001',
          job_kind: 'device-import-apply',
          job_type: 'deviceImportApply',
          job_action: 'apply-device-import',
          job_detail_action: null,
          job_target_count: 7,
          job_device_count: null,
        }),
      ],
    ],
  ]);
  const reads = new JobScheduleReads(db, observed.now);
  const answer = await reads.readByScheduleId(session, CUSTOMER, 'SCH-007');
  assert.equal(answer.job.action, 'apply-device-import');
  assert.equal(answer.job.targetCount, 7);
});

test('status and order follow Ruling 5 and Ruling 6 (G3)', async () => {
  const observed = clockAt('2026-12-13T12:00:00.000Z');
  const rows = [
    joinedRow({
      schedule_id: '21111111-1111-4111-8111-111111111111',
      display_number: 2,
      schedule_display_id: 'SCH-002',
      enabled: true,
      end_date: '2026-12-01',
    }),
    joinedRow({
      schedule_id: '41111111-1111-4111-8111-111111111111',
      display_number: 4,
      schedule_display_id: 'SCH-004',
      enabled: false,
      paused_at: '2026-12-13T10:00:00.000Z',
      paused_by_id: ACTOR,
      paused_by_name: 'Grace Hopper',
    }),
    joinedRow({
      schedule_id: '51111111-1111-4111-8111-111111111111',
      display_number: 5,
      schedule_display_id: 'SCH-005',
      run_time: '10:00',
    }),
    joinedRow({
      schedule_id: '31111111-1111-4111-8111-111111111111',
      display_number: 3,
      schedule_display_id: 'SCH-003',
      run_time: '08:00',
    }),
    joinedRow({
      schedule_id: '61111111-1111-4111-8111-111111111111',
      display_number: 6,
      schedule_display_id: 'SCH-006',
      enabled: false,
      end_date: '2026-12-01',
    }),
  ];
  const db = database([['FROM cc.job_schedules s', rows]]);
  const reads = new JobScheduleReads(db, observed.now);
  const answer = await reads.list(
    session,
    CUSTOMER,
    jobScheduleListQuerySchema.parse({}),
  );
  assert.deepEqual(
    answer.schedules.map((entry) => [
      entry.displayId,
      entry.status,
      entry.nextRunAt,
    ]),
    [
      ['SCH-003', 'active', '2026-12-13T13:00:00.000Z'],
      ['SCH-005', 'active', '2026-12-13T15:00:00.000Z'],
      ['SCH-004', 'paused', null],
      ['SCH-002', 'ended', null],
      ['SCH-006', 'ended', null],
    ],
  );
  assert.equal(answer.matching, 5);
  assert.equal(answer.nextCursor, null);
  assert.equal(observed.reads(), 1);
  const paused = answer.schedules.find(
    (entry) => entry.displayId === 'SCH-004',
  );
  assert.deepEqual(paused.pausedBy, {
    id: ACTOR,
    displayName: 'Grace Hopper',
  });
  assert.equal(paused.pausedAt, '2026-12-13T10:00:00.000Z');
});

test('the list nextRunAt equals nextRuns(rule, observedAt, 1) across the spring gap (G8)', async () => {
  const observedIso = '2026-03-07T12:00:00.000Z';
  const observed = clockAt(observedIso);
  const db = database([
    [
      'FROM cc.job_schedules s',
      [
        joinedRow({
          frequency: 'daily',
          run_time: '02:30',
          start_date: '2026-03-07',
          timezone: 'America/New_York',
          display_number: 1,
          schedule_display_id: 'SCH-001',
        }),
      ],
    ],
  ]);
  const reads = new JobScheduleReads(db, observed.now);
  const answer = await reads.list(
    session,
    CUSTOMER,
    jobScheduleListQuerySchema.parse({}),
  );
  const rule = resolveJobScheduleBody(
    { frequency: 'daily', runTime: '02:30', startDate: '2026-03-07' },
    'America/New_York',
  );
  assert.deepEqual(nextRuns(rule, new Date(observedIso), 3), [
    '2026-03-09T06:30:00.000Z',
    '2026-03-10T06:30:00.000Z',
    '2026-03-11T06:30:00.000Z',
  ]);
  assert.deepEqual(nextRuns(rule, new Date(observedIso), 1), [
    '2026-03-09T06:30:00.000Z',
  ]);
  assert.equal(answer.observedAt, observedIso);
  assert.equal(answer.schedules[0].nextRunAt, '2026-03-09T06:30:00.000Z');
});

test('filters, status count, and the keyset cursor concatenate pages with no gap (G4)', async () => {
  const observed = clockAt('2026-12-13T12:00:00.000Z');
  const rows = [1, 2, 3, 4, 5].map((number) =>
    joinedRow({
      schedule_id: `11111111-1111-4111-8111-11111111110${number}`,
      display_number: number,
      schedule_display_id: `SCH-00${number}`,
      run_time: `0${number}:00`,
      enabled: number !== 2,
      system: number !== 5,
    }),
  );
  const db = database([['FROM cc.job_schedules s', rows]]);
  const reads = new JobScheduleReads(db, observed.now);
  const all = await reads.list(
    session,
    CUSTOMER,
    jobScheduleListQuerySchema.parse({}),
  );
  assert.equal(all.matching, 5);
  const first = await reads.list(
    session,
    CUSTOMER,
    jobScheduleListQuerySchema.parse({
      status: 'active',
      createdBy: CREATOR,
      system: 'true',
      limit: '2',
    }),
  );
  assert.equal(first.matching, 4);
  assert.deepEqual(
    first.schedules.map((entry) => entry.displayId),
    ['SCH-001', 'SCH-003'],
  );
  assert.ok(first.nextCursor);
  const filterStatement = db.calls[1];
  assert.match(filterStatement[0], /s\.system=\$4/);
  assert.match(filterStatement[0], /s\.created_by=ANY\(\$5::uuid\[\]\)/);
  assert.deepEqual(filterStatement[1], [ACTOR, 3, CUSTOMER, true, [CREATOR]]);
  const second = await reads.list(
    session,
    CUSTOMER,
    jobScheduleListQuerySchema.parse({
      status: 'active',
      createdBy: CREATOR,
      system: 'true',
      limit: '2',
      cursor: first.nextCursor,
    }),
  );
  assert.equal(second.matching, 4);
  assert.deepEqual(
    second.schedules.map((entry) => entry.displayId),
    ['SCH-004', 'SCH-005'],
  );
  assert.equal(second.nextCursor, null);
  assert.deepEqual(
    [...first.schedules, ...second.schedules].map((entry) => entry.displayId),
    ['SCH-001', 'SCH-003', 'SCH-004', 'SCH-005'],
  );
  await assert.rejects(
    reads.list(
      session,
      CUSTOMER,
      jobScheduleListQuerySchema.parse({ cursor: 'not-a-cursor' }),
    ),
    (error) =>
      error instanceof BadRequestException &&
      error.getResponse().error === 'invalid-cursor',
  );
});

test('read by schedule ID answers 404 with no detail for missing and invalid IDs (Ruling 8)', async () => {
  const observed = clockAt('2026-12-13T12:00:00.000Z');
  let calls = 0;
  const db = {
    connection: {
      async query() {
        calls += 1;
        return { rows: [] };
      },
    },
  };
  const reads = new JobScheduleReads(db, observed.now);
  for (const id of ['SCH-999', 'SCH-01', 'abc']) {
    await assert.rejects(
      reads.readByScheduleId(session, CUSTOMER, id),
      (error) =>
        error instanceof NotFoundException &&
        JSON.stringify(error.getResponse()) ===
          JSON.stringify({ error: 'schedule-not-found' }),
    );
  }
  // The malformed IDs never reach the database.
  assert.equal(calls, 1);
});

test('a read refusal maps 42501 to forbidden and other faults to 503', async () => {
  const observed = clockAt('2026-12-13T12:00:00.000Z');
  for (const [code, exception, reason] of [
    ['42501', ForbiddenException, 'forbidden'],
    ['08006', ServiceUnavailableException, 'schedule-store-unavailable'],
  ]) {
    const db = {
      connection: {
        async query() {
          throw Object.assign(new Error('fault'), { code });
        },
      },
    };
    const reads = new JobScheduleReads(db, observed.now);
    await assert.rejects(
      reads.readByJob(session, CUSTOMER, 'UPD-001'),
      (error) =>
        error instanceof exception && error.getResponse().error === reason,
    );
  }
});

test('read by job answers null for a job without a schedule and 404 for an invisible job', async () => {
  const observed = clockAt('2026-12-13T12:00:00.000Z');
  const empty = database([['j.display_id=$4', [{ schedule_id: null }]]]);
  const reads = new JobScheduleReads(empty, observed.now);
  assert.equal(await reads.readByJob(session, CUSTOMER, 'UPD-001'), null);
  assert.match(
    empty.calls[0][0],
    /LEFT JOIN cc\.job_schedules s ON s\.job_id=j\.job_id/,
  );
  assert.match(
    empty.calls[0][0],
    /cc\.job_visible\(\$1,\$2,\$3,j\.requested_by,j\.target_org_unit_paths\)/,
  );
  const invisible = database([['j.display_id=$4', []]]);
  await assert.rejects(
    new JobScheduleReads(invisible, observed.now).readByJob(
      session,
      CUSTOMER,
      'UPD-001',
    ),
    (error) =>
      error instanceof NotFoundException &&
      JSON.stringify(error.getResponse()) ===
        JSON.stringify({ error: 'job-not-found' }),
  );
});

test('readById answers 404 schedule-not-found when the row is gone', async () => {
  const observed = clockAt('2026-12-13T12:00:00.000Z');
  const db = database([['s.schedule_id=$4', []]]);
  await assert.rejects(
    new JobScheduleReads(db, observed.now).readById(
      session,
      CUSTOMER,
      '11111111-1111-4111-8111-111111111111',
    ),
    (error) =>
      error instanceof NotFoundException &&
      JSON.stringify(error.getResponse()) ===
        JSON.stringify({ error: 'schedule-not-found' }),
  );
});

test('the list controller parses its query and answers 404 for a malformed schedule ID', async () => {
  const observed = clockAt('2026-12-13T12:00:00.000Z');
  const db = database([
    [
      'FROM cc.job_schedules s',
      [joinedRow({ display_number: 7, schedule_display_id: 'SCH-007' })],
    ],
  ]);
  const reads = new JobScheduleReads(db, observed.now);
  const customer = async () => CUSTOMER;
  const controller = new JobScheduleListController({ customer }, reads);
  const request = { session };
  const listed = await controller.list(request, { limit: '2', system: 'true' });
  assert.equal(listed.schedules.length, 1);
  assert.match(db.calls[0][0], /s\.system=\$4/);
  const read = await controller.read(request, 'SCH-007');
  assert.equal(read.schedule.displayId, 'SCH-007');
  await assert.rejects(
    controller.read(request, 'abc'),
    (error) =>
      error instanceof NotFoundException &&
      JSON.stringify(error.getResponse()) ===
        JSON.stringify({ error: 'schedule-not-found' }),
  );
});
