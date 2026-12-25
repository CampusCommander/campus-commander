import { describe, expect, it } from 'vitest';
import type {
  JobExecution,
  JobSchedule,
  JobSummary,
} from '@campus/application-contracts';
import type { AuthStore } from '../auth.store';
import {
  SCHEDULE_STATUS_LABELS,
  canDeleteSchedule,
  canManageSchedule,
  scheduleDeleteLines,
  scheduleEditBody,
  scheduleEditState,
  scheduleFilterLabel,
  scheduleFilterQuery,
  scheduleFooterCount,
  scheduleFullView,
  scheduleGridRow,
  scheduleJobLine,
  scheduleRangeText,
  scheduleRuleOf,
  scheduleRunDuration,
  scheduleRunProgressLines,
  scheduleRunRow,
  scheduleScopeCardText,
  scheduleSummaryMeta,
  scheduleWriteMessage,
  sameScheduleFilters,
  type ScheduleFilter,
} from './schedule-fields';
import { scheduleNextRunLines } from './schedule-fields';

const now = new Date('2026-12-17T12:00:00.000Z'); // Dec 17, 7:00 AM in New York
const dana = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  displayName: 'Dana Whitfield',
};
const priya = {
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  displayName: 'Priya Nair',
};
const lee = {
  id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  displayName: 'Lee Okafor',
};
const reserved = {
  id: '6b1e7c10-3f5a-4a2e-9d8c-1a2b3c4d5e6f',
  displayName: 'Campus Commander',
};

const progress = (overrides: Partial<JobExecution['progress']> = {}) => ({
  total: 42,
  succeeded: 40,
  failed: 2,
  unknown: 0,
  skipped: 0,
  expired: 0,
  cancelled: 0,
  pending: 0,
  ...overrides,
});

const schedule = (overrides: Partial<JobSchedule> = {}): JobSchedule => ({
  scheduleId: '11111111-1111-4111-8111-111111111111',
  displayId: 'SCH-004',
  system: false,
  status: 'active',
  enabled: true,
  frequency: 'weekly',
  weekdays: [5],
  weekInterval: 2,
  monthEdge: null,
  monthWeekday: null,
  monthWeekdayPosition: null,
  runTime: '06:00',
  timeZone: 'America/New_York',
  startDate: '2026-11-27',
  endDate: null,
  pausedReason: null,
  lastSkip: null,
  nextRunAt: '2026-12-25T11:00:00.000Z',
  createdAt: '2026-11-20T15:00:00.000Z',
  changedAt: '2026-11-20T15:00:00.000Z',
  createdBy: dana,
  changedBy: dana,
  pausedBy: null,
  pausedAt: null,
  job: {
    displayId: 'CMD-118',
    action: 'reboot-devices',
    entityType: 'device',
    targetCount: 42,
  },
  canManage: false,
  lastRun: {
    number: 2,
    status: 'completed-with-errors',
    createdAt: '2026-12-11T11:00:00.000Z',
    startedAt: '2026-12-11T11:00:00.000Z',
    finishedAt: '2026-12-11T11:09:00.000Z',
  },
  ...overrides,
});

const execution = (overrides: Partial<JobExecution> = {}): JobExecution => ({
  number: 2,
  trigger: 'schedule',
  status: 'completed-with-errors',
  progress: progress(),
  failure: null,
  createdAt: '2026-12-11T11:00:00.000Z',
  startedAt: '2026-12-11T11:00:00.000Z',
  finishedAt: '2026-12-11T11:09:00.000Z',
  ...overrides,
});

const auth = (
  coverage: { action: string; coverage: 'all' | 'scoped' }[] = [],
  options: {
    grants?: { action: string; scope?: { kind: string } }[];
    id?: string;
    phase?: number;
    auditPlatform?: boolean;
  } = {},
) =>
  ({
    metadata: () => ({ phase: options.phase ?? 3 }),
    session: () => ({
      identity: {
        id: options.id ?? dana.id,
        grants: options.grants ?? [],
        assetCoverage: coverage,
      },
    }),
    can: (action: string, scope?: { kind?: string }) =>
      !!options.auditPlatform &&
      action === 'audit:read' &&
      scope?.kind === 'platform',
  }) as unknown as InstanceType<typeof AuthStore>;

