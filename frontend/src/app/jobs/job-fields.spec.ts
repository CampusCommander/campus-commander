import { describe, expect, it } from 'vitest';
import {
  jobSummarySchema,
  type JobFailure,
  type JobImportSummary,
  type JobSummary,
} from '@campus/application-contracts';
import {
  JOB_ACTIONS,
  actionFilterLabel,
  actionLabel,
  durationLine,
  exportFailureLabel,
  formatDuration,
  jobFilterLabel,
  jobFilterQuery,
  progressLines,
  progressPercent,
  recentLine,
  recentTone,
  runningLine,
  scopeLabel,
  statusTone,
  userImportProgress,
  validJobId,
  waitingLine,
  type JobFilter,
} from './job-fields';

const summary = (overrides: Partial<JobSummary> = {}): JobSummary => ({
  jobId: '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
  displayId: 'UPD-014',
  revision: 1,
  action: 'update-device-annotations',
  status: 'running',
  entityType: 'device',
  scope: { kind: 'devices', deviceCount: 48 },
  requestedBy: {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    displayName: 'Maya Chen',
  },
  createdAt: '2026-09-05T14:40:00Z',
  startedAt: '2026-09-05T14:40:00Z',
  finishedAt: null,
  progress: {
    total: 48,
    succeeded: 36,
    failed: 0,
    unknown: 0,
    skipped: 0,
    expired: 0,
    cancelled: 0,
    pending: 12,
  },
  cancelRequest: null,
  failure: null,
  phase: null,
  exportSummary: null,
  importSummary: null,
  ...overrides,
});

describe('progressLines', () => {
  const progress = (overrides: Partial<JobSummary['progress']> = {}) => ({
    total: 48,
    succeeded: 0,
    failed: 0,
    unknown: 0,
    skipped: 0,
    expired: 0,
    cancelled: 0,
    pending: 48,
    ...overrides,
  });

  it('counts the rows of a running export from the phase', () => {
    // Production writes phase_done and phase_total; progress.succeeded stays zero.
    expect(
      progressLines(
        summary({
          action: 'export-devices',
          displayId: 'EXP-001',
          status: 'running',
          progress: progress({ succeeded: 0, pending: 28 }),
          phase: { name: 'write-rows', done: 20, total: 48 },
          exportSummary: { purpose: 'edit' },
        }),
      ),
    ).toEqual(['20 of 48 rows written', 'Writing rows']);
  });

  it('keeps the completed write count during the download phase', () => {
    expect(
      progressLines(
        summary({
          action: 'export-devices',
          displayId: 'EXP-001',
          status: 'running',
          progress: progress({ total: 48, succeeded: 0, pending: 0 }),
          phase: { name: 'prepare-download', done: 0, total: null },
        }),
      ),
    ).toEqual(['48 of 48 rows written', 'Preparing the download']);
  });

  it('follows the completed edit and report rows of state 26', () => {
    const completed = {
      status: 'completed' as const,
      progress: {
        total: 48,
        succeeded: 48,
        failed: 0,
        unknown: 0,
        skipped: 0,
        expired: 0,
        cancelled: 0,
        pending: 0,
      },
    };
    expect(
      progressLines(
        summary({
          ...completed,
          action: 'export-devices',
          displayId: 'EXP-001',
          exportSummary: { purpose: 'edit' },
        }),
      ),
    ).toEqual(['48 rows written', 'Edit file ready']);
    expect(
      progressLines(
        summary({
          ...completed,
          action: 'export-devices',
          displayId: 'EXP-002',
          exportSummary: { purpose: 'report' },
        }),
      ),
    ).toEqual(['48 rows written', 'Report ready']);
  });

  it('names the Sheet phase and its ready line of the Drive slice', () => {
    expect(
      progressLines(
        summary({
          action: 'export-devices',
          displayId: 'EXP-003',
          status: 'running',
          progress: progress({ total: 48, succeeded: 0, pending: 0 }),
          phase: { name: 'create-sheet', done: 0, total: null },
          exportSummary: { purpose: 'edit' },
        }),
      ),
    ).toEqual(['48 of 48 rows written', 'Creating Google Sheet']);
    expect(
      progressLines(
        summary({
          action: 'export-devices',
          displayId: 'EXP-003',
          status: 'completed',
          progress: progress({ succeeded: 48, pending: 0 }),
          phase: { name: 'create-sheet', done: 0, total: null },
          exportSummary: { purpose: 'edit' },
        }),
      ),
    ).toEqual(['48 rows written', 'Google Sheet ready']);
  });

  it('never names a Sheet phase or Sheet file for a user export (S5-F2 F6)', () => {
    const user = (overrides: Partial<JobSummary> = {}) =>
      summary({
        action: 'export-users',
        displayId: 'EXP-001',
        entityType: 'user',
        scope: { kind: 'rows', deviceCount: 48 },
        exportSummary: { purpose: 'edit' },
        ...overrides,
      });
    expect(
      progressLines(
        user({
          status: 'running',
          progress: progress({ total: 48, succeeded: 0, pending: 48 }),
          phase: { name: 'write-rows', done: 32, total: 48 },
        }),
      ),
    ).toEqual(['32 of 48 rows written', 'Writing rows']);
    expect(
      progressLines(
        user({
          status: 'running',
          progress: progress({ total: 48, succeeded: 0, pending: 0 }),
          phase: { name: 'prepare-download', done: 0, total: null },
        }),
      ),
    ).toEqual(['48 of 48 rows written', 'Preparing the download']);
    // An inconsistent Sheet phase is ignored on a user export.
    expect(
      progressLines(
        user({
          status: 'running',
          progress: progress({ total: 48, succeeded: 0, pending: 0 }),
          phase: { name: 'create-sheet', done: 0, total: null },
        }),
      ),
    ).toEqual(['0 of 48 rows written', 'Writing rows']);
    expect(
      progressLines(
        user({
          status: 'completed',
          progress: progress({ total: 48, succeeded: 48, pending: 0 }),
          phase: { name: 'create-sheet', done: 0, total: null },
        }),
      ),
    ).toEqual(['48 rows written', 'Edit file ready']);
    expect(
      progressLines(
        user({
          status: 'completed',
          progress: progress({ total: 48, succeeded: 48, pending: 0 }),
          phase: { name: 'create-sheet', done: 0, total: null },
          exportSummary: { purpose: 'report' },
        }),
      ),
    ).toEqual(['48 rows written', 'Report ready']);
    // The device Sheet export keeps its Sheet wording.
    expect(
      progressLines(
        summary({
          action: 'export-devices',
          displayId: 'EXP-003',
          status: 'completed',
          progress: progress({ succeeded: 48, pending: 0 }),
          phase: { name: 'create-sheet', done: 0, total: null },
          exportSummary: { purpose: 'edit' },
        }),
      ),
    ).toEqual(['48 rows written', 'Google Sheet ready']);
  });

  it('names the Drive failures of a Sheet export', () => {
    expect(
      progressLines(
        summary({
          action: 'export-devices',
          displayId: 'EXP-003',
          status: 'failed',
          progress: progress({ succeeded: 0, pending: 0 }),
          phase: { name: 'write-rows', done: 0, total: 48 },
          failure: 'drive-unavailable',
        }),
      ),
    ).toEqual(['0 rows written', 'Drive unavailable']);
    expect(exportFailureLabel('sheet-write-failed')).toBe('Sheet write failed');
  });

  it('drafts the failed and cancelled export rows', () => {
    expect(
      progressLines(
        summary({
          action: 'export-devices',
          displayId: 'EXP-001',
          status: 'failed',
          failure: 'export-too-large',
          progress: progress({ succeeded: 0, pending: 36 }),
          phase: { name: 'write-rows', done: 12, total: 48 },
        }),
      ),
    ).toEqual(['12 rows written', 'Export too large']);
    expect(
      progressLines(
        summary({
          action: 'export-devices',
          displayId: 'EXP-001',
          status: 'cancelled',
          progress: progress({ succeeded: 0, pending: 0 }),
          phase: { name: 'write-rows', done: 12, total: 48 },
        }),
      ),
    ).toEqual(['12 rows written', 'Export stopped']);
    // A stop during the download phase keeps the completed write count.
    expect(
      progressLines(
        summary({
          action: 'export-devices',
          displayId: 'EXP-001',
          status: 'cancelled',
          progress: progress({ succeeded: 0, pending: 0 }),
          phase: { name: 'prepare-download', done: 0, total: null },
        }),
      ),
    ).toEqual(['48 rows written', 'Export stopped']);
  });

  it('follows the running frame row', () => {
    expect(progressLines(summary())).toEqual([
      '36 of 48 complete',
      '12 pending',
    ]);
  });

  it('keeps the held row of an export and a refresh job', () => {
    // A device write job never reaches held after card B10a (J12). The export and refresh
    // branches keep their frame row.
    expect(
      progressLines(
        summary({
          action: 'export-devices',
          displayId: 'EXP-001',
          status: 'held',
        }),
      ),
    ).toEqual(['Not started', 'Waiting for Google']);
    expect(
      progressLines(
        summary({
          action: 'refresh-inventory',
          displayId: 'REF-001',
          status: 'held',
        }),
      ),
    ).toEqual(['Waiting to start', 'Google backoff']);
  });

  it('follows the queued frame row', () => {
    expect(
      progressLines(
        summary({
          status: 'queued',
          progress: {
            total: 18,
            succeeded: 0,
            failed: 0,
            unknown: 0,
            skipped: 0,
            expired: 0,
            cancelled: 0,
            pending: 18,
          },
        }),
      ),
    ).toEqual(['0 of 18 complete', 'Waiting for dispatch']);
  });

  it('follows the needs-review frame row', () => {
    expect(
      progressLines(
        summary({
          status: 'needs-review',
          progress: {
            total: 6,
            succeeded: 4,
            failed: 1,
            unknown: 1,
            skipped: 0,
            expired: 0,
            cancelled: 0,
            pending: 0,
          },
        }),
      ),
    ).toEqual(['4 succeeded', '1 failed · 1 unknown']);
  });

  it('follows the completed-with-errors frame row', () => {
    expect(
      progressLines(
        summary({
          status: 'completed-with-errors',
          progress: {
            total: 2,
            succeeded: 1,
            failed: 1,
            unknown: 0,
            skipped: 0,
            expired: 0,
            cancelled: 0,
            pending: 0,
          },
        }),
      ),
    ).toEqual(['1 succeeded', '1 failed']);
  });

  it('follows the completed frame row', () => {
    expect(
      progressLines(
        summary({
          status: 'completed',
          progress: {
            total: 4,
            succeeded: 4,
            failed: 0,
            unknown: 0,
            skipped: 0,
            expired: 0,
            cancelled: 0,
            pending: 0,
          },
        }),
      ),
    ).toEqual(['4 of 4 complete', 'All updates confirmed']);
  });

  it('drafts the refresh job lines in the frame style', () => {
    expect(
      progressLines(
        summary({
          action: 'refresh-inventory',
          displayId: 'REF-004',
          status: 'running',
          progress: {
            total: null,
            succeeded: 128,
            failed: 0,
            unknown: 0,
            skipped: 0,
            expired: 0,
            cancelled: 0,
            pending: null,
          },
          cancelRequest: null,
        }),
      ),
    ).toEqual(['128 devices read', 'Refresh in progress']);
    expect(
      progressLines(
        summary({
          action: 'refresh-inventory',
          displayId: 'REF-004',
          status: 'completed',
          progress: {
            total: null,
            succeeded: 128,
            failed: 0,
            unknown: 0,
            skipped: 0,
            expired: 0,
            cancelled: 0,
            pending: null,
          },
          cancelRequest: null,
        }),
      ),
    ).toEqual(['128 devices read', 'Refresh complete']);
  });
});

