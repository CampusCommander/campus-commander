import assert from 'node:assert/strict';
import test from 'node:test';
import {
  InvalidScheduleError,
  isSupportedTimeZone,
  nextRunAt,
  parseJobScheduleBody,
  resolveJobScheduleBody,
} from './job-schedule-rule.ts';

const daily = (patch = {}) => {
  const body = parseJobScheduleBody({
    frequency: 'daily',
    runTime: '09:00',
    startDate: '2026-12-01',
    ...patch,
  });
  return resolveJobScheduleBody(body, body.timeZone ?? 'America/New_York');
};

test('the body refuses a field of another kind and a bad calendar date', () => {
  for (const body of [
    {
      frequency: 'daily',
      runTime: '09:00',
      startDate: '2026-12-01',
      weekdays: [1],
    },
    {
      frequency: 'weekly',
      runTime: '09:00',
      startDate: '2026-12-01',
      weekdays: [1],
    },
    {
      frequency: 'weekly',
      runTime: '09:00',
      startDate: '2026-12-01',
      weekdays: [1, 1],
      weekInterval: 1,
    },
    {
      frequency: 'monthly-day',
      runTime: '09:00',
      startDate: '2026-12-01',
      monthEdge: 'first',
      monthWeekday: 1,
    },
    {
      frequency: 'monthly-weekday',
      runTime: '09:00',
      startDate: '2026-12-01',
      monthWeekday: 1,
    },
    { frequency: 'daily', runTime: '09:00', startDate: '2026-02-30' },
    {
      frequency: 'daily',
      runTime: '09:00',
      startDate: '2026-12-01',
      endDate: '2026-11-30',
    },
    {
      frequency: 'daily',
      runTime: '09:00',
      startDate: '2026-12-01',
      timeZone: 'Mars/Olympus',
    },
    {
      frequency: 'daily',
      runTime: '09:00',
      startDate: '2026-12-01',
      cron: '* * * * *',
    },
  ])
    assert.throws(
      () => parseJobScheduleBody(body),
      InvalidScheduleError,
      JSON.stringify(body),
    );
});

test('a weekly rule counts its interval from the start date (G11)', () => {
  const rule = resolveJobScheduleBody(
    parseJobScheduleBody({
      frequency: 'weekly',
      runTime: '09:00',
      startDate: '2026-12-02',
      weekdays: [3],
      weekInterval: 2,
      timeZone: 'UTC',
    }),
    'UTC',
  );
  // 2026-12-02 is a Wednesday. Every other Wednesday from it.
  assert.equal(
    nextRunAt(rule, new Date('2026-12-02T00:00:00Z')),
    '2026-12-02T09:00:00.000Z',
  );
  assert.equal(
    nextRunAt(rule, new Date('2026-12-02T10:00:00Z')),
    '2026-12-16T09:00:00.000Z',
  );
});

test('the monthly rules hold the first and last day, position 5, and last weekday (G10)', () => {
  const first = resolveJobScheduleBody(
    parseJobScheduleBody({
      frequency: 'monthly-day',
      monthEdge: 'first',
      runTime: '09:00',
      startDate: '2026-01-01',
      timeZone: 'UTC',
    }),
    'UTC',
  );
  assert.equal(
    nextRunAt(first, new Date('2026-02-02T00:00:00Z')),
    '2026-03-01T09:00:00.000Z',
  );

  const last = resolveJobScheduleBody(
    parseJobScheduleBody({
      frequency: 'monthly-day',
      monthEdge: 'last',
      runTime: '23:30',
      startDate: '2026-01-01',
      timeZone: 'America/Los_Angeles',
    }),
    'America/Los_Angeles',
  );
  // Guard G8: the local date of the last day of February 2027, not the UTC date.
  assert.equal(
    nextRunAt(last, new Date('2027-02-01T08:00:00Z')),
    '2027-03-01T07:30:00.000Z',
  );

  const fifth = resolveJobScheduleBody(
    parseJobScheduleBody({
      frequency: 'monthly-weekday',
      monthWeekday: 7,
      monthWeekdayPosition: '5',
      runTime: '10:00',
      startDate: '2026-01-01',
      timeZone: 'UTC',
    }),
    'UTC',
  );
  // March 2026 holds five Sundays; April 2026 holds four, so April has no run.
  assert.equal(
    nextRunAt(fifth, new Date('2026-03-30T00:00:00Z')),
    '2026-05-31T10:00:00.000Z',
  );

  const lastWednesday = resolveJobScheduleBody(
    parseJobScheduleBody({
      frequency: 'monthly-weekday',
      monthWeekday: 3,
      monthWeekdayPosition: 'last',
      runTime: '12:00',
      startDate: '2026-01-01',
      timeZone: 'UTC',
    }),
    'UTC',
  );
  assert.equal(
    nextRunAt(lastWednesday, new Date('2026-12-01T00:00:00Z')),
    '2026-12-30T12:00:00.000Z',
  );
});