describe('schedule text and fields', () => {
  it('builds the SCH-004 grid row from the approved mockup', () => {
    const row = scheduleGridRow(schedule(), now);
    expect(row.jobLine).toBe('Reboot devices · 42 devices');
    expect(row.repeats).toBe('Every other Friday at 6:00 AM Eastern');
    expect(row.starts).toBe('Starting Nov 27, 2026');
    expect(row.nextDate).toBe('Fri, Dec 25');
    expect(row.nextTime).toBe('6:00 AM');
    expect(row.lastRun).toMatchObject({
      label: 'Completed with errors',
      jobId: 'CMD-118',
      linkText: 'CMD-118 · Dec 11',
    });
    expect(row.statusLabel).toBe('Active');
    expect(row.statusLine).toBe('');
    expect(row.createdBy).toBe('Dana Whitfield');
    expect(row.createdByLine).toBe('');
  });

  it('shows a system sync schedule as Campus Commander with Job settings', () => {
    const row = scheduleGridRow(
      schedule({
        displayId: 'SCH-001',
        system: true,
        frequency: 'daily',
        weekdays: null,
        weekInterval: null,
        runTime: '02:00',
        startDate: '2026-12-01',
        nextRunAt: '2026-12-14T07:00:00.000Z',
        createdBy: reserved,
        changedBy: reserved,
        job: {
          displayId: 'REF-231',
          action: 'refresh-inventory',
          entityType: 'device',
          targetCount: null,
        },
        canManage: false,
        lastRun: {
          number: 1,
          status: 'completed',
          createdAt: '2026-12-13T07:00:00.000Z',
          startedAt: '2026-12-13T07:00:00.000Z',
          finishedAt: '2026-12-13T07:14:00.000Z',
        },
      }),
      now,
    );
    expect(row.jobLine).toBe('Refresh inventory · All devices');
    expect(row.repeats).toBe('Every day at 2:00 AM Eastern');
    expect(row.lastRun?.label).toBe('Completed');
    expect(row.lastRun?.linkText).toBe('REF-231 · Dec 13');
    expect(row.createdBy).toBe('Campus Commander');
    expect(row.createdByLine).toBe('Job settings');
  });

  it('keeps the year on next runs that cross into 2027 and in until clauses', () => {
    const row = scheduleGridRow(
      schedule({
        displayId: 'SCH-006',
        frequency: 'monthly-weekday',
        weekdays: null,
        weekInterval: null,
        monthWeekday: 7,
        monthWeekdayPosition: '5',
        runTime: '05:00',
        timeZone: 'America/Chicago',
        startDate: '2026-12-07',
        nextRunAt: '2027-01-31T11:00:00.000Z',
        canManage: false,
        lastRun: null,
      }),
      now,
    );
    expect(row.nextDate).toBe('Sun, Jan 31, 2027');
    expect(row.nextTime).toBe('5:00 AM');
    expect(row.repeats).toBe(
      'Every 5th Sunday of the month at 5:00 AM Central',
    );
    expect(row.lastRun).toBeNull();
    expect(
      scheduleStartTextFor(
        schedule({
          frequency: 'monthly-weekday',
          weekdays: null,
          weekInterval: null,
          monthWeekday: 7,
          monthWeekdayPosition: '2',
          startDate: '2026-08-01',
          endDate: '2026-11-30',
        }),
      ),
    ).toBe('Starting Aug 1, 2026 · until Nov 30, 2026');
  });

  it('reads None for a paused or ended row', () => {
    const paused = scheduleGridRow(
      schedule({
        status: 'paused',
        enabled: false,
        nextRunAt: null,
        pausedBy: priya,
        pausedAt: '2026-12-02T15:00:00.000Z',
      }),
      now,
    );
    expect(paused.nextDate).toBeNull();
    expect(paused.nextTime).toBeNull();
    expect(paused.statusLabel).toBe('Paused');
    expect(paused.statusLine).toBe('Paused by Priya Nair, Dec 2');

    const ended = scheduleGridRow(
      schedule({
        displayId: 'SCH-008',
        status: 'ended',
        enabled: false,
        nextRunAt: null,
        endDate: '2026-11-30',
        createdBy: dana,
      }),
      now,
    );
    expect(ended.statusLabel).toBe('Ended');
    expect(ended.statusLine).toBe('End date Nov 30, 2026');
  });

  it('names the creator when permissions paused a schedule', () => {
    const row = scheduleGridRow(
      schedule({
        displayId: 'SCH-007',
        status: 'paused',
        enabled: false,
        nextRunAt: null,
        pausedReason: 'permission-changed',
        pausedBy: null,
        pausedAt: null,
        createdBy: lee,
      }),
      now,
    );
    expect(row.statusLine).toBe('Lee Okafor no longer has permission');
  });

  it('builds the delete dialog lines from the approved mockup', () => {
    expect(scheduleDeleteLines(schedule())).toEqual({
      title: 'Delete schedule SCH-004?',
      summary:
        'Every other Friday at 6:00 AM Eastern Time · Reboot 42 devices.',
      stays:
        'Future runs stop. The job CMD-118 and its 2 runs stay on the Jobs page.',
    });
    expect(
      scheduleDeleteLines(
        schedule({
          canManage: false,
          lastRun: null,
          job: {
            displayId: 'EXP-044',
            action: 'export-devices',
            entityType: 'device',
            targetCount: 1208,
          },
        }),
      ).summary,
    ).toContain('Export 1,208 devices.');
    expect(
      scheduleDeleteLines(
        schedule({
          canManage: false,
          lastRun: null,
          job: {
            displayId: 'EXP-044',
            action: 'export-devices',
            entityType: 'device',
            targetCount: 1208,
          },
        }),
      ).stays,
    ).toBe('Future runs stop. The job EXP-044 has no runs yet.');
    expect(
      scheduleDeleteLines(
        schedule({
          canManage: false,
          lastRun: {
            number: 1,
            status: 'completed',
            createdAt: '2026-12-11T11:00:00.000Z',
            startedAt: null,
            finishedAt: null,
          },
        }),
      ).stays,
    ).toBe(
      'Future runs stop. The job CMD-118 and its 1 run stay on the Jobs page.',
    );
  });

  it('summarizes full sync schedules without a target table', () => {
    const devices = schedule({
      system: true,
      job: {
        displayId: 'REF-231',
        action: 'refresh-inventory',
        entityType: 'device',
        targetCount: null,
      },
    });
    expect(scheduleScopeCardText(devices.job)).toBe('Every device in Google');
    expect(
      scheduleScopeCardText({
        ...devices.job,
        displayId: 'REF-232',
        entityType: 'user',
      }),
    ).toBe('Every user in Google');
    expect(scheduleScopeCardText(schedule().job)).toBe('');
    expect(scheduleJobLine({ ...devices.job, entityType: 'user' })).toBe(
      'Refresh inventory · All users',
    );
  });

  it('builds the schedule summary meta and next-run lines', () => {
    expect(scheduleSummaryMeta(schedule(), now)).toBe(
      'Created by Dana Whitfield, Nov 20, 2026 · No end date · Runs as Dana Whitfield',
    );
    expect(scheduleNextRunLines(schedule(), now)).toEqual([
      'Fri, Dec 25, 2026 · 6:00 AM',
      'Fri, Jan 8, 2027 · 6:00 AM',
      'Fri, Jan 22, 2027 · 6:00 AM',
    ]);
  });

  it('round-trips the edit sheet state with raw dates unchanged', () => {
    expect(scheduleEditBody(schedule())).toEqual({
      frequency: 'weekly',
      weekdays: [5],
      weekInterval: 2,
      runTime: '06:00',
      timeZone: 'America/New_York',
      startDate: '2026-11-27',
    });
    const state = scheduleEditState(schedule({ endDate: '2027-01-31' }));
    expect(state.repeats).toBe('weekly');
    expect(state.startDate).toBe('2026-11-27');
    expect(state.endDate).toBe('2027-01-31');
    expect(scheduleRuleOf(schedule()).startDate).toBe('2026-11-27');
  });

  it('builds the filter labels and the server query', () => {
    const filters: ScheduleFilter[] = [
      { field: 'status', values: ['active', 'paused'] },
      { field: 'createdBy', id: dana.id, displayName: 'Dana Whitfield' },
    ];
    expect(scheduleFilterLabel(filters[0])).toBe('Status: Active, Paused');
    expect(scheduleFilterLabel(filters[1])).toBe('Created by: Dana Whitfield');
    expect(scheduleFilterQuery(filters, 'cursor-2')).toBe(
      `status=active%2Cpaused&createdBy=${dana.id}&cursor=cursor-2`,
    );
    expect(scheduleFilterQuery([], null)).toBe('');
    expect(scheduleFilterQuery([], null, true)).toBe('system=true');
    expect(scheduleFilterQuery(filters, 'cursor-2', true)).toBe(
      `system=true&status=active%2Cpaused&createdBy=${dana.id}&cursor=cursor-2`,
    );
    expect(sameScheduleFilters(filters, [...filters])).toBe(true);
    expect(sameScheduleFilters(filters, [])).toBe(false);
  });

  it('counts schedules and pages without client sorting', () => {
    expect(SCHEDULE_STATUS_LABELS).toEqual({
      active: 'Active',
      paused: 'Paused',
      ended: 'Ended',
    });
    expect(scheduleFooterCount(1)).toBe('1 schedule');
    expect(scheduleFooterCount(8)).toBe('8 schedules');
    expect(scheduleRangeText(0, 8, 8, 50)).toBe('1–8 of 8');
    expect(scheduleRangeText(1, 50, 120, 50)).toBe('51–100 of 120');
    expect(scheduleRangeText(0, 0, 0, 50)).toBe('0 of 0');
  });
});