describe('durationLine', () => {
  it('shows an elapsed time while the job runs', () => {
    expect(durationLine(summary(), new Date('2026-09-05T14:42:08Z'))).toBe(
      'Elapsed 2m 08s',
    );
  });

  it('shows the final duration of a finished job', () => {
    expect(
      durationLine(
        summary({ finishedAt: '2026-09-05T14:45:02Z' }),
        new Date('2026-09-05T15:00:00Z'),
      ),
    ).toBe('5m 02s');
  });

  it('shows Not started before the job starts', () => {
    expect(durationLine(summary({ status: 'held', startedAt: null }))).toBe(
      'Not started',
    );
  });

  it('formats seconds, minutes, and hours', () => {
    expect(formatDuration('2026-09-05T14:40:00Z', '2026-09-05T14:40:18Z')).toBe(
      '18s',
    );
    expect(formatDuration('2026-09-05T14:40:00Z', '2026-09-05T15:44:30Z')).toBe(
      '1h 04m',
    );
  });
});

const deviceScope = (scope: JobSummary['scope']) =>
  scopeLabel({ scope, entityType: 'device' });

it('labels the scope with a thousands separator', () => {
  expect(deviceScope({ kind: 'devices', deviceCount: 128431 })).toBe(
    '128,431 devices',
  );
  expect(deviceScope({ kind: 'devices', deviceCount: 1 })).toBe('1 device');
  expect(deviceScope({ kind: 'all-devices', deviceCount: null })).toBe(
    'All devices',
  );
  // An export or an import counts rows, not devices (state 26).
  expect(deviceScope({ kind: 'rows', deviceCount: 30 })).toBe('30 rows');
  expect(deviceScope({ kind: 'rows', deviceCount: 1 })).toBe('1 row');
  expect(deviceScope({ kind: 'rows', deviceCount: null })).toBe('Rows');
});

it('labels the scope of a user job with users', () => {
  const userScope = (scope: JobSummary['scope']) =>
    scopeLabel({ scope, entityType: 'user' });
  expect(userScope({ kind: 'devices', deviceCount: 4 })).toBe('4 users');
  expect(userScope({ kind: 'devices', deviceCount: 1 })).toBe('1 user');
  // The full user sync of the S1 rehearsal.
  expect(userScope({ kind: 'all-devices', deviceCount: null })).toBe(
    'All users',
  );
});

describe.each([
  {
    refreshOf: 'organization-units',
    entityType: 'device',
    noun: 'Organization units',
    scope: 'All organization units',
  },
  {
    refreshOf: 'custom-attribute-categories',
    entityType: 'user',
    noun: 'Custom attribute categories',
    scope: 'All custom attribute categories',
  },
] as const)('a refresh of $refreshOf', (kind) => {
  const refresh = (
    status: JobSummary['status'],
    counts: Partial<JobSummary['progress']> = {},
  ): JobSummary =>
    summary({
      displayId: 'REF-005',
      action: 'refresh-inventory',
      status,
      entityType: kind.entityType,
      refreshOf: kind.refreshOf,
      scope: { kind: 'all-devices', deviceCount: null },
      progress: {
        total: null,
        succeeded: 0,
        failed: 0,
        unknown: 0,
        skipped: 0,
        expired: 0,
        cancelled: 0,
        pending: null,
        ...counts,
      },
    });

  // The stored count is the count of the changed items, so no surface shows it as a read count.
  it.each([0, 1, 8])(
    'names what it read without a count for %i changed items',
    (succeeded) => {
      const done = refresh('completed', { succeeded });
      expect(progressLines(done)).toEqual([
        `${kind.noun} read`,
        'Refresh complete',
      ]);
      expect(scopeLabel(done)).toBe(kind.scope);
      expect(recentLine(done)).toBe(`Completed · ${kind.noun} read`);
      expect(runningLine(refresh('running', { succeeded }))).toBe(
        `${kind.noun} · Maya Chen`,
      );
    },
  );

  // A run that did not complete stores one entry for the whole read, not one for each item.
  it('claims no read and no failed item before the refresh completes', () => {
    const one = { failed: 1 };
    expect(progressLines(refresh('running'))).toEqual([
      kind.noun,
      'Refresh in progress',
    ]);
    expect(progressLines(refresh('failed', one))).toEqual([
      kind.noun,
      'Refresh failed',
    ]);
    expect(progressLines(refresh('needs-review', one))).toEqual([
      kind.noun,
      'Refresh needs review',
    ]);
    expect(progressLines(refresh('cancelled', one))).toEqual([
      `${kind.noun} · none saved`,
      'Refresh cancelled',
    ]);
    expect(recentLine(refresh('failed', one))).toBe(
      `Failed · ${kind.noun} · Refresh failed`,
    );
  });
});

