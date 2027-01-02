import { describe, expect, it } from 'vitest';
import {
  userImportChangeRowsPageSchema,
  userImportReportSchema,
  type JobSummary,
  type UserImportChangeRowsPage,
  type UserImportReport,
} from '@campus/application-contracts';
import {
  readUserImportNotRun,
  readUserImportReport,
  readUserImportResults,
  type UserImportLine,
} from './user-import-profile';
import { userExportProfile } from './user-export-profile';

const PLAN = {
  planId: '11111111-1111-4111-8111-111111111111',
  revision: 1,
  state: 'open' as const,
  expiresAt: '2027-01-01T12:00:00.000+00:00',
  changedBy: null,
  changedAt: null,
};

const summary = (overrides: Record<string, unknown> = {}) => ({
  changes: 0,
  attributeChanges: 0,
  attributeUsers: 0,
  moves: 0,
  reactivations: 0,
  suspensions: 0,
  googleAdministrators: 0,
  suspendedAdministrators: 0,
  suspendedNames: [],
  ...overrides,
});

const reportBase = (overrides: Record<string, unknown> = {}) => ({
  jobId: '22222222-2222-4222-8222-222222222222',
  displayId: 'IMP-001',
  view: 'proposed',
  page: 0,
  pageCount: 1,
  total: 0,
  rows: [],
  counts: {
    rows: 0,
    unchanged: 0,
    noChangeNeeded: 0,
    proposed: 0,
    rejected: 0,
  },
  refresh: { staleUsersRead: 0, oldestObservedAt: null },
  summary: summary(),
  plan: null,
  ...overrides,
});

const rowBase = (overrides: Record<string, unknown> = {}) => ({
  row: 2,
  userId: 'u-1',
  userName: 'Aaron Whitfield',
  primaryEmail: 'aaron@example.org',
  googleRole: null,
  changes: [],
  reasons: [],
  warnings: [],
  notRun: null,
  ...overrides,
});

const report = (overrides: Record<string, unknown> = {}): UserImportReport =>
  userImportReportSchema.parse(reportBase(overrides));

const totals = (overrides: Record<string, number> = {}) => ({
  all: 0,
  succeeded: 0,
  failed: 0,
  unknown: 0,
  skipped: 0,
  cancelled: 0,
  pending: 0,
  ...overrides,
});

const page = (
  rows: readonly Record<string, unknown>[],
  overrides: Record<string, unknown> = {},
): UserImportChangeRowsPage =>
  userImportChangeRowsPageSchema.parse({
    view: 'all',
    page: 0,
    pageCount: 1,
    total: 0,
    rows,
    totals: { users: totals(), changes: totals() },
    ...overrides,
  });

const changeRow = (overrides: Record<string, unknown> = {}) => {
  const { operation: _o, currentValue: _c, newValue: _n, ...rest } = overrides;
  void _o;
  void _c;
  void _n;
  return {
    row: 2,
    userId: 'u-1',
    userName: 'Aaron Whitfield',
    primaryEmail: 'aaron@example.org',
    outcome: 'succeeded',
    failureText: null,
    changes: [
      { type: 'status', currentValue: 'active', newValue: 'suspended' },
    ],
    ...rest,
  };
};

const profile = () =>
  userExportProfile(
    () => [],
    () => null,
  );

