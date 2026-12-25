import {
  securityEventSchema,
  type SecurityEvent,
} from '@campus/application-contracts';
import { describe, expect, it, vi } from 'vitest';
import {
  AUDIT_FILTER_FIELDS,
  AUDIT_SOURCE_LABELS,
  EVENT_LABELS,
  auditActionLabel,
  auditDetailLine,
  auditFilterLabel,
  auditFilterQuery,
  auditOutcomeLabel,
  auditOutcomeTone,
  auditReadable,
  auditResultLines,
  auditShowOutcome,
  auditTarget,
  personName,
  sameAuditFilters,
  type AuditFilter,
} from './audit-fields';
import type { AuthStore } from '../auth.store';

const admin = {
  principalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  displayName: 'Review administrator',
};
const lee = {
  principalId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  displayName: 'Lee Tran',
};

const local = (
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
) => new Date(year, month - 1, day, hour, minute).toISOString();

const queryOf = (filters: AuditFilter[], cursor: string | null = null) =>
  new URLSearchParams(auditFilterQuery(filters, cursor));

describe('auditReadable', () => {
  it('reads audit:read at platform scope', () => {
    const can = vi.fn(() => true);
    expect(
      auditReadable({ can } as unknown as InstanceType<typeof AuthStore>),
    ).toBe(true);
    expect(can).toHaveBeenCalledWith('audit:read', { kind: 'platform' });
  });

  it('refuses a session without the grant', () => {
    const can = vi.fn(() => false);
    expect(
      auditReadable({ can } as unknown as InstanceType<typeof AuthStore>),
    ).toBe(false);
  });
});

describe('Audit filter fields and labels', () => {
  it('lists the six owner-labelled fields', () => {
    expect(AUDIT_FILTER_FIELDS.map((field) => field.label)).toEqual([
      'Jobs or actions',
      'Entity type',
      'Entity ID',
      'Date range',
      'Job owner',
      'Action type',
    ]);
  });

  it('labels the Jobs or actions values', () => {
    expect(AUDIT_SOURCE_LABELS).toEqual({ jobs: 'Jobs', actions: 'Actions' });
    expect(auditFilterLabel({ field: 'source', value: 'jobs' })).toBe(
      'Jobs or actions: Jobs',
    );
    expect(auditFilterLabel({ field: 'source', value: 'actions' })).toBe(
      'Jobs or actions: Actions',
    );
  });

  it('labels each chip', () => {
    expect(auditFilterLabel({ field: 'entityType', value: 'device' })).toBe(
      'Entity type: Device',
    );
    expect(auditFilterLabel({ field: 'entityId', value: '5CDHZNHYAH' })).toBe(
      'Entity ID: 5CDHZNHYAH',
    );
    expect(
      auditFilterLabel({
        field: 'dateRange',
        from: local(2026, 12, 15, 0, 0),
        to: local(2026, 12, 19, 23, 59),
      }),
    ).toBe('Date range: Dec 15, 12:00 AM – Dec 19, 11:59 PM');
    expect(
      auditFilterLabel({
        field: 'dateRange',
        from: local(2026, 12, 15, 0, 0),
        to: null,
      }),
    ).toBe('Date range: after Dec 15, 12:00 AM');
    expect(
      auditFilterLabel({
        field: 'dateRange',
        from: null,
        to: local(2026, 12, 19, 23, 59),
      }),
    ).toBe('Date range: before Dec 19, 11:59 PM');
    expect(
      auditFilterLabel({
        field: 'owner',
        id: admin.principalId,
        displayName: admin.displayName,
      }),
    ).toBe('Job owner: Review administrator');
    expect(
      auditFilterLabel({
        field: 'actionType',
        values: ['grants-changed', 'role-changed', 'assignment-changed'],
      }),
    ).toBe(
      'Action type: Permissions changed, Role changed, Assignment changed',
    );
  });
});