describe('a user refresh job', () => {
  const userJob = (overrides: Partial<JobSummary> = {}): JobSummary =>
    summary({
      action: 'refresh-inventory',
      status: 'running',
      entityType: 'user',
      scope: { kind: 'devices', deviceCount: 4 },
      progress: {
        total: 4,
        succeeded: 2,
        failed: 0,
        unknown: 0,
        skipped: 0,
        expired: 0,
        cancelled: 0,
        pending: 2,
      },
      phase: null,
      exportSummary: null,
      importSummary: null,
      ...overrides,
    });

  it('counts users read in the progress cell', () => {
    expect(progressLines(userJob())).toEqual([
      '2 users read',
      'Refresh in progress',
    ]);
    expect(progressLines(userJob({ status: 'completed' }))).toEqual([
      '2 users read',
      'Refresh complete',
    ]);
    const cancelled = userJob({
      status: 'cancelled',
      progress: {
        total: 2,
        succeeded: 2,
        failed: 0,
        unknown: 0,
        skipped: 0,
        expired: 0,
        cancelled: 0,
        pending: 0,
      },
    });
    expect(progressLines(cancelled)).toEqual([
      '2 users read',
      'Refresh cancelled',
    ]);
  });

  it('counts one user read in the singular', () => {
    const one = userJob({
      scope: { kind: 'devices', deviceCount: 1 },
      progress: {
        total: 1,
        succeeded: 1,
        failed: 0,
        unknown: 0,
        skipped: 0,
        expired: 0,
        cancelled: 0,
        pending: 0,
      },
    });
    expect(progressLines({ ...one, status: 'completed' })).toEqual([
      '1 user read',
      'Refresh complete',
    ]);
  });

  it('counts users read in the running and recent lines', () => {
    expect(runningLine(userJob())).toBe('2 users read · Maya Chen');
    const cancelled = userJob({
      status: 'cancelled',
      progress: {
        total: 2,
        succeeded: 2,
        failed: 0,
        unknown: 0,
        skipped: 0,
        expired: 0,
        cancelled: 0,
        pending: 0,
      },
    });
    expect(recentLine(cancelled)).toBe(
      'Cancelled · 2 users read · Refresh cancelled',
    );
  });

  it('keeps every device string of a device refresh job', () => {
    const device = userJob({ entityType: 'device' });
    expect(progressLines(device)).toEqual([
      '2 devices read',
      'Refresh in progress',
    ]);
    expect(scopeLabel(device)).toBe('4 devices');
    expect(runningLine(device)).toBe('2 devices read · Maya Chen');
  });

  it('names a full user sync All users', () => {
    const full = userJob({
      status: 'completed',
      scope: { kind: 'all-devices', deviceCount: null },
      progress: {
        total: null,
        succeeded: 128,
        failed: 0,
        unknown: 0,
        skipped: 0,
        expired: 0,
        cancelled: 0,
        pending: null,
      },
    });
    expect(scopeLabel(full)).toBe('All users');
    expect(progressLines(full)).toEqual(['128 users read', 'Refresh complete']);
  });
});

it('lists every job action in the Actions filter', () => {
  expect(JOB_ACTIONS).toEqual([
    'update-device-annotations',
    'refresh-inventory',
    'reboot-devices',
    'wipe-user-data',
    'powerwash-devices',
    'disable-devices',
    'reenable-devices',
    'deprovision-devices',
    'export-devices',
    'validate-device-import',
    'apply-device-import',
    'create-category',
    'edit-category',
    'delete-category',
    'set-attributes',
    'suspend-users',
    'reactivate-users',
    'move-users',
    'sign-out-users',
    'require-password-change',
    'reset-password',
    'export-users',
    'validate-user-import',
    'apply-user-import',
  ]);
  // The six account actions keep their order before the user export and the two user imports.
  expect(JOB_ACTIONS.slice(-9).map(actionLabel)).toEqual([
    'Suspend users',
    'Reactivate users',
    'Move users',
    'Sign out users',
    'Require password change',
    'Reset password',
    'Export users',
    'Validate user import',
    'Import changes',
  ]);
  expect(actionLabel('export-users')).toBe('Export users');
  expect(actionLabel('validate-user-import')).toBe('Validate user import');
  // The row, page title and bell keep the contract label for both import actions.
  expect(actionLabel('apply-user-import')).toBe('Import changes');
  expect(actionLabel('wipe-user-data')).toBe('Wipe user data');
  expect(actionLabel('powerwash-devices')).toBe('Powerwash devices');
  expect(actionLabel('deprovision-devices')).toBe('Deprovision devices');
  // The two labels of state 26.
  expect(actionLabel('export-devices')).toBe('Export devices');
  expect(actionLabel('validate-device-import')).toBe('Validate device import');
  // The import job follows the validation job (G13 A).
  expect(actionLabel('apply-device-import')).toBe('Import changes');
});

it('import labels: names both import actions on the filter options and the chips', () => {
  expect(actionFilterLabel('apply-device-import')).toBe(
    'Import device changes',
  );
  expect(actionFilterLabel('apply-user-import')).toBe('Import user changes');
  expect(actionFilterLabel('validate-user-import')).toBe(
    'Validate user import',
  );
  expect(actionFilterLabel('export-users')).toBe('Export users');
  // The row, title, and bell keep the contract label.
  expect(actionLabel('apply-device-import')).toBe('Import changes');
  expect(actionLabel('apply-user-import')).toBe('Import changes');
  expect(
    jobFilterLabel({ field: 'action', values: ['apply-device-import'] }),
  ).toBe('Action: Import device changes');
  expect(
    jobFilterLabel({ field: 'action', values: ['apply-user-import'] }),
  ).toBe('Action: Import user changes');
  expect(
    jobFilterLabel({
      field: 'action',
      values: ['apply-device-import', 'apply-user-import'],
    }),
  ).toBe('Action: Import device changes, Import user changes');
});

it('shows a Powerwash job like a command job', () => {
  const job = summary({
    action: 'powerwash-devices',
    status: 'awaiting-devices',
    progress: {
      total: 4,
      succeeded: 0,
      failed: 1,
      unknown: 1,
      skipped: 0,
      expired: 0,
      cancelled: 0,
      pending: 2,
    },
  });
  expect(progressLines(job)).toEqual([
    '0 of 4 complete',
    '2 pending · 1 failed · 1 unknown',
  ]);
});

it('tones each status for its chip', () => {
  expect(statusTone('running')).toBe('info');
  expect(statusTone('held')).toBe('warning');
  expect(statusTone('needs-review')).toBe('warning');
  expect(statusTone('completed')).toBe('success');
  expect(statusTone('completed-with-errors')).toBe('error');
  expect(statusTone('failed')).toBe('error');
  expect(statusTone('queued')).toBe('neutral');
});