describe('user import profile report', () => {
  it('parses a valid proposed report and orders the changes of a user', () => {
    const answer = report({
      total: 4,
      rows: [
        rowBase({
          row: 2,
          googleRole: 'super',
          changes: [
            { type: 'status', currentValue: 'active', newValue: 'suspended' },
            { type: 'org-unit', currentValue: '/', newValue: '/Students' },
            {
              type: 'attribute',
              attribute: 'attr:school.grade',
              label: 'Grade',
              currentValue: '3',
              newValue: '4',
            },
          ],
        }),
      ],
      counts: {
        rows: 1,
        unchanged: 0,
        noChangeNeeded: 0,
        proposed: 1,
        rejected: 0,
      },
      summary: summary({
        changes: 3,
        attributeChanges: 1,
        attributeUsers: 1,
        moves: 1,
        suspensions: 1,
        googleAdministrators: 1,
        suspendedAdministrators: 1,
        suspendedNames: ['Aaron Whitfield'],
      }),
      plan: PLAN,
    });
    const out = readUserImportReport(answer, {
      displayId: 'IMP-001',
      view: 'proposed',
      page: 0,
      results: false,
      jobs: [],
    });
    expect(out.success).toBe(true);
    if (!out.success) return;
    expect(out.data.lines).toHaveLength(3);
    const lines = out.data.lines as readonly UserImportLine[];
    expect(lines.map((l) => l.groupStart)).toEqual([true, false, false]);
    expect(lines.map((l) => l.row)).toEqual([2, 2, 2]);
    expect(lines.map((l) => l.primaryEmail)).toEqual([
      'aaron@example.org',
      'aaron@example.org',
      'aaron@example.org',
    ]);
    expect(lines[0]!.googleRoleLabel).toBe('Super admin');
    expect(lines[1]!.googleRoleLabel).toBeNull();
    expect(lines[0]!.hasLink).toBe(true);
    expect(out.data.changes.suspendedNames).toEqual(['Aaron Whitfield']);
    expect(out.data.plan).toEqual(PLAN);
    expect(out.data.entries).toBe(3);
  });

  it('reads expired, cancelled, unchanged and rejected-only reports', () => {
    const ada = {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      displayName: 'Ada Admin',
    };
    for (const state of ['expired', 'cancelled'] as const) {
      const plan = {
        ...PLAN,
        revision: 2,
        state,
        changedBy: ada,
        changedAt: '2027-01-01T11:00:00.000+00:00',
      };
      const answer = report({
        total: 1,
        rows: [
          rowBase({
            changes: [
              { type: 'status', currentValue: 'active', newValue: 'suspended' },
            ],
          }),
        ],
        counts: {
          rows: 1,
          unchanged: 0,
          noChangeNeeded: 0,
          proposed: 1,
          rejected: 0,
        },
        summary: summary({
          changes: 1,
          suspensions: 1,
          suspendedNames: ['Aaron Whitfield'],
        }),
        plan,
      });
      const out = readUserImportReport(answer, {
        displayId: 'IMP-001',
        view: 'proposed',
        page: 0,
        results: false,
        jobs: [],
      });
      expect(out.success, state).toBe(true);
      if (!out.success) continue;
      expect(out.data.plan?.state).toBe(state);
      expect(out.data.lines).toHaveLength(1);
    }
    const unchanged = report({
      total: 0,
      counts: {
        rows: 2,
        unchanged: 2,
        noChangeNeeded: 0,
        proposed: 0,
        rejected: 0,
      },
      summary: summary({ changes: 0 }),
      plan: null,
    });
    const unchangedOut = readUserImportReport(unchanged, {
      displayId: 'IMP-001',
      view: 'proposed',
      page: 0,
      results: false,
      jobs: [],
    });
    expect(unchangedOut.success).toBe(true);
    if (unchangedOut.success) {
      expect(unchangedOut.data.lines).toHaveLength(0);
      expect(unchangedOut.data.plan).toBeNull();
      expect(unchangedOut.data.changes.changes).toBe(0);
    }
    const rejectedOnly = report({
      view: 'rejected',
      total: 1,
      rows: [
        rowBase({
          changes: [],
          reasons: [
            {
              code: 'status-archived',
              column: 'New status',
              submittedValue: 'ACTIVE',
              text: 'This user is archived. Leave New status blank.',
            },
          ],
        }),
      ],
      counts: {
        rows: 1,
        unchanged: 0,
        noChangeNeeded: 0,
        proposed: 0,
        rejected: 1,
      },
      summary: summary({ changes: 0 }),
      plan: null,
    });
    const rejectedOut = readUserImportReport(rejectedOnly, {
      displayId: 'IMP-001',
      view: 'rejected',
      page: 0,
      results: false,
      jobs: [],
    });
    expect(rejectedOut.success).toBe(true);
    if (rejectedOut.success) {
      expect(rejectedOut.data.lines).toHaveLength(1);
      expect(rejectedOut.data.plan).toBeNull();
    }
  });

  it('keeps each change kind alone in its own chip and plan line', () => {
    const cases = [
      {
        name: 'suspend',
        change: {
          type: 'status',
          currentValue: 'active',
          newValue: 'suspended',
        },
        summary: {
          changes: 1,
          suspensions: 1,
          suspendedNames: ['Aaron Whitfield'],
        },
        chip: { label: 'Suspend', tone: 'warning' },
        line: 'Suspend',
      },
      {
        name: 'reactivate',
        change: {
          type: 'status',
          currentValue: 'suspended',
          newValue: 'active',
        },
        summary: { changes: 1, reactivations: 1 },
        chip: { label: 'Reactivate', tone: 'success' },
        line: 'Reactivate',
      },
      {
        name: 'move',
        change: { type: 'org-unit', currentValue: '/', newValue: '/Students' },
        summary: { changes: 1, moves: 1 },
        chip: { label: 'Move', tone: 'neutral' },
        line: 'Move to OU',
      },
      {
        name: 'attribute',
        change: {
          type: 'attribute',
          attribute: 'attr:school.grade',
          label: 'Grade',
          currentValue: '3',
          newValue: '4',
        },
        summary: { changes: 1, attributeChanges: 1, attributeUsers: 1 },
        chip: { label: 'Grade', tone: 'neutral' },
        line: 'Set attributes',
      },
    ] as const;
    for (const item of cases) {
      const answer = report({
        total: 1,
        rows: [rowBase({ changes: [item.change] })],
        counts: {
          rows: 1,
          unchanged: 0,
          noChangeNeeded: 0,
          proposed: 1,
          rejected: 0,
        },
        summary: summary(item.summary),
        plan: PLAN,
      });
      const out = readUserImportReport(answer, {
        displayId: 'IMP-001',
        view: 'proposed',
        page: 0,
        results: false,
        jobs: [],
      });
      expect(out.success, item.name).toBe(true);
      if (!out.success) continue;
      const line = out.data.lines[0] as UserImportLine;
      const imports = profile().imports!;
      expect(imports.change.chip(line.change!), item.name).toEqual(item.chip);
      expect(imports.plan.lines(out.data.changes as never), item.name).toEqual([
        expect.objectContaining({ action: item.line }),
      ]);
      expect(imports.plan.lines(out.data.changes as never)).toHaveLength(1);
    }
  });

  it('splits a user with 11 changes across the 10-entry page boundary and repeats identity', () => {
    const changes = Array.from({ length: 11 }, (_, index) => ({
      type: 'attribute' as const,
      attribute: `attr:test.field${index + 1}`,
      label: `Field ${index + 1}`,
      currentValue: 'a',
      newValue: 'b',
    }));
    const counts = {
      rows: 1,
      unchanged: 0,
      noChangeNeeded: 0,
      proposed: 1,
      rejected: 0,
    };
    const changesSummary = summary({
      changes: 11,
      attributeChanges: 11,
      attributeUsers: 1,
    });
    const first = report({
      page: 0,
      pageCount: 2,
      total: 11,
      rows: [rowBase({ changes: changes.slice(0, 10) })],
      counts,
      summary: changesSummary,
      plan: PLAN,
    });
    const second = report({
      page: 1,
      pageCount: 2,
      total: 11,
      rows: [rowBase({ changes: changes.slice(10) })],
      counts,
      summary: changesSummary,
      plan: PLAN,
    });
    const context = {
      displayId: 'IMP-001',
      view: 'proposed' as const,
      results: false,
      jobs: [],
    };
    const firstOut = readUserImportReport(first, { ...context, page: 0 });
    const secondOut = readUserImportReport(second, { ...context, page: 1 });
    expect(firstOut.success).toBe(true);
    expect(secondOut.success).toBe(true);
    if (!firstOut.success || !secondOut.success) return;
    expect(firstOut.data.entries).toBe(10);
    expect(firstOut.data.lines).toHaveLength(10);
    expect(firstOut.data.pageCount).toBe(2);
    expect(firstOut.data.total).toBe(11);
    expect(secondOut.data.entries).toBe(1);
    const line = secondOut.data.lines[0] as UserImportLine;
    expect(line.groupStart).toBe(true);
    expect(line.row).toBe(2);
    expect(line.userName).toBe('Aaron Whitfield');
    expect(line.primaryEmail).toBe('aaron@example.org');
    expect(profile().imports!.identity.name(line)).toBe('Aaron Whitfield');
    expect(profile().imports!.identity.email!(line)).toBe('aaron@example.org');
  });

  it('repeats the row, the name and the email on the next page', () => {
    const answer = report({
      page: 1,
      pageCount: 2,
      total: 4,
      rows: [
        rowBase({
          changes: [
            {
              type: 'attribute',
              attribute: 'attr:school.grade',
              label: 'Grade',
              currentValue: '3',
              newValue: '4',
            },
          ],
        }),
      ],
    });
    const out = readUserImportReport(answer, {
      displayId: 'IMP-001',
      view: 'proposed',
      page: 1,
      results: false,
      jobs: [],
    });
    expect(out.success).toBe(true);
    if (!out.success) return;
    const line = out.data.lines[0] as UserImportLine;
    expect(line.row).toBe(2);
    expect(profile().imports!.identity.name(line)).toBe('Aaron Whitfield');
    expect(profile().imports!.identity.email!(line)).toBe('aaron@example.org');
    expect(line.groupStart).toBe(true);
  });

  it('tests the requested display ID and view (guard 7)', () => {
    const answer = report();
    const base = {
      displayId: 'IMP-001',
      view: 'proposed' as const,
      page: 0,
      results: false,
      jobs: [],
    };
    expect(readUserImportReport(answer, base).success).toBe(true);
    expect(
      readUserImportReport(answer, { ...base, displayId: 'IMP-002' }).success,
    ).toBe(false);
    expect(
      readUserImportReport(answer, { ...base, view: 'rejected' }).success,
    ).toBe(false);
    expect(
      readUserImportReport(answer, { ...base, results: true }).success,
    ).toBe(false);
    expect(readUserImportReport({ wrong: true }, base).success).toBe(false);
  });

  it('joins the reasons of a rejected row in one cell with one space (R83)', () => {
    const answer = report({
      view: 'rejected',
      total: 1,
      rows: [
        rowBase({
          changes: [],
          reasons: [
            {
              code: 'status-archived',
              column: 'New status',
              submittedValue: 'ACTIVE',
              text: 'This user is archived. Leave New status blank.',
            },
            {
              code: 'org-unit-outside',
              column: 'Organization unit',
              submittedValue: null,
              text: 'This organization unit is outside your access.',
            },
          ],
        }),
      ],
      counts: {
        rows: 1,
        unchanged: 0,
        noChangeNeeded: 0,
        proposed: 0,
        rejected: 1,
      },
    });
    const out = readUserImportReport(answer, {
      displayId: 'IMP-001',
      view: 'rejected',
      page: 0,
      results: false,
      jobs: [],
    });
    expect(out.success).toBe(true);
    if (!out.success) return;
    const lines = out.data.lines as readonly UserImportLine[];
    expect(lines).toHaveLength(2);
    expect(lines[0]!.reason).toBe(
      'This user is archived. Leave New status blank. This organization unit is outside your access.',
    );
    expect(lines[0]!.groupStart).toBe(true);
    expect(lines[1]!.groupStart).toBe(false);
    expect(lines[0]!.submittedValue).toBe('ACTIVE');
    expect(lines[1]!.submittedValue).toBe('Blank');
    expect(lines[0]!.reason).not.toContain('  ');
    // One rejected row is one entry, not two lines (the pager counts entries).
    expect(out.data.entries).toBe(1);
    expect(out.data.total).toBe(1);
  });

  it('keeps hidden, unknown and removed users equal with no eye link (guard 12)', () => {
    const unknownWithId = report({
      view: 'rejected',
      total: 1,
      rows: [
        rowBase({
          row: 5,
          userId: 'u-hidden',
          userName: 'Pat Hidden',
          primaryEmail: 'pat@example.org',
          changes: [],
          reasons: [
            {
              code: 'user-unknown',
              column: 'User ID',
              submittedValue: 'u-hidden',
              text: 'No user with this ID in your access.',
            },
          ],
        }),
      ],
      counts: {
        rows: 1,
        unchanged: 0,
        noChangeNeeded: 0,
        proposed: 0,
        rejected: 1,
      },
    });
    const unknownWithoutId = report({
      view: 'rejected',
      total: 1,
      rows: [
        rowBase({
          row: 5,
          userId: null,
          userName: 'Pat Unknown',
          primaryEmail: 'pat@example.org',
          changes: [],
          reasons: [
            {
              code: 'user-unknown',
              column: 'User ID',
              submittedValue: null,
              text: 'No user with this ID in your access.',
            },
          ],
        }),
      ],
      counts: {
        rows: 1,
        unchanged: 0,
        noChangeNeeded: 0,
        proposed: 0,
        rejected: 1,
      },
    });
    const profileView = profile().imports!;
    const ctx = {
      displayId: 'IMP-001',
      view: 'rejected' as const,
      page: 0,
      results: false,
      jobs: [],
    };
    const one = readUserImportReport(unknownWithId, ctx);
    const two = readUserImportReport(unknownWithoutId, ctx);
    expect(one.success && two.success).toBe(true);
    if (!one.success || !two.success) return;
    const a = one.data.lines[0] as UserImportLine;
    const b = two.data.lines[0] as UserImportLine;
    expect(profileView.identity.missing(a)).toBe('Not found');
    expect(profileView.identity.missing(b)).toBe('Not found');
    expect(profileView.identity.id(a)).toBeNull();
    expect(profileView.identity.id(b)).toBeNull();
    expect(a.hasLink).toBe(false);
    expect(b.hasLink).toBe(false);
    expect(a.userId).toBe('u-hidden');
    // A row without a user ID and without the unknown code reads No User ID.
    const noId = report({
      view: 'rejected',
      total: 1,
      rows: [
        rowBase({
          changes: [],
          userId: null,
          reasons: [
            {
              code: 'user-id-duplicate',
              column: 'User ID',
              submittedValue: '',
              text: 'Another row uses this User ID.',
            },
          ],
        }),
      ],
      counts: {
        rows: 1,
        unchanged: 0,
        noChangeNeeded: 0,
        proposed: 0,
        rejected: 1,
      },
    });
    const three = readUserImportReport(noId, ctx);
    expect(three.success).toBe(true);
    if (!three.success) return;
    const c = three.data.lines[0] as UserImportLine;
    expect(profileView.identity.missing(c)).toBe('No User ID');
    expect(c.submittedValue).toBe('Blank');
    expect(c.hasLink).toBe(false);
  });

  it('reads the header row at row 1 with Header row (15)', () => {
    const answer = report({
      view: 'warnings',
      total: 1,
      rows: [
        rowBase({
          row: null,
          userId: null,
          userName: null,
          primaryEmail: null,
          changes: [],
          warnings: ['The column "Old" is unknown. It changes nothing.'],
        }),
      ],
      counts: {
        rows: 0,
        unchanged: 0,
        noChangeNeeded: 0,
        proposed: 0,
        rejected: 0,
      },
    });
    const out = readUserImportReport(answer, {
      displayId: 'IMP-001',
      view: 'warnings',
      page: 0,
      results: false,
      jobs: [],
    });
    expect(out.success).toBe(true);
    if (!out.success) return;
    const line = out.data.lines[0] as UserImportLine;
    expect(line.row).toBe(1);
    expect(line.headerRow).toBe(true);
    expect(profile().imports!.identity.name(line)).toBe('Header row');
    expect(profile().imports!.identity.missing(line)).toBe('Header row');
    expect(profile().imports!.identity.id(line)).toBeNull();
  });

  it('groups two warnings of one row and keeps the role on the first line', () => {
    const answer = report({
      view: 'warnings',
      total: 2,
      rows: [
        rowBase({
          googleRole: 'delegated',
          warnings: ['First warning.', 'Second warning.'],
        }),
      ],
    });
    const out = readUserImportReport(answer, {
      displayId: 'IMP-001',
      view: 'warnings',
      page: 0,
      results: false,
      jobs: [],
    });
    expect(out.success).toBe(true);
    if (!out.success) return;
    const lines = out.data.lines as readonly UserImportLine[];
    expect(lines).toHaveLength(2);
    expect(lines[0]!.groupStart).toBe(true);
    expect(lines[1]!.groupStart).toBe(false);
    expect(lines[0]!.googleRoleLabel).toBe('Delegated admin');
    expect(lines[1]!.googleRoleLabel).toBeNull();
    expect(out.data.entries).toBe(2);
  });

  it('keeps a name with markup as plain text', () => {
    const answer = report({
      total: 1,
      rows: [
        rowBase({
          userName: '<script>alert(1)</script> & Co',
          changes: [
            { type: 'org-unit', currentValue: '/', newValue: '/Students' },
          ],
        }),
      ],
      counts: {
        rows: 1,
        unchanged: 0,
        noChangeNeeded: 0,
        proposed: 1,
        rejected: 0,
      },
    });
    const out = readUserImportReport(answer, {
      displayId: 'IMP-001',
      view: 'proposed',
      page: 0,
      results: false,
      jobs: [],
    });
    expect(out.success).toBe(true);
    if (!out.success) return;
    const line = out.data.lines[0] as UserImportLine;
    expect(profile().imports!.identity.name(line)).toBe(
      '<script>alert(1)</script> & Co',
    );
  });

  it('reads the Not run view with the contract reason texts', () => {
    const answer = report({
      view: 'not-run',
      total: 1,
      rows: [
        rowBase({
          changes: [],
          notRun: {
            reason: 'changed-after-validation',
            text: 'the contract carries a text too',
          },
        }),
      ],
      counts: {
        rows: 1,
        unchanged: 0,
        noChangeNeeded: 0,
        proposed: 0,
        rejected: 1,
      },
    });
    const ctx = {
      displayId: 'IMP-001',
      view: 'not-run' as const,
      page: 0,
      results: true,
      jobs: [],
    };
    const out = readUserImportNotRun(answer, ctx);
    expect(out.success).toBe(true);
    if (!out.success) return;
    const lines = out.data.lines as readonly UserImportLine[];
    expect(lines).toHaveLength(1);
    expect(lines[0]!.reason).toBe('Value changed after validation');
    expect(lines[0]!.row).toBe(2);
    expect(out.data.entries).toBe(1);
    // A not-run context outside the results route is refused.
    expect(
      readUserImportNotRun(answer, { ...ctx, results: false }).success,
    ).toBe(false);
    expect(
      readUserImportNotRun(answer, { ...ctx, view: 'proposed' }).success,
    ).toBe(false);
  });

  it('pages the report by entries and never by lines', () => {
    const answer = report({
      view: 'rejected',
      total: 12,
      page: 0,
      pageCount: 2,
      rows: [
        rowBase({
          row: 2,
          changes: [],
          reasons: [
            {
              code: 'status-archived',
              column: 'New status',
              submittedValue: 'ACTIVE',
              text: 'A',
            },
            {
              code: 'account-protected',
              column: 'New status',
              submittedValue: 'ACTIVE',
              text: 'B',
            },
          ],
        }),
      ],
      counts: {
        rows: 12,
        unchanged: 0,
        noChangeNeeded: 0,
        proposed: 0,
        rejected: 12,
      },
    });
    const out = readUserImportReport(answer, {
      displayId: 'IMP-001',
      view: 'rejected',
      page: 0,
      results: false,
      jobs: [],
    });
    expect(out.success).toBe(true);
    if (!out.success) return;
    expect(out.data.lines).toHaveLength(2);
    expect(out.data.entries).toBe(1);
    expect(out.data.total).toBe(12);
    expect(out.data.pageCount).toBe(2);
  });
});