test('a monthly weekday position 2 keeps the local date near midnight (G8)', () => {
  const rule = resolveJobScheduleBody(
    parseJobScheduleBody({
      frequency: 'monthly-weekday',
      monthWeekday: 3,
      monthWeekdayPosition: '2',
      runTime: '00:30',
      startDate: '2026-01-01',
      timeZone: 'Pacific/Auckland',
    }),
    'Pacific/Auckland',
  );
  // The second Wednesday of January 2027 is 2027-01-13, 00:30 NZDT (UTC+13).
  assert.equal(
    nextRunAt(rule, new Date('2027-01-01T00:00:00Z')),
    '2027-01-12T11:30:00.000Z',
  );
});

test('the measured DST instants skip a spring gap and keep one repeated run (G9, G13)', () => {
  // Kestra lane 2026-03-08: the 02:30 daily cron fires no execution that day.
  const springGap = daily({ runTime: '02:30', startDate: '2026-03-07' });
  assert.equal(
    nextRunAt(springGap, new Date('2026-03-08T00:00:00Z')),
    '2026-03-09T06:30:00.000Z',
  );
  assert.equal(
    nextRunAt(springGap, new Date('2026-03-08T07:00:00Z')),
    '2026-03-09T06:30:00.000Z',
  );

  // Kestra lane 2026-03-08: the 01:30 daily cron fires at 01:30-05:00.
  const springBefore = daily({ runTime: '01:30', startDate: '2026-03-07' });
  assert.equal(
    nextRunAt(springBefore, new Date('2026-03-08T00:00:00Z')),
    '2026-03-08T06:30:00.000Z',
  );

  // Kestra lane 2026-11-01: the 02:30 daily cron fires at 02:30-05:00.
  const fallAfter = daily({ runTime: '02:30', startDate: '2026-10-31' });
  assert.equal(
    nextRunAt(fallAfter, new Date('2026-11-01T00:00:00Z')),
    '2026-11-01T07:30:00.000Z',
  );

  // Kestra lane 2026-11-01: the 01:30 daily cron fires once, at 01:30-04:00.
  const fall = daily({ runTime: '01:30', startDate: '2026-10-31' });
  assert.equal(
    nextRunAt(fall, new Date('2026-11-01T00:00:00Z')),
    '2026-11-01T05:30:00.000Z',
  );
  // The run happens once: after the earlier instant the next run is the next day.
  assert.equal(
    nextRunAt(fall, new Date('2026-11-01T06:00:00Z')),
    '2026-11-02T06:30:00.000Z',
  );
});

test('the dates bound every run and an ended rule answers null (G12)', () => {
  const rule = daily({
    runTime: '09:00',
    startDate: '2026-12-10',
    endDate: '2026-12-12',
  });
  assert.equal(
    nextRunAt(rule, new Date('2026-12-09T00:00:00Z')),
    '2026-12-10T14:00:00.000Z',
  );
  assert.equal(nextRunAt(rule, new Date('2026-12-12T15:00:00Z')), null);
  // An end date far north of UTC: the local date of the last run is the end date.
  const west = daily({
    runTime: '23:30',
    startDate: '2026-12-01',
    endDate: '2026-12-31',
    timeZone: 'America/Los_Angeles',
  });
  assert.equal(
    nextRunAt(west, new Date('2026-12-31T08:00:00Z')),
    '2027-01-01T07:30:00.000Z',
  );
  assert.equal(nextRunAt(west, new Date('2027-01-01T08:00:00Z')), null);
});