describe('jobFilterQuery', () => {
  const filters: JobFilter[] = [
    { field: 'jobId', value: 'UPD-014' },
    { field: 'status', values: ['running', 'needs-review'] },
    {
      field: 'action',
      values: ['update-device-annotations', 'refresh-inventory'],
    },
    { field: 'entityType', values: ['device'] },
    {
      field: 'requestedBy',
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      displayName: 'Maya Chen',
    },
    {
      field: 'createdAt',
      from: '2026-09-05T00:00:00.000Z',
      to: '2026-09-06T00:00:00.000Z',
      preset: 'last-7-days',
    },
    {
      field: 'finishedAt',
      from: '2026-09-05T12:00:00.000Z',
      to: null,
    },
  ];

  it('maps all seven filters and the cursor to the server query', () => {
    const params = new URLSearchParams(jobFilterQuery(filters, 'next-page'));
    expect(params.get('jobId')).toBe('UPD-014');
    expect(params.get('status')).toBe('running,needs-review');
    expect(params.get('action')).toBe(
      'update-device-annotations,refresh-inventory',
    );
    expect(params.get('entityType')).toBe('device');
    expect(params.get('requestedBy')).toBe(
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    );
    expect(params.get('createdFrom')).toBe('2026-09-05T00:00:00.000Z');
    expect(params.get('createdTo')).toBe('2026-09-06T00:00:00.000Z');
    expect(params.get('finishedFrom')).toBe('2026-09-05T12:00:00.000Z');
    expect(params.get('finishedTo')).toBeNull();
    expect(params.get('cursor')).toBe('next-page');
  });

  it('opens without a filter', () => {
    expect(jobFilterQuery([], null)).toBe('');
  });

  it('sends each chosen entity type', () => {
    const both = new URLSearchParams(
      jobFilterQuery(
        [{ field: 'entityType', values: ['device', 'user'] }],
        null,
      ),
    );
    expect(both.get('entityType')).toBe('device,user');
    const users = new URLSearchParams(
      jobFilterQuery([{ field: 'entityType', values: ['user'] }], null),
    );
    expect(users.get('entityType')).toBe('user');
  });
});

describe('jobFilterLabel', () => {
  it('names the entity type of the chip', () => {
    expect(jobFilterLabel({ field: 'entityType', values: ['device'] })).toBe(
      'Entity type: Device',
    );
    expect(jobFilterLabel({ field: 'entityType', values: ['user'] })).toBe(
      'Entity type: User',
    );
    expect(
      jobFilterLabel({ field: 'entityType', values: ['device', 'user'] }),
    ).toBe('Entity type: Device, User');
  });
  it('names the status list as the filtered frame does', () => {
    expect(
      jobFilterLabel({
        field: 'status',
        values: ['needs-review', 'completed-with-errors'],
      }),
    ).toBe('Status: Needs review, Completed with errors');
  });

  it('names the Last 7 days shortcut', () => {
    expect(
      jobFilterLabel({
        field: 'createdAt',
        from: '2026-09-05T00:00:00.000Z',
        to: '2026-09-06T00:00:00.000Z',
        preset: 'last-7-days',
      }),
    ).toBe('Created: Last 7 days');
  });

  it('names a job ID, actor, and action', () => {
    expect(jobFilterLabel({ field: 'jobId', value: 'UPD-006' })).toBe(
      'Job ID: UPD-006',
    );
    expect(
      jobFilterLabel({
        field: 'requestedBy',
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        displayName: 'Maya Chen',
      }),
    ).toBe('Requested by: Maya Chen');
    expect(
      jobFilterLabel({
        field: 'action',
        values: ['update-device-annotations'],
      }),
    ).toBe('Action: Update device annotations');
  });
});

it('accepts only the job display IDs of this slice', () => {
  expect(validJobId('UPD-014')).toBe(true);
  expect(validJobId('REF-004')).toBe(true);
  expect(validJobId('JOB-999')).toBe(false);
  expect(validJobId('UPD-14')).toBe(false);
});

describe('activity lines', () => {
  it('names the requester and the progress of a running job', () => {
    expect(runningLine(summary())).toBe('36 of 48 complete · Maya Chen');
  });

  it('reads the queued line of a device job that awaits its first batch', () => {
    // The server answers a pipeline job with a null start time as queued (design 10.3, SO-2 A).
    const pipeline = summary({
      status: 'queued',
      entityType: 'device',
      startedAt: null,
    });
    expect(waitingLine(pipeline)).toBe(
      'Queued — Will start automatically as soon as resources free up.',
    );
    // An import job is a pipeline job too (G15 A).
    const importJob = summary({
      action: 'apply-device-import',
      displayId: 'CHG-001',
      status: 'queued',
      entityType: 'device',
      startedAt: null,
    });
    expect(waitingLine(importJob)).toBe(
      'Queued — Will start automatically as soon as resources free up.',
    );
  });

  it('names the waiting dispatch of a queued user job', () => {
    expect(
      waitingLine(
        summary({
          action: 'set-attributes',
          entityType: 'user',
          status: 'queued',
        }),
      ),
    ).toBe('Queued · Waiting for dispatch');
  });

  it('reads an unknown outcome as needs review, never as success', () => {
    const line = recentLine(
      summary({
        status: 'needs-review',
        finishedAt: '2026-09-05T14:42:00Z',
        progress: {
          total: 6,
          succeeded: 4,
          failed: 1,
          unknown: 1,
          skipped: 0,
          expired: 0,
          cancelled: 0,
          pending: 0,
        },
      }),
    );
    expect(line).toBe('Needs review · 4 succeeded · 1 failed · 1 unknown');
    expect(line).not.toContain('Completed');
  });

  it('counts the devices read by a completed refresh', () => {
    expect(
      recentLine(
        summary({
          action: 'refresh-inventory',
          status: 'completed',
          progress: {
            total: null,
            succeeded: 7000,
            failed: 0,
            unknown: 0,
            skipped: 0,
            expired: 0,
            cancelled: 0,
            pending: null,
          },
        }),
      ),
    ).toBe('Completed · 7,000 devices read');
  });

  it('has a determinate share only when the job has a total', () => {
    expect(progressPercent(summary())).toBe(75);
    expect(
      progressPercent(
        summary({
          progress: {
            total: null,
            succeeded: 3200,
            failed: 0,
            unknown: 0,
            skipped: 0,
            expired: 0,
            cancelled: 0,
            pending: null,
          },
        }),
      ),
    ).toBeNull();
  });

  it('reads the export bar from its phase, not from the outcome counters', () => {
    expect(
      progressPercent(
        summary({
          action: 'export-devices',
          displayId: 'EXP-001',
          progress: {
            total: 48,
            succeeded: 0,
            failed: 0,
            unknown: 0,
            skipped: 0,
            expired: 0,
            cancelled: 0,
            pending: 16,
          },
          phase: { name: 'write-rows', done: 32, total: 48 },
        }),
      ),
    ).toBe(67);
    expect(
      progressPercent(
        summary({
          action: 'export-devices',
          displayId: 'EXP-001',
          progress: {
            total: 48,
            succeeded: 0,
            failed: 0,
            unknown: 0,
            skipped: 0,
            expired: 0,
            cancelled: 0,
            pending: 0,
          },
          phase: { name: 'prepare-download', done: 0, total: null },
        }),
      ),
    ).toBe(100);
  });
});