describe('user import profile results', () => {
  it('reads only the requested results view and keeps Failed to Failed and Unknown', () => {
    const failedPage = page(
      [
        changeRow({
          outcome: 'failed',
          failureText: 'Google refused the change.',
        }),
        changeRow({
          operation: 2,
          row: 3,
          userId: 'u-2',
          userName: 'Aiden Murphy',
          primaryEmail: 'aiden@example.org',
          outcome: 'unknown',
          failureText: null,
        }),
      ],
      {
        view: 'failed',
        total: 2,
        totals: {
          users: totals({ all: 2, failed: 1, unknown: 1 }),
          changes: totals({ all: 2, failed: 1, unknown: 1 }),
        },
      },
    );
    const ctx = {
      displayId: 'CHG-001',
      view: 'failed' as const,
      page: 0,
      results: true,
      jobs: [],
    };
    const out = readUserImportResults(failedPage, ctx);
    expect(out.success).toBe(true);
    if (!out.success) return;
    expect(out.data.lines).toHaveLength(2);
    expect(out.data.users).toEqual(totals({ all: 2, failed: 1, unknown: 1 }));
    expect(out.data.view).toBe('failed');
    expect(
      readUserImportResults(failedPage, { ...ctx, view: 'proposed' }).success,
    ).toBe(false);
    expect(
      readUserImportResults(failedPage, { ...ctx, results: false }).success,
    ).toBe(false);
    expect(
      readUserImportResults(
        page([changeRow()], {
          total: 1,
          totals: {
            users: totals({ all: 1, succeeded: 1 }),
            changes: totals({ all: 1, succeeded: 1 }),
          },
        }),
        ctx,
      ).success,
    ).toBe(false);
  });

  it('pages a user over the page end by repeating the name and email', () => {
    const rows = [
      changeRow({
        row: 2,
        userId: 'u-long',
        userName: 'Long Name',
        primaryEmail: 'long@example.org',
        changes: [
          { type: 'status', currentValue: 'active', newValue: 'suspended' },
          { type: 'org-unit', currentValue: '/', newValue: '/Students' },
        ],
      }),
    ];
    const answer = page(rows, {
      page: 1,
      pageCount: 2,
      total: 2,
      totals: {
        users: totals({ all: 1, succeeded: 1 }),
        changes: totals({ all: 2, succeeded: 2 }),
      },
    });
    const out = readUserImportResults(answer, {
      displayId: 'CHG-001',
      view: 'proposed',
      page: 1,
      results: true,
      jobs: [],
    });
    expect(out.success).toBe(true);
    if (!out.success) return;
    const lines = out.data.lines as readonly UserImportLine[];
    expect(lines).toHaveLength(2);
    expect(lines.map((l) => l.groupStart)).toEqual([true, false]);
    expect(lines.map((l) => l.primaryEmail)).toEqual([
      'long@example.org',
      'long@example.org',
    ]);
    expect(profile().imports!.identity.name(lines[1]!)).toBe('Long Name');
  });

  it('shows all six outcomes, the Cancelled note, no null line, and Unknown tone', () => {
    const rows = [
      changeRow({ outcome: 'succeeded', failureText: null }),
      changeRow({
        operation: 2,
        row: 3,
        outcome: 'failed',
        failureText: 'Google refused the change.',
      }),
      changeRow({
        operation: 3,
        row: 4,
        outcome: 'unknown',
        failureText: null,
      }),
      changeRow({
        operation: 4,
        row: 5,
        outcome: 'unknown',
        failureText: 'Google answered with a fault.',
      }),
      changeRow({
        operation: 5,
        row: 6,
        outcome: 'cancelled',
        failureText: null,
      }),
      changeRow({
        operation: 6,
        row: 7,
        outcome: 'skipped',
        failureText: null,
      }),
      changeRow({
        operation: 7,
        row: 8,
        outcome: 'pending',
        failureText: null,
      }),
    ];
    const answer = page(rows, {
      total: 7,
      totals: {
        users: totals({
          all: 7,
          succeeded: 1,
          failed: 1,
          unknown: 2,
          cancelled: 1,
          skipped: 1,
          pending: 1,
        }),
        changes: totals({
          all: 7,
          succeeded: 1,
          failed: 1,
          unknown: 2,
          cancelled: 1,
          skipped: 1,
          pending: 1,
        }),
      },
    });
    const out = readUserImportResults(answer, {
      displayId: 'CHG-001',
      view: 'proposed',
      page: 0,
      results: true,
      jobs: [],
    });
    expect(out.success).toBe(true);
    if (!out.success) return;
    const lines = out.data.lines as readonly UserImportLine[];
    expect(lines.map((l) => l.result!.outcomeLabel)).toEqual([
      'Succeeded',
      'Failed',
      'Unknown',
      'Unknown',
      'Cancelled',
      'Skipped',
      'Pending',
    ]);
    expect(lines.map((l) => l.result!.note)).toEqual([
      null,
      'Google refused the change.',
      'Google did not confirm this change.',
      'Google answered with a fault.',
      'Not sent to Google',
      null,
      null,
    ]);
    expect(lines[4]!.result!.noteTone).toBe('neutral');
    expect(lines[2]!.result!.noteTone).toBe('warning');
  });

  it('builds the results path from the plan job and sends nothing without one', () => {
    const imports = profile().imports!;
    const applyJob = {
      action: 'apply-user-import',
      displayId: 'CHG-007',
    } as unknown as JobSummary;
    expect(
      imports.results.path({
        displayId: 'IMP-001',
        jobs: [applyJob],
        view: 'proposed',
        page: 2,
      }),
    ).toBe('/api/jobs/CHG-007/user-import-rows?view=all&page=2');
    expect(
      imports.results.path({
        displayId: 'IMP-001',
        jobs: [applyJob],
        view: 'failed',
        page: 0,
      }),
    ).toBe('/api/jobs/CHG-007/user-import-rows?view=failed&page=0');
    expect(
      imports.results.path({
        displayId: 'IMP-001',
        jobs: [],
        view: 'proposed',
        page: 0,
      }),
    ).toBe('');
    const validateJob = {
      action: 'validate-user-import',
      displayId: 'IMP-001',
    } as unknown as JobSummary;
    expect(
      imports.results.path({
        displayId: 'IMP-001',
        jobs: [validateJob],
        view: 'proposed',
        page: 0,
      }),
    ).toBe('');
    expect(imports.results.operation(null as never)).toBeNull();
    expect(imports.results.hasNotRun).toBe(true);
  });

  it('builds the not-run path for the validation report', () => {
    const imports = profile().imports!;
    expect(
      imports.results.notRun!.path({ displayId: 'IMP-001', jobs: [], page: 1 }),
    ).toBe('/api/users/imports/IMP-001/report?view=not-run&page=1');
  });
});

