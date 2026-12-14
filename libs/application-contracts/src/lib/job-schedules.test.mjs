import assert from 'node:assert/strict';
import test from 'node:test';
import {
  customerTimeZoneReceiptSchema,
  customerTimeZoneWriteSchema,
  jobScheduleBodySchema,
  jobScheduleResponseSchema,
} from './job-schedules.ts';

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
    pausedReason: 'permission-changed',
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
  ])
    assert.equal(
      jobScheduleResponseSchema.safeParse({
        schedule: { ...schedule, ...patch },
      }).success,
      false,
      JSON.stringify(patch),
    );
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