function scheduleStartTextFor(value: JobSchedule): string {
  return scheduleGridRow(value, now).starts;
}

describe('schedule viewer rules', () => {
  it('gives the full view to coverage all of a job action, or audit at platform scope', () => {
    expect(
      scheduleFullView(auth([{ action: 'jobs:read', coverage: 'all' }])),
    ).toBe(true);
    expect(
      scheduleFullView(auth([{ action: 'jobs:manage', coverage: 'all' }])),
    ).toBe(true);
    expect(
      scheduleFullView(auth([{ action: 'jobs:read', coverage: 'scoped' }])),
    ).toBe(true);
    expect(
      scheduleFullView(auth([{ action: 'jobs:manage', coverage: 'scoped' }])),
    ).toBe(true);
    expect(
      scheduleFullView(
        auth([], {
          grants: [{ action: 'jobs:read', scope: { kind: 'platform' } }],
        }),
      ),
    ).toBe(false);
    expect(scheduleFullView(auth([], { auditPlatform: true }))).toBe(true);
    expect(
      scheduleFullView(auth([{ action: 'users:read', coverage: 'all' }])),
    ).toBe(false);
  });

  it('reads schedule.canManage and keeps Delete off a system schedule', () => {
    const own = schedule({ canManage: true });
    expect(canManageSchedule(own)).toBe(true);
    expect(canDeleteSchedule(own)).toBe(true);
    expect(canManageSchedule(schedule({ canManage: false }))).toBe(false);
    expect(canDeleteSchedule(schedule({ canManage: false }))).toBe(false);
    const system = schedule({ system: true, canManage: true });
    expect(canManageSchedule(system)).toBe(true);
    expect(canDeleteSchedule(system)).toBe(false);
  });

  it('maps every refusal to a message that keeps the schedule', () => {
    expect(scheduleWriteMessage(400, 'invalid-schedule', 'change')).toBe(
      'The schedule did not save. Check the dates and times.',
    );
    expect(scheduleWriteMessage(400, 'invalid-schedule', 'toggle')).toBe(
      'The schedule did not change. Check its timing and try again.',
    );
    expect(scheduleWriteMessage(403, 'forbidden', 'toggle')).toBe(
      'You can no longer change this schedule.',
    );
    expect(scheduleWriteMessage(404, 'job-not-found', 'delete')).toBe(
      'This schedule no longer exists.',
    );
    expect(scheduleWriteMessage(409, 'schedule-protected', 'delete')).toBe(
      'This schedule cannot be deleted.',
    );
    expect(scheduleWriteMessage(503, null, 'change')).toBe(
      'The schedule did not save. Try again.',
    );
    expect(scheduleWriteMessage(503, null, 'delete')).toBe(
      'The schedule was not deleted. Try again.',
    );
  });
});

