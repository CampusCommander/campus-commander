import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_CUSTOMER_TIME_ZONE,
  customerTimeZoneReceiptSchema,
  customerTimeZoneWriteSchema,
  jobScheduleBodySchema,
  jobScheduleListQuerySchema,
  jobScheduleListSchema,
  jobScheduleResponseSchema,
  jobScheduleRowSchema,
} from './job-schedules.ts';
import { scheduleDisplayIdSchema } from './job-identifiers.ts';
import { nextRuns, resolveJobScheduleBody } from './job-schedule-rule.ts';

const schedule = {
  scheduleId: '11111111-1111-4111-8111-111111111111',
  frequency: 'weekly',
  weekdays: [1, 5],
  weekInterval: 2,
  monthEdge: null,
  monthWeekday: null,
  monthWeekdayPosition: null,
  runTime: '09:30',
  timeZone: 'America/New_York',
  startDate: '2026-12-14',
  endDate: null,
  enabled: true,
  pausedReason: null,
  lastSkip: null,
  createdAt: '2026-12-13T19:00:00.000000+00:00',
  changedAt: '2026-12-13T19:00:00.000000+00:00',
  nextRunAt: '2026-12-14T14:30:00.000Z',
  displayId: 'SCH-001',
  system: false,
  status: 'active',
  job: {
    displayId: 'UPD-001',
    action: 'update-device-annotations',
    entityType: 'device',
    targetCount: 2,
  },
  createdBy: {
    id: '22222222-2222-4222-8222-222222222222',
    displayName: 'Schedule Owner',
  },
  changedBy: null,
  pausedBy: null,
  pausedAt: null,
  lastRun: null,
  canManage: false,
};

test('the schedule body takes one rule and refuses an unknown field', () => {
  assert.equal(
    jobScheduleBodySchema.safeParse({
      frequency: 'daily',
      runTime: '09:30',
      startDate: '2026-12-14',
    }).success,
    true,
  );
  for (const body of [
    { frequency: 'daily', runTime: '09:30', startDate: '14/12/2026' },
    { frequency: 'daily', runTime: '09:30:00', startDate: '2026-12-14' },
    { frequency: 'hourly', runTime: '09:30', startDate: '2026-12-14' },
    {
      frequency: 'daily',
      runTime: '09:30',
      startDate: '2026-12-14',
      cron: '* * * * *',
    },
    {
      frequency: 'weekly',
      runTime: '09:30',
      startDate: '2026-12-14',
      weekdays: [],
    },
    {
      frequency: 'weekly',
      runTime: '09:30',
      startDate: '2026-12-14',
      weekdays: [0],
    },
    {
      frequency: 'monthly-weekday',
      runTime: '09:30',
      startDate: '2026-12-14',
      monthWeekday: 3,
      monthWeekdayPosition: '6',
    },
  ])
    assert.equal(
      jobScheduleBodySchema.safeParse(body).success,
      false,
      JSON.stringify(body),
    );
});

test('the schedule answer holds the rule, its state, and one skip', () => {
  assert.deepEqual(
    jobScheduleResponseSchema.parse({ schedule }).schedule,
    schedule,
  );
  const skipped = {
    ...schedule,
    enabled: false,
    status: 'paused',
    pausedReason: 'permission-changed',
    pausedBy: {
      id: '33333333-3333-4333-8333-333333333333',
      displayName: 'Pausing Admin',
    },
    pausedAt: '2026-12-14T14:30:00.000Z',
    nextRunAt: null,
    lastSkip: {
      dueAt: '2026-12-14T14:30:00.000Z',
      reason: 'overlap',
    },
  };
  assert.equal(
    jobScheduleResponseSchema.safeParse({ schedule: skipped }).success,
    true,
  );
  for (const patch of [
    { enabled: 'yes' },
    { pausedReason: 'overlap' },
    { lastSkip: { dueAt: '2026-12-14T14:30:00.000Z', reason: 'busy' } },
    { nextRunAt: '2026-12-14 14:30' },
    { displayId: 'SCH-01' },
    { status: 'running' },
    { system: 'no' },
    {
      job: {
        displayId: 'UPD-001',
        action: 'unknown',
        entityType: 'device',
        targetCount: 2,
      },
    },
    { createdBy: null },
    {
      lastRun: {
        number: 1,
        status: 'running',
        createdAt: '2026-12-13T19:00:00.000Z',
        startedAt: null,
        finishedAt: null,
        extra: true,
      },
    },
  ])
    assert.equal(
      jobScheduleResponseSchema.safeParse({
        schedule: { ...schedule, ...patch },
      }).success,
      false,
      JSON.stringify(patch),
    );
});