describe('a Recent row of a job with an error status', () => {
  const ended = (
    status: JobSummary['status'],
    counts: Partial<JobSummary['progress']>,
  ) =>
    summary({
      status,
      finishedAt: '2026-09-05T14:42:00Z',
      progress: {
        total: 48,
        succeeded: 0,
        failed: 0,
        unknown: 0,
        skipped: 0,
        expired: 0,
        cancelled: 0,
        pending: 0,
        ...counts,
      },
    });

  it.each([
    ['failed', { skipped: 3 }, '0 succeeded · 3 skipped'],
    ['failed', { cancelled: 2 }, '0 succeeded · 2 cancelled'],
    [
      'completed-with-errors',
      { skipped: 1200, cancelled: 1 },
      '0 succeeded · 1,200 skipped · 1 cancelled',
    ],
  ] as const)(
    'is neutral and drops the status word: %s %o',
    (status, counts, line) => {
      const job = ended(status, counts);
      expect(recentLine(job)).toBe(line);
      expect(recentTone(job)).toBe('neutral');
      // The status chip of the Jobs list and the job page stays.
      expect(statusTone(job.status)).toBe('error');
    },
  );

  it.each([
    ['failed', {}, 'Failed · 0 succeeded · Job failed'],
    [
      'failed',
      { failed: 1, skipped: 2 },
      'Failed · 0 succeeded · 1 failed · 2 skipped',
    ],
    [
      'failed',
      { unknown: 1, cancelled: 2 },
      'Failed · 0 succeeded · 1 unknown · 2 cancelled',
    ],
    [
      'failed',
      { expired: 1, skipped: 2 },
      'Failed · 0 succeeded · 2 skipped · 1 expired',
    ],
    [
      'completed-with-errors',
      { succeeded: 1, skipped: 2 },
      'Completed with errors · 1 succeeded · 2 skipped',
    ],
  ] as const)(
    'keeps the error tone and the status word: %s %o',
    (status, counts, line) => {
      const job = ended(status, counts);
      expect(recentLine(job)).toBe(line);
      expect(recentTone(job)).toBe('error');
    },
  );

  it('keeps the word and the tone of every other status', () => {
    const cancelled = ended('cancelled', { cancelled: 18 });
    expect(recentLine(cancelled)).toBe(
      'Cancelled · 0 succeeded · 18 cancelled',
    );
    expect(recentTone(cancelled)).toBe('neutral');
    expect(recentTone(ended('needs-review', { unknown: 1 }))).toBe('warning');
    expect(recentTone(ended('completed', { succeeded: 48 }))).toBe('success');
  });
});

describe('cancelled jobs', () => {
  it('renders the cancelled progress cells of state 07', () => {
    expect(
      progressLines(
        summary({
          displayId: 'UPD-001',
          status: 'cancelled',
          progress: {
            total: 48,
            succeeded: 38,
            failed: 1,
            unknown: 1,
            skipped: 0,
            expired: 0,
            cancelled: 8,
            pending: 0,
          },
        }),
      ),
    ).toEqual(['38 succeeded', '1 failed · 1 unknown · 8 cancelled']);

    expect(
      progressLines(
        summary({
          displayId: 'STS-001',
          action: 'disable-devices',
          status: 'cancelled',
          scope: { kind: 'devices', deviceCount: 18 },
          progress: {
            total: 18,
            succeeded: 0,
            failed: 0,
            unknown: 0,
            skipped: 0,
            expired: 0,
            cancelled: 18,
            pending: 0,
          },
        }),
      ),
    ).toEqual(['0 succeeded', '18 cancelled']);
  });

  it('lists a cancelled job with the finished jobs in Activity', () => {
    expect(
      recentLine(
        summary({
          status: 'cancelled',
          progress: {
            total: 48,
            succeeded: 38,
            failed: 1,
            unknown: 1,
            skipped: 0,
            expired: 0,
            cancelled: 8,
            pending: 0,
          },
        }),
      ),
    ).toBe('Cancelled · 38 succeeded · 1 failed · 1 unknown · 8 cancelled');
  });

  it('renders a cancelled refresh row', () => {
    // The one entry of the whole read is a cancelled entry (090).
    expect(
      progressLines(
        summary({
          displayId: 'REF-001',
          action: 'refresh-inventory',
          status: 'cancelled',
          scope: { kind: 'all-devices', deviceCount: null },
          progress: {
            total: null,
            succeeded: 600,
            failed: 0,
            unknown: 0,
            skipped: 0,
            expired: 0,
            cancelled: 1,
            pending: null,
          },
        }),
      ),
    ).toEqual(['600 devices read · none saved', 'Refresh cancelled']);
  });

  it('names a cancelled refresh of all users without the count of its one entry', () => {
    const refresh = summary({
      displayId: 'REF-003',
      action: 'refresh-inventory',
      entityType: 'user',
      status: 'cancelled',
      scope: { kind: 'all-devices', deviceCount: null },
      progress: {
        total: null,
        succeeded: 0,
        failed: 0,
        unknown: 0,
        skipped: 0,
        expired: 0,
        cancelled: 1,
        pending: null,
      },
    });
    expect(progressLines(refresh)).toEqual([
      '0 users read · none saved',
      'Refresh cancelled',
    ]);
    expect(recentLine(refresh)).toBe(
      'Cancelled · 0 users read · none saved · Refresh cancelled',
    );
  });

  it('keeps the built refresh row when the refresh saved its devices', () => {
    expect(
      progressLines(
        summary({
          displayId: 'REF-002',
          action: 'refresh-inventory',
          status: 'cancelled',
          scope: { kind: 'devices', deviceCount: 1000 },
          progress: {
            total: 1000,
            succeeded: 250,
            failed: 0,
            unknown: 0,
            skipped: 0,
            expired: 0,
            cancelled: 750,
            pending: 0,
          },
        }),
      ),
    ).toEqual(['250 devices read', '750 cancelled']);
  });

  it('keeps one device singular in the saved-none line', () => {
    expect(
      progressLines(
        summary({
          displayId: 'REF-005',
          action: 'refresh-inventory',
          status: 'cancelled',
          scope: { kind: 'all-devices', deviceCount: null },
          progress: {
            total: null,
            succeeded: 1,
            failed: 0,
            unknown: 0,
            skipped: 0,
            expired: 0,
            cancelled: 0,
            pending: null,
          },
        }),
      ),
    ).toEqual(['1 device read · none saved', 'Refresh cancelled']);
  });
});