describe('schedule run rows', () => {
  it('writes Run N, the job line, progress, created time, and duration', () => {
    const row = scheduleRunRow(
      execution(),
      schedule().job,
      'America/New_York',
      now,
    );
    expect(row.number).toBe(2);
    expect(row.jobId).toBe('CMD-118');
    expect(row.actionText).toBe('Reboot devices');
    expect(row.statusLabel).toBe('Completed with errors');
    expect(row.progress).toEqual(['40 of 42 complete', '2 failed']);
    expect(row.created).toBe('Dec 11, 6:00 AM');
    expect(row.duration).toBe('9 min');
  });

  it('shows No exceptions for a completed run', () => {
    const row = scheduleRunRow(
      execution({
        number: 1,
        status: 'completed',
        progress: progress({ succeeded: 42, failed: 0 }),
        createdAt: '2026-11-27T11:00:00.000Z',
        startedAt: '2026-11-27T11:00:00.000Z',
        finishedAt: '2026-11-27T11:08:00.000Z',
      }),
      schedule().job,
      'America/New_York',
      now,
    );
    expect(row.progress).toEqual(['42 of 42 complete', 'No exceptions']);
    expect(row.created).toBe('Nov 27, 6:00 AM');
    expect(row.duration).toBe('8 min');
  });

  it('handles every job state and the full-sync read count', () => {
    const { job } = schedule();
    const everyUser = {
      action: 'refresh-inventory',
      entityType: 'user',
    } as const;
    expect(
      scheduleRunProgressLines(
        'completed',
        progress({ total: null, succeeded: 12604, failed: 0 }),
        everyUser,
      ),
    ).toEqual(['12,604 users read', 'No exceptions']);
    expect(scheduleRunProgressLines('accepted', progress(), job)).toEqual([
      'Not started',
      'Accepted',
    ]);
    expect(scheduleRunProgressLines('queued', progress(), job)).toEqual([
      '40 of 42 complete',
      'Waiting for dispatch',
    ]);
    expect(scheduleRunProgressLines('held', progress(), job)).toEqual([
      'Waiting to start',
      'Google backoff',
    ]);
    expect(
      scheduleRunProgressLines(
        'running',
        progress({ succeeded: 18, failed: 0, pending: 24 }),
        job,
      ),
    ).toEqual(['18 of 42 complete', '24 pending']);
    expect(scheduleRunProgressLines('failed', progress(), job)).toEqual([
      '40 of 42 complete',
      '2 failed',
    ]);
    expect(scheduleRunProgressLines('cancelled', progress(), job)).toEqual([
      '40 of 42 complete',
      '2 failed',
    ]);
  });

  it('shows each count of a cancelled run, and no count of a cancelled refresh of everything', () => {
    const { job } = schedule();
    const counts = progress({
      total: 48,
      succeeded: 38,
      failed: 1,
      unknown: 1,
      cancelled: 8,
    });
    expect(scheduleRunProgressLines('cancelled', counts, job)).toEqual([
      '38 of 48 complete',
      '1 failed · 1 unknown · 8 cancelled',
    ]);
    // A refresh of all devices or all users stores one entry for the whole read.
    const whole = progress({
      total: null,
      succeeded: 0,
      failed: 0,
      cancelled: 1,
      pending: null,
    });
    expect(
      scheduleRunProgressLines('cancelled', whole, {
        action: 'refresh-inventory',
        entityType: 'device',
      }),
    ).toEqual(['0 devices read', 'Refresh cancelled']);
    // Another job without a total is not a refresh.
    expect(
      scheduleRunProgressLines('cancelled', whole, {
        action: 'export-devices',
        entityType: 'device',
      })[1],
    ).toBe('1 cancelled');
  });

  it('formats durations and not-started runs', () => {
    expect(
      scheduleRunDuration(
        {
          startedAt: null,
          finishedAt: null,
        },
        now,
      ),
    ).toBe('Not started');
    expect(
      scheduleRunDuration(
        {
          startedAt: '2026-12-11T11:00:00.000Z',
          finishedAt: '2026-12-11T12:05:00.000Z',
        },
        now,
      ),
    ).toBe('1h 05m');
    expect(
      scheduleRunDuration(
        {
          startedAt: '2026-12-11T11:00:00.000Z',
          finishedAt: '2026-12-11T11:00:30.000Z',
        },
        now,
      ),
    ).toBe('Less than 1 min');
    expect(
      scheduleRunDuration(
        {
          startedAt: '2026-12-11T11:00:00.000Z',
          finishedAt: null,
        },
        new Date('2026-12-11T11:04:00.000Z'),
      ),
    ).toBe('Elapsed 4 min');
  });
});

// Keep the JobSummary import used for the typed fixture surface.
export type _ScheduleJobSummary = Pick<JobSummary, 'schedule'>;