test('the row schema keeps the 11a fields and the extended answer alone takes the 11c fields', () => {
  const {
    nextRunAt: _next,
    displayId: _id,
    system: _system,
    status: _status,
    job: _job,
    createdBy: _by,
    changedBy: _changed,
    pausedBy: _pausedBy,
    pausedAt: _pausedAt,
    lastRun: _lastRun,
    canManage: _canManage,
    ...row
  } = schedule;
  assert.equal(jobScheduleRowSchema.safeParse(row).success, true);
  assert.equal(jobScheduleRowSchema.safeParse(schedule).success, false);
  assert.equal(scheduleDisplayIdSchema.safeParse('SCH-1000').success, true);
  assert.equal(scheduleDisplayIdSchema.safeParse('SCH-10').success, false);
  assert.equal(DEFAULT_CUSTOMER_TIME_ZONE, 'America/New_York');
});

test('the list query and answer take the Ruling 6 shape', () => {
  const query = jobScheduleListQuerySchema.parse({
    status: 'active,paused',
    createdBy: '22222222-2222-4222-8222-222222222222',
    system: 'true',
    limit: '25',
  });
  assert.deepEqual(query.status, ['active', 'paused']);
  assert.equal(query.system, true);
  assert.equal(query.limit, 25);
  assert.equal(
    jobScheduleListQuerySchema.safeParse({ extra: '1' }).success,
    false,
  );
  assert.equal(
    jobScheduleListQuerySchema.safeParse({ system: 'yes' }).success,
    false,
  );
  const answer = {
    schedules: [schedule],
    matching: 1,
    nextCursor: null,
    observedAt: '2026-12-13T19:00:00.000Z',
  };
  assert.equal(jobScheduleListSchema.safeParse(answer).success, true);
  assert.equal(
    jobScheduleListSchema.safeParse({ ...answer, matching: -1 }).success,
    false,
  );
});

test('nextRuns answers the next runs after an instant, including the skipped spring date', () => {
  const rule = resolveJobScheduleBody(
    { frequency: 'daily', runTime: '02:30', startDate: '2026-03-07' },
    'America/New_York',
  );
  // The measured Kestra lane runs nothing on 2026-03-08 for a skipped local time.
  assert.deepEqual(nextRuns(rule, new Date('2026-03-07T12:00:00.000Z'), 3), [
    '2026-03-09T06:30:00.000Z',
    '2026-03-10T06:30:00.000Z',
    '2026-03-11T06:30:00.000Z',
  ]);
  assert.deepEqual(nextRuns(rule, new Date('2026-03-07T12:00:00.000Z'), 0), []);
});

test('the time zone write takes an exact request, customer, revision, and zone', () => {
  const input = {
    requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    customerId: 'C0123456',
    expectedRevision: 0,
    timeZone: 'America/New_York',
  };
  assert.equal(customerTimeZoneWriteSchema.safeParse(input).success, true);
  for (const patch of [
    { requestId: null },
    { customerId: 'example' },
    { expectedRevision: -1 },
    { expectedRevision: 2147483647 },
    { timeZone: '' },
    { timeZone: 'x'.repeat(65) },
    { settings: { displayName: 'District' } },
  ])
    assert.equal(
      customerTimeZoneWriteSchema.safeParse({ ...input, ...patch }).success,
      false,
      JSON.stringify(patch),
    );
  const receipt = {
    requestId: input.requestId,
    customerId: input.customerId,
    revision: 1,
    timeZone: input.timeZone,
    savedAt: '2026-12-13T19:00:00.000000+00:00',
  };
  assert.equal(customerTimeZoneReceiptSchema.safeParse(receipt).success, true);
});