describe('progressLines of a validation job', () => {
  const imp = (overrides: Partial<JobSummary> = {}) =>
    summary({
      action: 'validate-device-import',
      displayId: 'IMP-002',
      scope: { kind: 'rows', deviceCount: 48 },
      importSummary: {
        mode: 'sync-changes',
        planState: null,
        proposed: 0,
        rejected: 0,
        refusal: null,
      },
      ...overrides,
    });

  it('names the refresh phase of a running validation', () => {
    expect(
      progressLines(imp({ phase: { name: 'refresh', done: 4, total: 12 } })),
    ).toEqual(['4 of 12 stale devices read', 'Refresh stale devices']);
  });

  it('names the compare phase with its checked rows', () => {
    expect(
      progressLines(imp({ phase: { name: 'compare', done: 6, total: 30 } })),
    ).toEqual(['6 of 30 rows checked', 'Compare']);
  });

  it('counts the rows of a header check that has not finished', () => {
    expect(
      progressLines(
        imp({ phase: { name: 'header-check', done: 0, total: null } }),
      ),
    ).toEqual(['48 rows read', 'Header check']);
  });

  it('names the refusal of a failed validation', () => {
    expect(
      progressLines(
        imp({
          status: 'failed',
          scope: { kind: 'rows', deviceCount: 0 },
          importSummary: {
            mode: 'sync-changes',
            planState: null,
            proposed: 0,
            rejected: 0,
            refusal: 'header-refused',
          },
        }),
      ),
    ).toEqual(['0 rows checked', 'Header check failed']);
  });

  it('csv-bounds: names the refusal of a long record', () => {
    expect(
      progressLines(
        imp({
          status: 'failed',
          scope: { kind: 'rows', deviceCount: 0 },
          importSummary: {
            mode: 'sync-changes',
            planState: null,
            proposed: 0,
            rejected: 0,
            refusal: 'record-too-long',
          },
        }),
      ),
    ).toEqual(['0 rows checked', 'A row is too long']);
  });

  it('csv-bounds: names the long-record refusal of a failed user validation', () => {
    const refused = {
      status: 'failed' as const,
      scope: { kind: 'rows' as const, deviceCount: 0 },
      progress: {
        total: 0,
        succeeded: 0,
        failed: 0,
        unknown: 0,
        skipped: 0,
        expired: 0,
        cancelled: 0,
        pending: 0,
      },
      importSummary: {
        mode: 'sync-changes' as const,
        planState: null,
        proposed: 0,
        rejected: 0,
        refusal: 'record-too-long',
      },
    };
    expect(progressLines(imp(refused))).toEqual([
      '0 rows checked',
      'A row is too long',
    ]);
    expect(
      progressLines(
        summary({
          ...refused,
          action: 'validate-user-import',
          entityType: 'user',
        }),
      ),
    ).toEqual(['0 rows checked', 'A row is too long']);
  });

  it('counts the refresh reads of a cancelled validation and states that no report exists', () => {
    expect(
      progressLines(
        imp({
          status: 'cancelled',
          phase: { name: 'refresh', done: 4, total: 12 },
        }),
      ),
    ).toEqual(['4 of 12 stale devices read', 'No report']);
  });

  it('names the open plan of a validated import before Execute', () => {
    expect(
      progressLines(
        imp({
          status: 'completed',
          importSummary: {
            mode: 'sync-changes',
            planState: 'open',
            proposed: 12,
            rejected: 0,
            refusal: null,
          },
        }),
      ),
    ).toEqual(['48 rows checked', 'Plan open']);
  });

  it('names the executed, cancelled, and expired plans', () => {
    const withPlan = (planState: 'executed' | 'cancelled' | 'expired') =>
      imp({
        status: 'completed',
        importSummary: {
          mode: 'sync-changes',
          planState,
          proposed: 12,
          rejected: 0,
          refusal: null,
        },
      });
    expect(progressLines(withPlan('executed'))[1]).toBe('Plan executed');
    expect(progressLines(withPlan('cancelled'))[1]).toBe('Plan cancelled');
    expect(progressLines(withPlan('expired'))[1]).toBe('Plan expired');
  });

  it('counts the rejected rows of a file with no change', () => {
    expect(
      progressLines(
        imp({
          status: 'completed',
          scope: { kind: 'rows', deviceCount: 6 },
          importSummary: {
            mode: 'sync-changes',
            planState: null,
            proposed: 0,
            rejected: 4,
            refusal: null,
          },
        }),
      ),
    ).toEqual(['6 rows checked', '4 rejected · no changes']);
  });

  it('shows the stored short reason of a refusal that is not a code', () => {
    expect(
      progressLines(
        imp({
          status: 'failed',
          scope: { kind: 'rows', deviceCount: 0 },
          importSummary: {
            mode: 'sync-changes',
            planState: null,
            proposed: 0,
            rejected: 0,
            refusal: 'Checksum column missing',
          },
        }),
      ),
    ).toEqual(['0 rows checked', 'Checksum column missing']);
  });

  it('states that a finished validation needs no update', () => {
    expect(
      progressLines(
        imp({
          status: 'completed',
          importSummary: {
            mode: 'sync-all-rows',
            planState: null,
            proposed: 0,
            rejected: 0,
            refusal: null,
          },
        }),
      ),
    ).toEqual(['48 rows checked', 'No update needed']);
  });

  it('names the short refusal of a Drive source', () => {
    for (const [refusal, label] of [
      ['drive-file-unavailable', 'Drive file unavailable'],
      ['drive-source-unavailable', 'Drive file unavailable'],
      ['source-too-large', 'File too large'],
      ['rows-too-large', 'Rows too large'],
    ] as const) {
      expect(
        progressLines(
          imp({
            status: 'failed',
            importSummary: {
              mode: 'sync-changes',
              planState: null,
              proposed: 0,
              rejected: 0,
              refusal,
            },
          }),
        ),
      ).toEqual(['48 rows checked', label]);
    }
  });
});

