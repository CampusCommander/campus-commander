import {
  grantsForPreset,
  type Grant,
  type JobSchedule,
} from '@campus/application-contracts';
import { describe, expect, it } from 'vitest';
import type { AuthStore } from '../auth.store';
import {
  syncScheduleGridRow,
  syncScheduleLine,
  syncScheduleName,
  syncSchedulesFooter,
  syncSchedulesVisible,
} from './sync-schedules';

const now = new Date('2026-12-13T15:00:00.000Z'); // Dec 13, 10:00 AM in New York
const reserved = {
  id: '6b1e7c10-3f5a-4a2e-9d8c-1a2b3c4d5e6f',
  displayName: 'Campus Commander',
};

const syncSchedule = (overrides: Partial<JobSchedule> = {}): JobSchedule => ({
  scheduleId: '11111111-1111-4111-8111-111111111111',
  displayId: 'SCH-001',
  system: true,
  status: 'active',
  enabled: true,
  frequency: 'daily',
  weekdays: null,
  weekInterval: null,
  monthEdge: null,
  monthWeekday: null,
  monthWeekdayPosition: null,
  runTime: '02:00',
  timeZone: 'America/New_York',
  startDate: '2026-12-01',
  endDate: null,
  pausedReason: null,
  lastSkip: null,
  nextRunAt: '2026-12-14T07:00:00.000Z',
  createdAt: '2026-12-01T00:00:00.000Z',
  changedAt: '2026-12-01T00:00:00.000Z',
  createdBy: reserved,
  changedBy: reserved,
  pausedBy: null,
  pausedAt: null,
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
  ...overrides,
});

const userSync = syncSchedule({
  scheduleId: '11111111-1111-4111-8111-111111111112',
  displayId: 'SCH-002',
  runTime: '03:00',
  nextRunAt: '2026-12-14T08:00:00.000Z',
  job: {
    displayId: 'REF-232',
    action: 'refresh-inventory',
    entityType: 'user',
    targetCount: null,
  },
  canManage: false,
  lastRun: {
    number: 1,
    status: 'completed',
    createdAt: '2026-12-13T08:00:00.000Z',
    startedAt: '2026-12-13T08:00:00.000Z',
    finishedAt: '2026-12-13T08:14:00.000Z',
  },
});

const auth = (
  coverage: { action: string; coverage: 'all' | 'scoped' }[] = [],
  phase = 3,
  grants: Grant[] = [],
) =>
  ({
    metadata: () => ({ phase }),
    session: () => ({
      identity: {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        grants,
        assetCoverage: coverage,
      },
    }),
  }) as unknown as InstanceType<typeof AuthStore>;

describe('sync schedule rows (Build ruling 5)', () => {
  it('names the two system schedules and keeps the schedule ID line', () => {
    expect(syncScheduleName(syncSchedule().job)).toBe('Full device sync');
    expect(syncScheduleName(userSync.job)).toBe('Full user sync');
    expect(syncScheduleLine(syncSchedule())).toBe(
      'SCH-001 · Refresh inventory',
    );
    expect(syncScheduleLine(userSync)).toBe('SCH-002 · Refresh inventory');
  });

  it('reuses the Schedules grid cells for the device and user rows', () => {
    const device = syncScheduleGridRow(syncSchedule(), now);
    expect(device.name).toBe('Full device sync');
    expect(device.line).toBe('SCH-001 · Refresh inventory');
    expect(device.repeats).toBe('Every day at 2:00 AM Eastern');
    expect(device.nextDate).toBe('Mon, Dec 14');
    expect(device.nextTime).toBe('2:00 AM');
    expect(device.lastRun).toMatchObject({
      label: 'Completed',
      jobId: 'REF-231',
      linkText: 'REF-231 · Dec 13',
    });
    expect(device.statusLabel).toBe('Active');
    expect(device.statusTone).toBe('success');
    const user = syncScheduleGridRow(userSync, now);
    expect(user.name).toBe('Full user sync');
    expect(user.line).toBe('SCH-002 · Refresh inventory');
    expect(user.repeats).toBe('Every day at 3:00 AM Eastern');
    expect(user.nextTime).toBe('3:00 AM');
  });

  it('counts sync schedules in the footer', () => {
    expect(syncSchedulesFooter(2)).toBe('2 sync schedules');
    expect(syncSchedulesFooter(1)).toBe('1 sync schedule');
    expect(syncSchedulesFooter(0)).toBe('0 sync schedules');
  });
});

describe('sync schedules access (Build ruling 4)', () => {
  it('shows the tab to whole-domain coverage of jobs:read or jobs:manage', () => {
    expect(
      syncSchedulesVisible(auth([{ action: 'jobs:read', coverage: 'all' }])),
    ).toBe(true);
    expect(
      syncSchedulesVisible(auth([{ action: 'jobs:manage', coverage: 'all' }])),
    ).toBe(true);
    expect(
      syncSchedulesVisible(auth([{ action: 'jobs:read', coverage: 'scoped' }])),
    ).toBe(false);
    expect(
      syncSchedulesVisible(
        auth([{ action: 'jobs:manage', coverage: 'scoped' }]),
      ),
    ).toBe(false);
    expect(
      syncSchedulesVisible(
        auth(
          [],
          3,
          grantsForPreset('platform-administrator', { kind: 'platform' }),
        ),
      ),
    ).toBe(false);
    expect(
      syncSchedulesVisible(
        auth([{ action: 'jobs:manage', coverage: 'all' }], 2),
      ),
    ).toBe(false);
    expect(
      syncSchedulesVisible(
        auth([{ action: 'job-settings:read', coverage: 'all' }]),
      ),
    ).toBe(false);
  });
});