test('a repeated wall clock runs at its earlier instant in a positive-offset fold (G9)', () => {
  const berlin = resolveJobScheduleBody(
    parseJobScheduleBody({
      frequency: 'daily',
      runTime: '02:30',
      startDate: '2026-10-24',
      timeZone: 'Europe/Berlin',
    }),
    'Europe/Berlin',
  );
  // Europe/Berlin repeats 02:30 on 2026-10-25 at 00:30Z (CEST) and 01:30Z (CET).
  assert.equal(
    nextRunAt(berlin, new Date('2026-10-24T22:00:00Z')),
    '2026-10-25T00:30:00.000Z',
  );
  // The earlier instant passed, so the repeated date runs once and does not run again.
  assert.equal(
    nextRunAt(berlin, new Date('2026-10-25T00:45:00Z')),
    '2026-10-26T01:30:00.000Z',
  );

  const sydney = resolveJobScheduleBody(
    parseJobScheduleBody({
      frequency: 'daily',
      runTime: '02:30',
      startDate: '2026-04-04',
      timeZone: 'Australia/Sydney',
    }),
    'Australia/Sydney',
  );
  // Australia/Sydney repeats 02:30 on 2026-04-05 at 15:30Z (AEDT) and 16:30Z (AEST).
  assert.equal(
    nextRunAt(sydney, new Date('2026-04-04T14:00:00Z')),
    '2026-04-04T15:30:00.000Z',
  );

  const lordHowe = resolveJobScheduleBody(
    parseJobScheduleBody({
      frequency: 'daily',
      runTime: '01:45',
      startDate: '2026-04-04',
      timeZone: 'Australia/Lord_Howe',
    }),
    'Australia/Lord_Howe',
  );
  // The half-hour fold repeats 01:45 on 2026-04-05 at 14:45Z (+11) and 15:15Z (+10:30).
  assert.equal(
    nextRunAt(lordHowe, new Date('2026-04-04T14:00:00Z')),
    '2026-04-04T14:45:00.000Z',
  );
});

test('a skipped time that crosses midnight runs nothing on that rule date (G9, G13)', () => {
  // America/Nuuk jumps from 23:00 to 00:00 on 2027-03-28, so 2027-03-27 23:30 is skipped.
  // Kestra 1.3.37 drops a cron date in the gap; the next weekly run is 2027-04-03 23:30 -01.
  const weekly = resolveJobScheduleBody(
    parseJobScheduleBody({
      frequency: 'weekly',
      weekdays: [6],
      weekInterval: 1,
      runTime: '23:30',
      startDate: '2027-03-27',
      timeZone: 'America/Nuuk',
    }),
    'America/Nuuk',
  );
  assert.equal(
    nextRunAt(weekly, new Date('2027-03-28T01:15:00Z')),
    '2027-04-04T00:30:00.000Z',
  );
  // The rule date is the end date and its clock is skipped, so the rule has no run.
  const ended = resolveJobScheduleBody(
    parseJobScheduleBody({
      frequency: 'weekly',
      weekdays: [6],
      weekInterval: 1,
      runTime: '23:30',
      startDate: '2027-03-27',
      endDate: '2027-03-27',
      timeZone: 'America/Nuuk',
    }),
    'America/Nuuk',
  );
  assert.equal(nextRunAt(ended, new Date('2027-03-28T01:15:00Z')), null);
  // The daily kind skips 2027-03-27 and runs next at 2027-03-28 23:30 -01.
  const daily = resolveJobScheduleBody(
    parseJobScheduleBody({
      frequency: 'daily',
      runTime: '23:30',
      startDate: '2027-03-27',
      timeZone: 'America/Nuuk',
    }),
    'America/Nuuk',
  );
  assert.equal(
    nextRunAt(daily, new Date('2027-03-28T01:15:00Z')),
    '2027-03-29T00:30:00.000Z',
  );
});

test('an absent zone takes the effective zone, and a bad zone is refused', () => {
  assert.equal(isSupportedTimeZone('America/New_York'), true);
  assert.equal(isSupportedTimeZone('posix/America/New_York'), false);
  assert.equal(isSupportedTimeZone('right/America/New_York'), false);
  assert.equal(isSupportedTimeZone('Not/AZone'), false);
  const body = parseJobScheduleBody({
    frequency: 'daily',
    runTime: '09:00',
    startDate: '2026-12-01',
  });
  assert.equal(body.timeZone, undefined);
  assert.equal(
    resolveJobScheduleBody(body, 'Europe/Berlin').timeZone,
    'Europe/Berlin',
  );
  assert.throws(
    () => resolveJobScheduleBody(body, 'Not/AZone'),
    InvalidScheduleError,
  );
});