describe('Audit filter query', () => {
  it('maps Jobs or actions to source', () => {
    const params = queryOf([{ field: 'source', value: 'jobs' }]);
    expect([...params.keys()]).toEqual(['source']);
    expect(params.get('source')).toBe('jobs');
  });

  it('maps Entity type to entityType alone', () => {
    const params = queryOf([{ field: 'entityType', value: 'user' }]);
    expect([...params.keys()]).toEqual(['entityType']);
    expect(params.get('entityType')).toBe('user');
  });

  it('sends entityType device with an Entity ID that has no Entity type chip', () => {
    const params = queryOf([{ field: 'entityId', value: '5CDHZNHYAH' }]);
    expect([...params.keys()].sort()).toEqual(['entityId', 'entityType']);
    expect(params.get('entityId')).toBe('5CDHZNHYAH');
    expect(params.get('entityType')).toBe('device');
  });

  it('sends the Entity type chip value with Entity ID', () => {
    const params = queryOf([
      { field: 'entityType', value: 'user' },
      { field: 'entityId', value: 'lee@example.org' },
    ]);
    expect(params.get('entityId')).toBe('lee@example.org');
    expect(params.get('entityType')).toBe('user');
  });

  it('maps Date range to from and to', () => {
    const from = local(2026, 12, 15, 0, 0);
    const to = local(2026, 12, 19, 23, 59);
    const params = queryOf([{ field: 'dateRange', from, to }]);
    expect([...params.keys()].sort()).toEqual(['from', 'to']);
    expect(Date.parse(params.get('from')!)).toBe(Date.parse(from));
    expect(Date.parse(params.get('to')!)).toBe(Date.parse(to));
  });

  it('maps Job owner to the principal ID alone', () => {
    const params = queryOf([
      { field: 'owner', id: admin.principalId, displayName: admin.displayName },
    ]);
    expect([...params.keys()]).toEqual(['owner']);
    expect(params.get('owner')).toBe(admin.principalId);
  });

  it('maps Action type to the event names', () => {
    const params = queryOf([
      {
        field: 'actionType',
        values: ['grants-changed', 'role-changed', 'assignment-changed'],
      },
    ]);
    expect([...params.keys()]).toEqual(['actionType']);
    expect(params.get('actionType')).toBe(
      'grants-changed,role-changed,assignment-changed',
    );
  });

  it('adds a cursor only when paging', () => {
    const filter: AuditFilter = { field: 'source', value: 'actions' };
    expect(queryOf([filter], null).get('cursor')).toBeNull();
    expect(queryOf([filter], 'cursor-2').get('cursor')).toBe('cursor-2');
  });

  it('compares filter lists', () => {
    const filters: AuditFilter[] = [{ field: 'source', value: 'jobs' }];
    expect(
      sameAuditFilters(filters, [{ field: 'source', value: 'jobs' }]),
    ).toBe(true);
    expect(
      sameAuditFilters(filters, [{ field: 'source', value: 'actions' }]),
    ).toBe(false);
  });
});

describe('Event labels and detail lines', () => {
  it('labels every securityEventSchema name', () => {
    for (const event of securityEventSchema.options) {
      expect(EVENT_LABELS[event], event).toBeTruthy();
    }
    expect(Object.keys(EVENT_LABELS).sort()).toEqual(
      [...securityEventSchema.options].sort(),
    );
  });

  it('keeps the drawn event labels', () => {
    expect(EVENT_LABELS['grants-changed']).toBe('Permissions changed');
    expect(EVENT_LABELS['role-changed']).toBe('Role changed');
    expect(EVENT_LABELS['assignment-changed']).toBe('Assignment changed');
    expect(EVENT_LABELS['login-succeeded']).toBe('Sign-in');
    expect(EVENT_LABELS['job-schedule-changed']).toBe('Schedule changed');
  });

  it('names the schedule action from the detail code', () => {
    const event: SecurityEvent = 'job-schedule-changed';
    expect(auditActionLabel({ event, detail: 'created' })).toBe(
      'Schedule created',
    );
    expect(auditActionLabel({ event, detail: 'changed' })).toBe(
      'Schedule changed',
    );
    expect(
      auditActionLabel({ event, detail: 'paused:permission-changed' }),
    ).toBe('Schedule paused');
    expect(auditActionLabel({ event, detail: 'resumed' })).toBe(
      'Schedule resumed',
    );
    expect(auditActionLabel({ event, detail: 'deleted' })).toBe(
      'Schedule deleted',
    );
    expect(auditActionLabel({ event, detail: null })).toBe('Schedule changed');
  });

  it('maps the known detail codes to one line', () => {
    expect(auditDetailLine('paused:permission-changed')).toBe(
      'Paused after a permission change',
    );
    expect(auditDetailLine('revision:7')).toBe('Revision 7');
    expect(auditDetailLine('execution:12')).toBe('Execution 12');
    expect(auditDetailLine('access-version:3')).toBe('Access version 3');
  });

  it('draws no line for a null or unknown detail', () => {
    expect(auditDetailLine(null)).toBeNull();
    expect(auditDetailLine('created')).toBeNull();
    expect(auditDetailLine('deleted')).toBeNull();
    expect(auditDetailLine('other')).toBeNull();
  });
});