describe('user import profile confirm and plan', () => {
  it('uses the suspend block, neutral surface class, and typed word SUSPEND', () => {
    const imports = profile().imports!;
    const changes = summary({
      changes: 14,
      attributeChanges: 8,
      attributeUsers: 7,
      moves: 2,
      reactivations: 2,
      suspensions: 2,
      googleAdministrators: 1,
      suspendedAdministrators: 1,
      suspendedNames: ['Aaron Whitfield', 'Aiden Murphy'],
    });
    expect(imports.plan.flatList).toBe(true);
    expect(imports.plan.blockOneWay).toBe(true);
    expect(imports.plan.notice!(changes as never)).toBe(
      '1 proposed user is a Google administrator. Review this user before you continue.',
    );
    expect(
      imports.plan.notice!(summary({ googleAdministrators: 0 }) as never),
    ).toBe('');
    expect(imports.plan.oneWay(changes as never, [])).toEqual([
      {
        key: 'suspend',
        action: 'Suspend 2 users: Aaron Whitfield, Aiden Murphy',
        scope: '',
        reason: '',
        paragraphs: [
          expect.stringContaining('cannot sign in'),
          '1 of these users is a Google administrator.',
        ],
      },
    ]);
    expect(
      imports.plan.oneWay(
        summary({ suspensions: 5, suspendedNames: ['A', 'B'] }) as never,
        [],
      )[0]!.action,
    ).toBe('Suspend 5 users: A, B and 3 more');
    expect(
      imports.plan.oneWay(
        summary({
          suspensions: 12,
          suspendedNames: Array.from({ length: 10 }, (_, i) => `U${i + 1}`),
        }) as never,
        [],
      )[0]!.action,
    ).toBe('Suspend 12 users: U1, U2 and 10 more');
    expect(imports.typedWord.needed(changes as never)).toBe(true);
    expect(imports.typedWord.needed(summary({ suspensions: 0 }) as never)).toBe(
      false,
    );
    expect(imports.typedWord.matches('SUSPEND')).toBe(true);
    expect(imports.typedWord.matches('  SUSPEND ')).toBe(true);
    expect(imports.typedWord.matches('suspend')).toBe(false);
    expect(imports.typedWord.matches('SUSPEND NOW')).toBe(false);
    expect(imports.plan.lines(changes as never)).toHaveLength(4);
    expect(imports.plan.job(changes as never)).toBe(
      'Execute creates one job. It sends all changes of one user together.',
    );
    expect(imports.plan.changes(changes as never)).toBe(14);
  });

  it('checks headers with the categories that the store holds', () => {
    const imports = profile().imports!;
    const answer = imports.matchHeaders(
      [
        'User ID',
        'Name',
        'Primary email',
        'Current status',
        'New status',
        'Organization unit',
        'Checksum',
      ],
      'sync-changes',
    );
    expect(answer.ok).toBe(true);
  });
});