describe('user import progress', () => {
  const zeros = {
    total: 0,
    succeeded: 0,
    failed: 0,
    unknown: 0,
    skipped: 0,
    expired: 0,
    cancelled: 0,
    pending: 0,
  };
  const baseSummary: JobImportSummary = {
    mode: 'sync-changes',
    planState: null,
    proposed: 0,
    rejected: 0,
    refusal: null,
  };
  const userImp = (overrides: Partial<JobSummary> = {}): JobSummary =>
    jobSummarySchema.parse(
      summary({
        action: 'validate-user-import',
        displayId: 'IMP-001',
        entityType: 'user',
        scope: { kind: 'rows', deviceCount: 3 },
        progress: {
          ...zeros,
          total: 21,
          succeeded: 20,
          failed: 1,
          pending: 0,
        },
        importSummary: baseSummary,
        ...overrides,
      }),
    );
  const failed = (
    refusal: string | null,
    failure: JobFailure | null = null,
    importSummary: JobImportSummary | null = {
      ...baseSummary,
      refusal,
    },
  ): JobSummary =>
    userImp({
      status: 'failed',
      scope: { kind: 'rows', deviceCount: 0 },
      progress: zeros,
      failure,
      importSummary,
    });
  const userChange = (overrides: Partial<JobSummary> = {}): JobSummary =>
    jobSummarySchema.parse(
      summary({
        action: 'apply-user-import',
        displayId: 'CHG-001',
        entityType: 'user',
        scope: { kind: 'devices', deviceCount: 20 },
        progress: {
          ...zeros,
          total: 20,
          succeeded: 8,
          failed: 2,
          pending: 10,
        },
        ...overrides,
      }),
    );

  it('import progress: waits in accepted, queued, and held states', () => {
    expect(userImportProgress(userImp({ status: 'accepted' }))).toEqual([
      'Not started',
      'Waiting to start',
    ]);
    expect(userImportProgress(userImp({ status: 'queued' }))).toEqual([
      'Not started',
      'Waiting to start',
    ]);
    expect(userImportProgress(userImp({ status: 'held' }))).toEqual([
      'Not started',
      'Waiting for Google',
    ]);
  });

  it('import progress: names stale users and compare rows in running states', () => {
    expect(progressLines(userImp({ status: 'running', phase: null }))).toEqual([
      'In progress',
      'Header check',
    ]);
    expect(
      progressLines(
        userImp({
          status: 'running',
          phase: { name: 'header-check', done: 0, total: null },
        }),
      ),
    ).toEqual(['In progress', 'Header check']);
    expect(
      progressLines(
        userImp({
          status: 'running',
          phase: { name: 'refresh', done: 8, total: 12 },
        }),
      ),
    ).toEqual(['8 of 12 stale users read', 'Refresh stale users']);
    expect(
      progressLines(
        userImp({
          status: 'running',
          phase: { name: 'refresh', done: 8, total: null },
        }),
      ),
    ).toEqual(['In progress', 'Refresh stale users']);
    expect(
      progressLines(
        userImp({
          status: 'running',
          phase: { name: 'compare', done: 6, total: 30 },
        }),
      ),
    ).toEqual(['6 of 30 rows checked', 'Compare']);
    expect(
      progressLines(
        userImp({
          status: 'running',
          phase: { name: 'compare', done: 6, total: null },
        }),
      ),
    ).toEqual(['In progress', 'Compare']);
    expect(
      progressLines(
        userImp({
          status: 'running',
          phase: { name: 'report', done: 1, total: 1 },
        }),
      ),
    ).toEqual(['21 rows checked', 'Report']);
    // One stale user reads with a singular noun.
    expect(
      progressLines(
        userImp({
          status: 'running',
          phase: { name: 'refresh', done: 1, total: 1 },
        }),
      ),
    ).toEqual(['1 of 1 stale user read', 'Refresh stale users']);
  });

  it('import progress: ends with each plan state and the rejected-only line', () => {
    for (const [planState, label] of [
      ['open', 'Plan open'],
      ['executed', 'Plan executed'],
      ['cancelled', 'Plan cancelled'],
      ['expired', 'Plan expired'],
    ] as const) {
      expect(
        progressLines(
          userImp({
            status: 'completed',
            importSummary: { ...baseSummary, planState, proposed: 12 },
          }),
        ),
      ).toEqual(['21 rows checked', label]);
    }
    expect(
      progressLines(
        userImp({
          status: 'completed',
          importSummary: { ...baseSummary, proposed: 0, rejected: 4 },
        }),
      ),
    ).toEqual(['21 rows checked', '4 rejected · no changes']);
    expect(progressLines(userImp({ status: 'completed' }))).toEqual([
      '21 rows checked',
      'No update needed',
    ]);
  });

  it('import progress: names each refusal as a short label and never a raw code', () => {
    const refusals = [
      ['unreadable-file', 'File is not UTF-8'],
      ['ragged-record', 'A row has too many columns'],
      ['unterminated-quote', 'An open quote'],
      ['malformed-quote', 'A misplaced quote'],
      ['cell-too-long', 'A cell is too long'],
      ['record-too-long', 'A row is too long'],
      ['too-many-rows', 'Too many rows'],
      ['header-refused', 'Header check failed'],
      ['drive-file-unavailable', 'Drive file unavailable'],
      ['drive-source-unavailable', 'Drive file unavailable'],
      ['source-too-large', 'File too large'],
      ['rows-too-large', 'Rows too large'],
      ['source-expired', 'File no longer available'],
    ] as const;
    for (const [code, label] of refusals) {
      const lines = progressLines(failed(code));
      expect(lines).toEqual(['0 rows checked', label]);
      expect(lines.join(' ')).not.toContain(code);
    }
    // An unknown code or a stored sentence reads Validation failed and never leaks it.
    for (const raw of [
      'not-a-real-code',
      'Checksum column missing',
      'constructor',
    ]) {
      const lines = progressLines(failed(raw));
      expect(lines).toEqual(['0 rows checked', 'Validation failed']);
      expect(lines.join(' ')).not.toContain(raw);
    }
    expect(recentLine(failed('constructor'))).toBe(
      'Failed · 0 rows checked · Validation failed',
    );
  });

  it('import progress: shows the failure label without a refusal code, else Validation failed', () => {
    expect(progressLines(failed(null, 'storage-unavailable'))).toEqual([
      '0 rows checked',
      'Storage unavailable',
    ]);
    expect(progressLines(failed(null, 'inventory-unavailable'))).toEqual([
      '0 rows checked',
      'Inventory unavailable',
    ]);
    expect(progressLines(failed(null, 'permission-changed'))).toEqual([
      '0 rows checked',
      'Permission changed',
    ]);
    expect(progressLines(failed(null, 'connection-changed'))).toEqual([
      '0 rows checked',
      'Connection changed',
    ]);
    expect(progressLines(failed(null, 'drive-unavailable'))).toEqual([
      '0 rows checked',
      'Drive unavailable',
    ]);
    expect(progressLines(failed(null, null, null))).toEqual([
      '0 rows checked',
      'Validation failed',
    ]);
    // Export-only copy and codes without a built short label read Validation failed.
    for (const failure of [
      'not-found',
      'interrupted',
      'export-too-large',
      'sheet-write-failed',
    ] as const) {
      expect(progressLines(failed(null, failure))).toEqual([
        '0 rows checked',
        'Validation failed',
      ]);
      expect(recentLine(failed(null, failure))).toBe(
        'Failed · 0 rows checked · Validation failed',
      );
    }
    expect(progressLines(failed(null, 'interrupted')).join(' ')).not.toContain(
      'export',
    );
    expect(
      progressLines(failed(null, 'export-too-large')).join(' '),
    ).not.toContain('Export');
  });

  it('import progress: keeps the base device labels and fallback for a device validation', () => {
    for (const [refusal, expected] of [
      ['source-expired', 'source-expired'],
      ['constructor', 'constructor'],
      ['unreadable-file', 'File is not UTF-8'],
    ] as const) {
      const device = jobSummarySchema.parse(
        summary({
          action: 'validate-device-import',
          displayId: 'IMP-001',
          entityType: 'device',
          status: 'failed',
          scope: { kind: 'rows', deviceCount: 0 },
          progress: zeros,
          importSummary: { ...baseSummary, refusal },
        }),
      );
      expect(progressLines(device)).toEqual(['0 rows checked', expected]);
      expect(recentLine(device)).toBe(`Failed · 0 rows checked · ${expected}`);
      expect(recentLine(device)).not.toContain('function');
    }
  });

  it('import progress: cancels with stale users read or checked rows and No report', () => {
    expect(
      progressLines(
        userImp({
          status: 'cancelled',
          phase: { name: 'refresh', done: 4, total: 12 },
          progress: {
            ...zeros,
            total: 12,
            succeeded: 4,
            cancelled: 8,
            pending: 0,
          },
        }),
      ),
    ).toEqual(['4 of 12 stale users read', 'No report']);
    expect(
      progressLines(
        userImp({
          status: 'cancelled',
          phase: { name: 'compare', done: 3, total: 4 },
          progress: {
            ...zeros,
            total: 4,
            succeeded: 3,
            failed: 1,
            pending: 0,
          },
        }),
      ),
    ).toEqual(['4 rows checked', 'No report']);
  });

  it('import progress: keeps the built update counts for a CHG', () => {
    expect(
      progressLines(userChange({ status: 'running', phase: null })),
    ).toEqual(['8 of 20 complete', '10 pending · 2 failed']);
    // A completed job confirms only when every update succeeded.
    expect(
      progressLines(
        userChange({
          status: 'completed',
          progress: {
            ...zeros,
            total: 20,
            succeeded: 20,
            pending: 0,
          },
        }),
      ),
    ).toEqual(['20 of 20 complete', 'All updates confirmed']);
    // A job with an unknown result needs review and keeps its counts apart.
    expect(
      progressLines(
        userChange({
          status: 'needs-review',
          progress: {
            ...zeros,
            total: 8,
            succeeded: 4,
            failed: 1,
            unknown: 1,
            skipped: 1,
            cancelled: 1,
            pending: 0,
          },
        }),
      ),
    ).toEqual([
      '4 succeeded',
      '1 failed · 1 unknown · 1 skipped · 1 cancelled',
    ]);
  });

  it('import progress: the action decides between a device and a user validation of one prefix', () => {
    const device = jobSummarySchema.parse(
      summary({
        action: 'validate-device-import',
        displayId: 'IMP-001',
        entityType: 'device',
        status: 'running',
        scope: { kind: 'rows', deviceCount: 48 },
        phase: null,
        importSummary: baseSummary,
      }),
    );
    expect(progressLines(device)).toEqual(['48 rows read', 'Header check']);
    expect(
      progressLines(userImp({ displayId: 'IMP-001', status: 'running' })),
    ).toEqual(['In progress', 'Header check']);
  });

  it('import progress: keeps device and user import jobs of one requester on their own lines', () => {
    const requester = summary().requestedBy;
    const deviceValidation = jobSummarySchema.parse(
      summary({
        action: 'validate-device-import',
        displayId: 'IMP-002',
        entityType: 'device',
        status: 'failed',
        requestedBy: requester,
        scope: { kind: 'rows', deviceCount: 48 },
        progress: zeros,
        importSummary: { ...baseSummary, refusal: 'source-expired' },
      }),
    );
    const userValidation = userImp({
      displayId: 'IMP-003',
      status: 'failed',
      requestedBy: requester,
      scope: { kind: 'rows', deviceCount: 0 },
      progress: zeros,
      importSummary: { ...baseSummary, refusal: 'source-expired' },
    });
    expect(progressLines(deviceValidation)).toEqual([
      '48 rows checked',
      'source-expired',
    ]);
    expect(progressLines(userValidation)).toEqual([
      '0 rows checked',
      'File no longer available',
    ]);
    expect(recentLine(deviceValidation)).toBe(
      'Failed · 48 rows checked · source-expired',
    );
    expect(recentLine(userValidation)).toBe(
      'Failed · 0 rows checked · File no longer available',
    );

    const deviceChange = jobSummarySchema.parse(
      summary({
        action: 'apply-device-import',
        displayId: 'CHG-002',
        entityType: 'device',
        status: 'running',
        requestedBy: requester,
        scope: { kind: 'devices', deviceCount: 48 },
        progress: {
          ...zeros,
          total: 48,
          succeeded: 8,
          pending: 40,
        },
      }),
    );
    const userChangeJob = userChange({ requestedBy: requester });
    expect(progressLines(deviceChange)).toEqual([
      '8 of 48 complete',
      '40 pending',
    ]);
    expect(progressLines(userChangeJob)).toEqual([
      '8 of 20 complete',
      '10 pending · 2 failed',
    ]);
  });
});