describe('Audit cell text', () => {
  const none = { unknown: 0, skipped: 0, expired: 0, cancelled: 0 };

  it('shows a zero failure count', () => {
    expect(auditResultLines({ ...none, succeeded: 3, failed: 0 })).toEqual([
      '3 succeeded',
      '0 failed',
    ]);
    expect(auditResultLines({ ...none, succeeded: 0, failed: 1 })).toEqual([
      '0 succeeded',
      '1 failed',
    ]);
    expect(auditResultLines({ ...none, succeeded: 1284, failed: 2 })).toEqual([
      '1,284 succeeded',
      '2 failed',
    ]);
  });

  it('starts with the failed count and adds each other count above zero', () => {
    const second = (
      counts: Partial<Record<keyof typeof none | 'failed', number>>,
    ) => auditResultLines({ ...none, succeeded: 38, failed: 0, ...counts })[1];
    expect(second({ failed: 1, unknown: 1, cancelled: 8 })).toBe(
      '1 failed · 1 unknown · 8 cancelled',
    );
    expect(second({ cancelled: 45 })).toBe('0 failed · 45 cancelled');
    expect(second({ skipped: 1 })).toBe('0 failed · 1 skipped');
    // The order of the Jobs list, with the number form of each count.
    expect(
      second({
        failed: 1234,
        unknown: 2345,
        skipped: 3456,
        expired: 4567,
        cancelled: 5678,
      }),
    ).toBe(
      '1,234 failed · 2,345 unknown · 3,456 skipped · 4,567 expired · 5,678 cancelled',
    );
  });

  it('reads a null person as System', () => {
    expect(personName(null)).toBe('System');
    expect(personName(admin)).toBe('Review administrator');
  });

  it('shows the target label, then the actor name for a sign-in', () => {
    expect(auditTarget({ targetLabel: 'Device operator', actor: admin })).toBe(
      'Device operator',
    );
    expect(auditTarget({ targetLabel: null, actor: lee })).toBe('Lee Tran');
    expect(auditTarget({ targetLabel: null, actor: null })).toBe('');
  });

  it.each([
    ['succeeded', 'Succeeded', 'success'],
    ['failed', 'Failed', 'error'],
    ['unknown', 'Unknown', 'warning'],
    ['expired', 'Expired', 'warning'],
    ['skipped', 'Skipped', 'neutral'],
    ['cancelled', 'Cancelled', 'neutral'],
  ] as const)('names and tones the outcome %s', (outcome, label, tone) => {
    expect(auditOutcomeLabel(outcome)).toBe(label);
    expect(auditOutcomeTone(outcome)).toBe(tone);
  });

  it('shows the Entity outcome column only under an Entity ID filter', () => {
    expect(auditShowOutcome([])).toBe(false);
    expect(auditShowOutcome([{ field: 'source', value: 'jobs' }])).toBe(false);
    expect(auditShowOutcome([{ field: 'entityType', value: 'device' }])).toBe(
      false,
    );
    expect(
      auditShowOutcome([
        {
          field: 'owner',
          id: admin.principalId,
          displayName: admin.displayName,
        },
      ]),
    ).toBe(false);
    expect(
      auditShowOutcome([{ field: 'dateRange', from: null, to: null }]),
    ).toBe(false);
    expect(
      auditShowOutcome([{ field: 'actionType', values: ['grants-changed'] }]),
    ).toBe(false);
    expect(auditShowOutcome([{ field: 'entityId', value: '5CDHZNHYAH' }])).toBe(
      true,
    );
  });
});
