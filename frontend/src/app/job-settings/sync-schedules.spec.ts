import {
  grantsForPreset,
  type Grant,
  type JobSchedule,
} from '@campus/application-contracts';
import { describe, expect, it } from 'vitest';
import type { AuthStore } from '../auth.store';
import {
  canEditSyncSchedules,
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

const auth = (grants: Grant[], phase = 3) =>
  ({
    metadata: () => ({ phase }),
    session: () => ({
      identity: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', grants },
    }),
  }) as unknown as InstanceType<typeof AuthStore>;

const district = { kind: 'district', customerId: 'C0123456' } as const;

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

describe('sync schedules access (Build rulings 4 and 6)', () => {
  it('shows the tab to a jobs:read or jobs:manage holder at district or platform scope', () => {
    expect(
      syncSchedulesVisible(auth([{ action: 'jobs:read', scope: district }])),
    ).toBe(true);
    expect(
      syncSchedulesVisible(
        auth([{ action: 'jobs:manage', scope: { kind: 'platform' } }]),
      ),
    ).toBe(true);
    expect(
      syncSchedulesVisible(
        auth(grantsForPreset('platform-administrator', { kind: 'platform' })),
      ),
    ).toBe(true);
    expect(
      syncSchedulesVisible(
        auth([{ action: 'job-settings:read', scope: { kind: 'platform' } }]),
      ),
    ).toBe(false);
    expect(
      syncSchedulesVisible(auth([{ action: 'jobs:read', scope: district }], 2)),
    ).toBe(false);
  });

  it('shows Edit schedule to a platform administrator and a jobs:manage holder only', () => {
    const platformAdmin = auth(
      grantsForPreset('platform-administrator', { kind: 'platform' }),
    );
    expect(canEditSyncSchedules(platformAdmin)).toBe(true);
    expect(
      canEditSyncSchedules(auth([{ action: 'jobs:manage', scope: district }])),
    ).toBe(true);
    expect(
      canEditSyncSchedules(
        auth([{ action: 'jobs:manage', scope: { kind: 'platform' } }]),
      ),
    ).toBe(true);
    expect(
      canEditSyncSchedules(auth([{ action: 'jobs:read', scope: district }])),
    ).toBe(false);
    expect(
      canEditSyncSchedules(
        auth([{ action: 'jobs:read', scope: { kind: 'platform' } }]),
      ),
    ).toBe(false);
    expect(
      canEditSyncSchedules(
        auth([{ action: 'job-settings:manage', scope: { kind: 'platform' } }]),
      ),
    ).toBe(false);
    expect(
      canEditSyncSchedules(
        auth(
          grantsForPreset('platform-administrator', { kind: 'platform' }),
          2,
        ),
      ),
    ).toBe(false);
  });
});