describe('scopeLabel of a category and a value job', () => {
  it('names the category of a category job (S2 sign-off)', () => {
    const cat = summary({
      displayId: 'CAT-014',
      action: 'edit-category',
      entityType: 'user',
      scope: { kind: 'devices', deviceCount: 1 },
      category: { scopeName: 'School Devices' },
    });
    expect(scopeLabel(cat)).toBe('School Devices');
  });

  it('keeps the user count of a value job (UM state 10)', () => {
    const value = summary({
      displayId: 'UAT-003',
      action: 'set-attributes',
      entityType: 'user',
      scope: { kind: 'devices', deviceCount: 18 },
    });
    expect(scopeLabel(value)).toBe('18 users');
    expect(
      scopeLabel({ ...value, scope: { kind: 'devices', deviceCount: 1 } }),
    ).toBe('1 user');
  });
});

/**
 * The Progress cell of a validation and an export names the count beside its noun. One row and
 * one stale device take the singular, and an "X of Y" line picks the noun from the total.
 */
describe('singular progress nouns', () => {
  const imp = (overrides: Partial<JobSummary> = {}) =>
    summary({
      action: 'validate-device-import',
      displayId: 'IMP-002',
      scope: { kind: 'rows', deviceCount: 1 },
      importSummary: {
        mode: 'sync-changes',
        planState: null,
        proposed: 0,
        rejected: 0,
        refusal: null,
      },
      ...overrides,
    });

  it('names one stale device read and one checked row', () => {
    expect(
      progressLines(imp({ phase: { name: 'refresh', done: 1, total: 1 } })),
    ).toEqual(['1 of 1 stale device read', 'Refresh stale devices']);
    expect(
      progressLines(imp({ phase: { name: 'compare', done: 1, total: 1 } })),
    ).toEqual(['1 of 1 row checked', 'Compare']);
    expect(
      progressLines(
        imp({
          status: 'cancelled',
          phase: { name: 'refresh', done: 1, total: 1 },
        }),
      ),
    ).toEqual(['1 of 1 stale device read', 'No report']);
  });

  it('keeps the plural noun for two stale devices and two checked rows', () => {
    const two = { kind: 'rows', deviceCount: 2 } as const;
    expect(
      progressLines(
        imp({ scope: two, phase: { name: 'refresh', done: 2, total: 2 } }),
      ),
    ).toEqual(['2 of 2 stale devices read', 'Refresh stale devices']);
    expect(
      progressLines(
        imp({ scope: two, phase: { name: 'compare', done: 2, total: 2 } }),
      ),
    ).toEqual(['2 of 2 rows checked', 'Compare']);
  });

  it('names one row in the report, read, refusal, and plan lines', () => {
    expect(
      progressLines(imp({ phase: { name: 'report', done: 1, total: 1 } })),
    ).toEqual(['1 row checked', 'Report']);
    expect(
      progressLines(
        imp({ phase: { name: 'header-check', done: 0, total: null } }),
      ),
    ).toEqual(['1 row read', 'Header check']);
    expect(
      progressLines(
        imp({
          status: 'cancelled',
          phase: { name: 'header-check', done: 0, total: null },
        }),
      ),
    ).toEqual(['1 row read', 'No report']);
    expect(
      progressLines(
        imp({
          status: 'failed',
          importSummary: {
            mode: 'sync-changes',
            planState: null,
            proposed: 0,
            rejected: 0,
            refusal: 'header-refused',
          },
        }),
      ),
    ).toEqual(['1 row checked', 'Header check failed']);
    expect(progressLines(imp({ status: 'completed' }))).toEqual([
      '1 row checked',
      'No update needed',
    ]);
  });

  it('keeps the plural noun for two rows checked and read', () => {
    const two = { kind: 'rows', deviceCount: 2 } as const;
    expect(
      progressLines(
        imp({ scope: two, phase: { name: 'report', done: 2, total: 2 } }),
      ),
    ).toEqual(['2 rows checked', 'Report']);
    expect(
      progressLines(
        imp({
          scope: two,
          phase: { name: 'header-check', done: 0, total: null },
        }),
      ),
    ).toEqual(['2 rows read', 'Header check']);
    expect(progressLines(imp({ scope: two, status: 'completed' }))).toEqual([
      '2 rows checked',
      'No update needed',
    ]);
  });

  it('names one written row of an export', () => {
    const one = { kind: 'devices', deviceCount: 1 } as const;
    const base = {
      action: 'export-devices' as const,
      displayId: 'EXP-001',
      scope: one,
      exportSummary: { purpose: 'edit' as const },
    };
    expect(
      progressLines(
        summary({
          ...base,
          status: 'running',
          progress: {
            total: 1,
            succeeded: 0,
            failed: 0,
            unknown: 0,
            skipped: 0,
            expired: 0,
            cancelled: 0,
            pending: 1,
          },
          phase: { name: 'write-rows', done: 1, total: 1 },
        }),
      ),
    ).toEqual(['1 of 1 row written', 'Writing rows']);
    expect(
      progressLines(
        summary({
          ...base,
          status: 'completed',
          progress: {
            total: 1,
            succeeded: 1,
            failed: 0,
            unknown: 0,
            skipped: 0,
            expired: 0,
            cancelled: 0,
            pending: 0,
          },
        }),
      ),
    ).toEqual(['1 row written', 'Edit file ready']);
  });

  it('picks the written noun from the export total', () => {
    expect(
      progressLines(
        summary({
          action: 'export-devices',
          displayId: 'EXP-001',
          status: 'running',
          scope: { kind: 'devices', deviceCount: 2 },
          exportSummary: { purpose: 'edit' },
          progress: {
            total: 2,
            succeeded: 0,
            failed: 0,
            unknown: 0,
            skipped: 0,
            expired: 0,
            cancelled: 0,
            pending: 2,
          },
          phase: { name: 'write-rows', done: 1, total: 2 },
        }),
      ),
    ).toEqual(['1 of 2 rows written', 'Writing rows']);
  });
});
