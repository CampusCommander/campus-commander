import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { jobDetailSchema, type JobDetail } from '@campus/application-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthStore } from '../auth.store';
import { ConnectionStore } from '../google-connection/connection.store';
import { UserExportDialog } from './user-export-dialog';
import { UserExportStore } from './user-export.store';
import { UsersStore } from './users.store';
import type { UserAttributeColumn } from './user-fields';

const PERSON = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TAB = '6f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10';
const JOB = '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10';
const IMPORT_ACTIONS = [
  'users:read',
  'users:write',
  'users:bulk-actions',
] as const;

Blob.prototype.arrayBuffer = function arrayBuffer(this: Blob) {
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(this);
  });
};

const grade: UserAttributeColumn = {
  id: 'attr:Student.grade_level',
  schemaName: 'Student',
  fieldName: 'grade_level',
  schemaDisplayName: 'Student information',
  label: 'Grade level',
  field: {
    fieldId: 'Student.grade_level',
    fieldName: 'grade_level',
    displayName: 'Grade level',
    fieldType: 'STRING',
    multiValued: false,
    indexed: true,
    readAccessType: 'ALL_DOMAIN_USERS',
    numericIndexingSpec: null,
    holders: 1,
  },
};

function detail(overrides: Partial<JobDetail> = {}): JobDetail {
  const base = jobDetailSchema.parse({
    jobId: JOB,
    displayId: 'EXP-001',
    revision: 3,
    action: 'export-users',
    status: 'completed',
    entityType: 'user',
    scope: { kind: 'rows', deviceCount: 48 },
    requestedBy: { id: PERSON, displayName: 'Ada Admin' },
    createdAt: '2026-12-24T12:00:00.000Z',
    startedAt: '2026-12-24T12:00:01.000Z',
    finishedAt: '2026-12-24T12:00:05.000Z',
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
    cancelRequest: null,
    failure: null,
    confirmedBy: null,
    previewDisplayId: null,
    changes: null,
    commandType: null,
    statusAction: null,
    deprovisionReason: null,
    targetOrgUnitPaths: [],
    canCancel: false,
    correlationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    latestActivity: {
      at: '2026-12-24T12:00:05.000Z',
      failed: { count: 0, operations: [] },
      unknown: { count: 0, operations: [] },
    },
    phase: null,
    exportSummary: { purpose: 'edit' },
    importSummary: null,
    exportFile: {
      name: 'users-for-editing-EXP-001.csv',
      format: 'csv',
      sizeBytes: 11400,
      rows: 48,
      columns: 21,
      expiresAt: null,
      sheetUrl: null,
      canDownload: true,
    },
    importSource: null,
    plan: null,
    importDisplayId: null,
    planJobs: null,
    executionCounts: null,
  });
  return { ...base, ...overrides };
}

const importPlan = (
  state: 'open' | 'executed' | 'cancelled' | 'expired' = 'open',
  expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString(),
) => ({
  planId: '11111111-1111-4111-8111-111111111111',
  revision: 1,
  state,
  expiresAt,
  changedBy: null,
  changedAt: null,
});

function importDetail(overrides: Partial<JobDetail> = {}): JobDetail {
  return detail({
    displayId: 'IMP-001',
    action: 'validate-user-import',
    entityType: 'user',
    exportFile: null,
    exportSummary: null,
    importSummary: {
      mode: 'sync-changes',
      planState: 'open',
      proposed: 1,
      rejected: 0,
      refusal: null,
    },
    importSource: {
      name: 'users.csv',
      sourceType: 'csv',
      sizeBytes: 120,
      rowsRead: 10,
      candidateRows: 10,
      tabTitle: null,
      refusalText: null,
    },
    plan: importPlan(),
    planJobs: null,
    executionCounts: null,
    ...overrides,
  });
}

const importReport = (
  view: string,
  overrides: Record<string, unknown> = {},
) => ({
  jobId: JOB,
  displayId: 'IMP-001',
  view,
  page: 0,
  pageCount: 1,
  total: view === 'proposed' ? 1 : 0,
  rows:
    view === 'proposed'
      ? [
          {
            row: 2,
            userId: 'u-1',
            userName: 'Aaron Whitfield',
            primaryEmail: 'aaron@example.org',
            googleRole: null,
            changes: [
              { type: 'status', currentValue: 'active', newValue: 'suspended' },
            ],
            reasons: [],
            warnings: [],
            notRun: null,
          },
        ]
      : [],
  counts: {
    rows: 10,
    unchanged: 9,
    noChangeNeeded: 0,
    proposed: 1,
    rejected: 0,
  },
  refresh: { staleUsersRead: 0, oldestObservedAt: null },
  summary: {
    changes: 1,
    attributeChanges: 0,
    attributeUsers: 0,
    moves: 0,
    reactivations: 0,
    suspensions: 1,
    googleAdministrators: 0,
    suspendedAdministrators: 0,
    suspendedNames: ['Aaron Whitfield'],
  },
  plan: importPlan(),
  ...overrides,
});

function setup(
  options: {
    count?: number;
    actions?: readonly string[];
    details?: Record<string, JobDetail>;
    submit?: (body: unknown) => Promise<Response> | Response;
    importDetail?: JobDetail;
    importReport?: (view: string, page: number) => unknown | Response;
    importResults?: (view: string) => unknown;
    importCancel?: () => Response;
    importExecute?: () => Response;
    importRevalidate?: () => Response;
    respond?: (
      path: string,
      body?: unknown,
    ) => Response | Promise<Response> | undefined;
  } = {},
) {
  const actions = options.actions ?? [
    'users:read',
    'users:bulk-actions',
    'users:export',
  ];
  const session = signal({
    identity: {
      id: PERSON,
      displayName: 'Ada Admin',
      permissionVersion: 1,
      grants: actions.map((action) => ({
        action,
        scope: { kind: 'platform' as const },
      })),
      assetCoverage: actions.map((action) => ({
        action,
        coverage: 'all' as const,
      })),
    },
    csrfToken: 'a'.repeat(64),
  });
  const metadata = signal({ phase: 3 });
  const interrupted = signal(false);
  const request = vi.fn(async (path: string, body?: unknown) => {
    if (options.respond) {
      const answer = options.respond(path, body);
      if (answer) return await answer;
    }
    if (path === '/api/users/exports') {
      if (options.submit) return options.submit(body);
      const purpose = (body as { purpose: string }).purpose;
      return Response.json(
        {
          jobId: JOB,
          displayId: purpose === 'report' ? 'EXP-002' : 'EXP-001',
          status: 'accepted',
          rows: 48,
          omittedCount: purpose === 'report' ? 0 : 2,
        },
        { status: 201 },
      );
    }
    if (path.startsWith('/api/users/imports?')) {
      const url = new URL(path, 'http://x');
      return Response.json(
        {
          jobId: JOB,
          displayId: 'IMP-001',
          status: 'accepted',
          mode: url.searchParams.get('mode') ?? 'sync-changes',
          name: url.searchParams.get('name') ?? 'users.csv',
          sizeBytes: 120,
        },
        { status: 201 },
      );
    }
    if (path.startsWith('/api/users/imports/IMP-001/report')) {
      const url = new URL(path, 'http://x');
      const view = url.searchParams.get('view') ?? 'proposed';
      const page = Number(url.searchParams.get('page') ?? '0');
      const answer = options.importReport?.(view, page) ?? importReport(view);
      if (answer instanceof Response) return answer;
      return Response.json(answer);
    }
    if (path === '/api/users/imports/IMP-001/cancel') {
      if (options.importCancel) return options.importCancel();
      return Response.json({ plan: { ...importPlan(), state: 'cancelled' } });
    }
    if (path === '/api/users/imports/IMP-001/revalidate') {
      if (options.importRevalidate) return options.importRevalidate();
      return Response.json(
        {
          jobId: JOB,
          displayId: 'IMP-001',
          status: 'accepted',
          mode: 'sync-changes',
          name: 'users.csv',
          sizeBytes: 120,
        },
        { status: 201 },
      );
    }
    if (path === '/api/users/imports/IMP-001/execute') {
      if (options.importExecute) return options.importExecute();
      return Response.json({
        plan: { ...importPlan(), state: 'executed' },
        receipt: {
          jobId: '22222222-2222-4222-8222-222222222222',
          displayId: 'CHG-001',
          action: 'apply-user-import',
          status: 'accepted',
          userCount: 1,
        },
        notRunCount: 0,
      });
    }
    if (path === '/api/jobs/IMP-001')
      return Response.json(options.importDetail ?? importDetail());
    if (path.startsWith('/api/jobs/CHG-001/user-import-rows')) {
      const view =
        new URL(path, 'http://x').searchParams.get('view') === 'failed'
          ? 'failed'
          : 'all';
      return Response.json(
        options.importResults?.(view) ?? {
          view,
          page: 0,
          pageCount: 1,
          total: 1,
          rows: [
            {
              row: 2,
              userId: 'u-1',
              userName: 'Aaron Whitfield',
              primaryEmail: 'aaron@example.org',
              outcome: 'succeeded',
              failureText: null,
              changes: [
                {
                  type: 'status',
                  currentValue: 'active',
                  newValue: 'suspended',
                },
              ],
            },
          ],
          totals: {
            users: {
              all: 1,
              succeeded: 1,
              failed: 0,
              unknown: 0,
              skipped: 0,
              cancelled: 0,
              pending: 0,
            },
            changes: {
              all: 1,
              succeeded: 1,
              failed: 0,
              unknown: 0,
              skipped: 0,
              cancelled: 0,
              pending: 0,
            },
          },
        },
      );
    }
    if (path.startsWith('/api/jobs/')) {
      const id = path.split('/').at(-1)!;
      const purpose = id === 'EXP-002' ? 'report' : 'edit';
      const name =
        purpose === 'report'
          ? `user-report-${id}.csv`
          : `users-for-editing-${id}.csv`;
      return Response.json(
        options.details?.[id] ??
          detail({
            displayId: id,
            exportSummary: { purpose },
            exportFile: {
              name,
              format: 'csv',
              sizeBytes: 5900,
              rows: 48,
              columns: purpose === 'report' ? 8 : 21,
              expiresAt: null,
              sheetUrl: null,
              canDownload: true,
            },
          }),
      );
    }
    return Response.json({}, { status: 404 });
  });
  const selectedCount = signal(options.count ?? 48);
  const revision = signal(0);
  const users = {
    sync: signal({ customerId: 'C0123', generation: 1 }),
    offline: signal(false),
    view: signal({
      predicates: [],
      sort: { field: 'fullName' as const, direction: 'asc' as const },
      selection: null,
    }),
    attributes: signal([grade]),
    categories: signal(null),
    selectedCount,
    selection: { revision },
    selectionTab: TAB,
  };
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    imports: [UserExportDialog],
    providers: [
      provideRouter([]),
      { provide: UsersStore, useValue: users },
      {
        provide: AuthStore,
        useValue: { session, metadata, interrupted, request },
      },
      {
        provide: ConnectionStore,
        useValue: {
          connection: signal({ customerId: 'C0123', generation: 1 }),
        },
      },
    ],
  });
  const fixture = TestBed.createComponent(UserExportDialog);
  fixture.componentRef.setInput('tabId', TAB);
  fixture.componentRef.setInput('sort', {
    field: 'fullName',
    direction: 'asc',
  });
  const store = TestBed.inject(UserExportStore);
  TestBed.flushEffects();
  store.eventSource = () =>
    ({ addEventListener: () => undefined, close: () => undefined }) as never;
  fixture.detectChanges();
  const element: HTMLElement = fixture.nativeElement;
  const render = async () => {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const panel = () =>
    element.querySelector<HTMLElement>('section[role="dialog"]');
  const text = () => panel()?.textContent?.replace(/\s+/g, ' ') ?? '';
  const button = (name: string) =>
    [...(panel()?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(
      (candidate) =>
        candidate.textContent?.replace(/\s+/g, ' ').trim() === name,
    );
  return {
    fixture,
    element,
    store,
    render,
    panel,
    text,
    button,
    request,
    session,
    users,
  };
}

afterEach(() => {
  vi.useRealTimers();
  TestBed.resetTestingModule();
});

describe('UserExportDialog (behaviors 2 and 6)', () => {
  it('shows the edit setup as a plain CSV file with the personal data line and no Sheet, Drive or Import', async () => {
    const { store, render, panel, text, button, request } = setup();
    store.openExport(48);
    await render();
    expect(panel()?.querySelector('h2')?.textContent?.trim()).toBe(
      'Export users',
    );
    expect(text()).toContain('48 selected users · Not submitted');
    expect(text()).toContain('Format');
    expect(text()).toContain('CSV file');
    expect(text()).toContain(
      'The file holds personal data: names, email addresses, and attribute values.',
    );
    expect(panel()?.querySelectorAll('mat-radio-button').length).toBe(0);
    expect(panel()?.querySelector('input[type="file"]')).toBeNull();
    expect(text()).not.toContain('Import');
    expect(text()).not.toContain('Google Sheet');
    expect(text()).not.toContain('Schedule');
    expect(
      request.mock.calls.some(([path]) => path === '/api/google/drive'),
    ).toBe(false);
    expect(button('Cancel')?.disabled).toBe(false);
    expect(button('Export 48 users')?.disabled).toBe(false);
    expect(panel()?.querySelector('a[href]')).toBeNull();
  });

  it('shows the report setup with grid-order chips and sends only the visible keys', async () => {
    const { store, render, panel, text, button, request } = setup();
    store.setColumnsSource(
      () => ['fullName', 'attr:Student.grade_level'] as never,
    );
    store.openReport(48, ['fullName', 'attr:Student.grade_level'] as never);
    await render();
    expect(panel()?.querySelector('h2')?.textContent?.trim()).toBe(
      'Create a report',
    );
    expect(text()).toContain('Visible grid columns');
    const chips = [...(panel()?.querySelectorAll('.col-chips li') ?? [])].map(
      (chip) => chip.textContent?.trim(),
    );
    expect(chips).toEqual(['Name', 'Grade level']);
    expect(button('Create report')?.disabled).toBe(false);
    button('Create report')?.click();
    await render();
    const call = request.mock.calls.find(
      ([path]) => path === '/api/users/exports',
    );
    expect(call?.[1]).toStrictEqual({
      gridId: 'users',
      tabId: TAB,
      purpose: 'report',
      sort: { field: 'fullName', direction: 'asc' },
      columns: ['fullName', 'attr:Student.grade_level'],
    });
  });

  it('keeps the over-limit setup visible and disables its start', async () => {
    const { store, render, text, button, request } = setup({ count: 62480 });
    store.openExport(62480);
    await render();
    expect(text()).toContain('62,480 selected users · Not submitted');
    expect(text()).toContain(
      'An edit export holds at most 50,000 users. This selection holds 62,480. Filter the grid to 50,000 users or fewer, then select them again.',
    );
    expect(button('Export 62,480 users')?.disabled).toBe(true);
    button('Export 62,480 users')?.click();
    await render();
    expect(request).not.toHaveBeenCalled();
  });

  it('shows running, Close keeps the job, reopen returns to it, and Done releases only that purpose', async () => {
    const running = detail({
      displayId: 'EXP-001',
      status: 'running',
      finishedAt: null,
      phase: { name: 'write-rows', done: 32, total: 48 },
      exportFile: null,
      progress: {
        total: 48,
        succeeded: 0,
        failed: 0,
        unknown: 0,
        skipped: 0,
        expired: 0,
        cancelled: 0,
        pending: 48,
      },
    });
    const ready = detail({ displayId: 'EXP-001' });
    let reads = 0;
    const { store, render, panel, text, button, request } = setup();
    request.mockImplementation(async (path: string) => {
      if (path === '/api/users/exports') {
        return Response.json(
          {
            jobId: JOB,
            displayId: 'EXP-001',
            status: 'accepted',
            rows: 48,
            omittedCount: 2,
          },
          { status: 201 },
        );
      }
      if (path === '/api/jobs/EXP-001') {
        reads += 1;
        return Response.json(reads <= 2 ? running : ready);
      }
      return Response.json({});
    });
    store.openExport(48);
    await render();
    button('Export 48 users')?.click();
    await render();
    expect(text()).toContain('Job');
    expect(text()).toContain('EXP-001');
    expect(text()).toContain('Running');
    expect(text()).toContain('Write rows');
    expect(text()).toContain('32 of 48');
    expect(text()).toContain('Prepare download');
    expect(text()).toContain('Closing this dialog keeps the export running.');
    expect(text()).toContain(
      '2 selected users are outside your access and are left out of the export.',
    );
    expect(panel()?.querySelector('a[download]')).toBeNull();
    expect(button('Close')).toBeTruthy();
    expect(
      request.mock.calls.some(
        ([path]) => typeof path === 'string' && path.includes('/cancel'),
      ),
    ).toBe(false);

    // Close keeps the running job, and reopening returns to its monitor.
    button('Close')?.click();
    await render();
    store.openExport(48);
    await render();
    expect(text()).toContain('Running');
    expect(text()).toContain('Close');

    store.close();
    store.openExport(48);
    await render();
    expect(text()).toContain('Completed');
    expect(text()).toContain('users-for-editing-EXP-001.csv');
    expect(text()).toContain('Ready');
    const download = panel()?.querySelector<HTMLAnchorElement>('a[download]');
    expect(download?.getAttribute('href')).toBe(
      '/api/users/exports/EXP-001/file',
    );
    expect(download?.textContent?.trim()).toBe('Download CSV');
    expect(button('Done')).toBeTruthy();
    button('Done')?.click();
    await render();
    expect(store.open()).toBe(false);
    expect(store.activeJobs().edit).toBeNull();
  });

  it('omits the Download CSV link and href when canDownload is false or missing while keeping the facts', async () => {
    for (const file of [
      {
        name: 'users-for-editing-EXP-001.csv',
        format: 'csv' as const,
        sizeBytes: 11400,
        rows: 48,
        columns: 21,
        expiresAt: null,
        sheetUrl: null,
        canDownload: false,
      },
      {
        name: 'users-for-editing-EXP-001.csv',
        format: 'csv' as const,
        sizeBytes: 11400,
        rows: 48,
        columns: 21,
        expiresAt: null,
        sheetUrl: null,
      },
    ]) {
      const { store, render, panel, text } = setup({
        details: { 'EXP-001': detail({ exportFile: file as never }) },
      });
      store.openExport(48);
      await render();
      store.openLanding('EXP-001');
      await render();
      if (file.canDownload === false) {
        expect(text()).toContain('Ready');
        expect(text()).toContain('users-for-editing-EXP-001.csv');
        expect(text()).toContain('CSV file');
        expect(text()).toContain('11.1 KB');
        expect(text()).toContain('48 rows');
        expect(text()).toContain('21 columns');
      }
      // Missing or invalid data gives no download link, href or request target.
      expect(panel()?.querySelector('a[download]')).toBeNull();
      expect(text()).not.toContain('Download CSV');
      expect(text()).not.toContain('do not have permission');
      expect(text()).not.toContain('Available until');
      expect(text()).not.toContain('Expired');
    }

    const { store, render, panel } = setup({
      details: {
        'EXP-001': detail({
          exportFile: {
            name: 'users-for-editing-EXP-001.csv',
            format: 'csv',
            sizeBytes: 11400,
            rows: 48,
            columns: 21,
            expiresAt: null,
            sheetUrl: null,
            canDownload: true,
          },
        }),
      },
    });
    store.openExport(48);
    await render();
    store.openLanding('EXP-001');
    await render();
    expect(panel()?.querySelector('a[download]')?.getAttribute('href')).toBe(
      '/api/users/exports/EXP-001/file',
    );
  });

  it('shows the four topics in help and opens the current purpose', async () => {
    const { store, render, panel, text } = setup();
    store.openReport(48, ['fullName']);
    await render();
    const helpButton = panel()?.querySelector<HTMLButtonElement>(
      'button[aria-controls="export-help"]',
    );
    expect(helpButton?.getAttribute('aria-label')).toBe(
      'Export and import help',
    );
    helpButton?.click();
    await render();
    const topics = [
      ...(panel()?.querySelectorAll('app-device-export-help button') ?? []),
    ].map((topic) => topic.textContent?.replace(/\s+/g, ' ').trim());
    expect(topics).toEqual(['Export', 'Reports', 'Import', 'Review']);
    expect(text()).toContain('Reports writes the visible grid columns');
    expect(text()).toContain('A report holds at most 50,000 users.');
    expect(text()).toContain('A report cannot be imported.');
    expect(text()).not.toContain('A file from Drive');
    panel()
      ?.querySelectorAll<HTMLButtonElement>('app-device-export-help button')
      .forEach((topic) => {
        if (topic.textContent?.trim() === 'Import') topic.click();
      });
    await render();
    expect(text()).toContain('Import changes existing users only.');
    panel()
      ?.querySelectorAll<HTMLButtonElement>('app-device-export-help button')
      .forEach((topic) => {
        if (topic.textContent?.trim() === 'Review') topic.click();
      });
    await render();
    expect(text()).toContain('Nothing reaches Google before Execute.');
  });

  it('closes on Escape without cancelling work and restores nothing dangerous', async () => {
    const { store, render, panel, button, request } = setup({
      details: {
        'EXP-001': detail({
          status: 'running',
          finishedAt: null,
          phase: { name: 'write-rows', done: 12, total: 48 },
          exportFile: null,
        }),
      },
    });
    store.openExport(48);
    await render();
    button('Export 48 users')?.click();
    await render();
    expect(store.open()).toBe(true);
    panel()?.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
    await render();
    expect(store.open()).toBe(false);
    expect(store.activeJobs().edit?.displayId).toBe('EXP-001');
    expect(
      request.mock.calls.some(
        ([path]) => typeof path === 'string' && path.includes('/cancel'),
      ),
    ).toBe(false);
  });

  it('holds one POST on a double click and resumes the held start after reopen (S5-F2 F4)', async () => {
    let release: (value: Response) => void = () => undefined;
    const held = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const { store, render, panel, text, button, request } = setup({
      submit: () => held,
    });
    store.openExport(48);
    await render();
    button('Export 48 users')?.click();
    button('Export 48 users')?.click();
    await render();
    expect(
      request.mock.calls.filter(([path]) => path === '/api/users/exports'),
    ).toHaveLength(1);
    expect(text()).toContain('Starting the export…');
    expect(button('Starting the export…')?.disabled).toBe(true);

    // Close and reopen the same setup while the POST is held.
    button('Cancel')?.click();
    await render();
    expect(panel()).toBeNull();
    store.openExport(48);
    await render();
    expect(text()).toContain('Starting the export…');
    button('Export 48 users')?.click();
    await render();
    expect(
      request.mock.calls.filter(([path]) => path === '/api/users/exports'),
    ).toHaveLength(1);

    release(
      Response.json(
        {
          jobId: JOB,
          displayId: 'EXP-001',
          status: 'accepted',
          rows: 48,
          omittedCount: 2,
        },
        { status: 201 },
      ),
    );
    await render();
    await render();
    expect(text()).toContain('EXP-001');
    expect(text()).toContain('Ready');
    expect(
      request.mock.calls.filter(([path]) => path === '/api/users/exports'),
    ).toHaveLength(1);
  });

  it('sends one POST for a fast success and a fast refusal double click', async () => {
    const fast = setup();
    fast.store.openExport(48);
    await fast.render();
    fast.button('Export 48 users')?.click();
    fast.button('Export 48 users')?.click();
    await fast.render();
    expect(
      fast.request.mock.calls.filter(([path]) => path === '/api/users/exports'),
    ).toHaveLength(1);

    const refused = setup({
      submit: () =>
        Response.json({ reason: 'selection-expired' }, { status: 409 }),
    });
    refused.store.openExport(48);
    await refused.render();
    refused.button('Export 48 users')?.click();
    refused.button('Export 48 users')?.click();
    await refused.render();
    expect(
      refused.request.mock.calls.filter(
        ([path]) => path === '/api/users/exports',
      ),
    ).toHaveLength(1);
    expect(refused.text()).toContain('Your selection expired.');
  });

  it('sends nothing when the selection changes during setup', async () => {
    const { store, render, text, button, request, users } = setup();
    store.openExport(48);
    await render();
    users.selectedCount.set(47);
    users.selection.revision.update((value) => value + 1);
    button('Export 48 users')?.click();
    await render();
    expect(
      request.mock.calls.filter(([path]) => path === '/api/users/exports'),
    ).toHaveLength(0);
    expect(text()).toContain('Your selection expired. Select the users again.');
  });

  it('sends nothing when only the selection revision changes during setup', async () => {
    const { store, render, text, button, request, users } = setup();
    store.openExport(48);
    await render();
    users.selection.revision.update((value) => value + 1);
    button('Export 48 users')?.click();
    await render();
    expect(
      request.mock.calls.filter(([path]) => path === '/api/users/exports'),
    ).toHaveLength(0);
    expect(text()).toContain('Your selection expired. Select the users again.');
  });

  it.each(['edit', 'report'] as const)(
    'sends nothing and shows the offline reason for a %s setup when offline',
    async (purpose) => {
      const { store, render, text, button, request, users } = setup();
      store.setColumnsSource(() => ['fullName'] as never);
      if (purpose === 'report') store.openReport(48, ['fullName']);
      else store.openExport(48);
      await render();
      users.offline.set(true);
      button(
        purpose === 'report' ? 'Create report' : 'Export 48 users',
      )?.click();
      await render();
      expect(
        request.mock.calls.filter(([path]) => path === '/api/users/exports'),
      ).toHaveLength(0);
      expect(text()).toContain(
        purpose === 'report'
          ? 'Reports are unavailable while you are offline.'
          : 'Export is unavailable while you are offline.',
      );
    },
  );

  it.each(['edit', 'report'] as const)(
    'sends nothing and shows the expired selection reason for a %s setup when the selection empties',
    async (purpose) => {
      const { store, render, text, button, request, users } = setup();
      store.setColumnsSource(() => ['fullName'] as never);
      if (purpose === 'report') store.openReport(48, ['fullName']);
      else store.openExport(48);
      await render();
      users.selectedCount.set(0);
      button(
        purpose === 'report' ? 'Create report' : 'Export 48 users',
      )?.click();
      await render();
      expect(
        request.mock.calls.filter(([path]) => path === '/api/users/exports'),
      ).toHaveLength(0);
      expect(text()).toContain(
        'Your selection expired. Select the users again.',
      );
    },
  );

  it('keeps focus in the dialog across start and completion and announces status (S5-F2 F7)', async () => {
    const running = detail({
      displayId: 'EXP-001',
      status: 'running',
      finishedAt: null,
      phase: { name: 'write-rows', done: 32, total: 48 },
      exportFile: null,
      progress: {
        total: 48,
        succeeded: 0,
        failed: 0,
        unknown: 0,
        skipped: 0,
        expired: 0,
        cancelled: 0,
        pending: 48,
      },
    });
    const { store, render, panel, button } = setup({
      details: { 'EXP-001': running },
    });
    store.openExport(48);
    await render();
    const root = panel()!;
    const status = () =>
      root
        .querySelector('[role="status"]')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim() ?? '';
    expect(status()).toBe('');
    button('Export 48 users')?.focus();
    button('Export 48 users')?.click();
    await render();
    await render();
    expect(status()).toContain('Job EXP-001 · Running. Write rows 32 of 48');
    expect(root.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(button('Close'));
    // Escape reaches the document handler even when focus left the action bar.
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
    await render();
    expect(store.open()).toBe(false);
    expect(store.activeJobs().edit?.displayId).toBe('EXP-001');
  });

  it('announces completion with the ready status (S5-F2 F7)', async () => {
    const { store, render, panel, button } = setup();
    store.openExport(48);
    await render();
    button('Export 48 users')?.click();
    await render();
    await render();
    const status = panel()
      ?.querySelector('[role="status"]')
      ?.textContent?.replace(/\s+/g, ' ')
      .trim();
    expect(status).toContain('Job EXP-001 · Completed · Ready');
    expect(panel()?.contains(document.activeElement)).toBe(true);
  });
});

describe('UserImportDialog (S5-F3)', () => {
  const noChecksum =
    'User ID,Name,Primary email,Current status,New status,Organization unit\r\n' +
    'u-1,Aaron Whitfield,aaron@example.org,ACTIVE,SUSPENDED,\r\n';
  const fileOf = (text: string, name = 'users.csv') =>
    new File([text], name, { type: 'text/csv' });
  const settle = async (render: () => Promise<void>, times = 4) => {
    for (let i = 0; i < times; i += 1) await render();
  };
  const radioLabels = (panel: HTMLElement | null) =>
    [...(panel?.querySelectorAll('mat-radio-button') ?? [])].map((radio) => ({
      label: radio.textContent?.trim(),
      checked: radio.classList.contains('mat-mdc-radio-checked'),
      disabled: radio.getAttribute('aria-disabled') === 'true',
    }));
  const chooseMode = (panel: HTMLElement | null, label: string) => {
    const radio = [
      ...(panel?.querySelectorAll<HTMLElement>('mat-radio-button') ?? []),
    ].find((candidate) => candidate.textContent?.includes(label));
    if (!radio) throw new Error(`No mode radio ${label}.`);
    const input = radio.querySelector<HTMLInputElement>('input');
    if (!input) throw new Error(`No mode input ${label}.`);
    input.click();
  };
  const emitJob = (store: UserExportStore, revision: number) =>
    (
      store as unknown as {
        onEvent: (data: string) => void;
      }
    ).onEvent(
      JSON.stringify({
        type: 'job-changed',
        jobId: JOB,
        displayId: 'IMP-001',
        revision,
        requestedBy: PERSON,
      }),
    );
  const executedImportDetail = (
    plan: NonNullable<JobDetail['plan']> = importPlan('executed'),
    notRun = 0,
  ): JobDetail =>
    importDetail({
      status: 'completed',
      plan,
      planJobs: [
        {
          jobId: '22222222-2222-4222-8222-222222222222',
          displayId: 'CHG-001',
          revision: 1,
          action: 'apply-user-import',
          status: 'completed',
          entityType: 'user',
          scope: { kind: 'rows', deviceCount: 14 },
          requestedBy: { id: PERSON, displayName: 'Ada Admin' },
          createdAt: new Date().toISOString(),
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          progress: {
            total: 14,
            succeeded: 12,
            failed: 0,
            unknown: 0,
            skipped: 0,
            expired: 0,
            cancelled: 0,
            pending: 0,
          },
          phase: null,
          exportSummary: null,
          importSummary: null,
          failure: null,
          cancelRequest: null,
        },
      ],
      executionCounts: {
        succeeded: 12,
        failed: 0,
        unknown: 0,
        skipped: 0,
        expired: 0,
        cancelled: 0,
        pending: 0,
        notRun,
      },
    });
  const moveReport = () =>
    importReport('proposed', {
      rows: [
        {
          row: 2,
          userId: 'u-1',
          userName: 'Aaron Whitfield',
          primaryEmail: 'aaron@example.org',
          googleRole: null,
          changes: [
            {
              type: 'org-unit',
              currentValue: '/Staff',
              newValue: '/Staff/District Office',
            },
          ],
          reasons: [],
          warnings: [],
          notRun: null,
        },
      ],
      summary: {
        changes: 1,
        attributeChanges: 0,
        attributeUsers: 0,
        moves: 1,
        reactivations: 0,
        suspensions: 0,
        googleAdministrators: 0,
        suspendedAdministrators: 0,
        suspendedNames: [],
      },
    });
  const notRunRowsReport = () =>
    importReport('not-run', {
      total: 2,
      pageCount: 1,
      rows: [
        {
          row: 3,
          userId: 'u-2',
          userName: 'Aiden Murphy',
          primaryEmail: 'aiden@example.org',
          googleRole: null,
          changes: [],
          reasons: [],
          warnings: [],
          notRun: {
            reason: 'changed-after-validation',
            text: 'Value changed after validation',
          },
        },
        {
          row: 4,
          userId: 'u-3',
          userName: 'Alex Chen',
          primaryEmail: 'alex@example.org',
          googleRole: null,
          changes: [],
          reasons: [],
          warnings: [],
          notRun: {
            reason: 'no-change-needed',
            text: 'Value already matches',
          },
        },
      ],
      summary: {
        changes: 14,
        attributeChanges: 12,
        attributeUsers: 10,
        moves: 2,
        reactivations: 0,
        suspensions: 0,
        googleAdministrators: 0,
        suspendedAdministrators: 0,
        suspendedNames: [],
      },
      plan: importPlan('executed'),
    });

  const resultsOutcomeCounts = {
    all: 14,
    succeeded: 11,
    failed: 2,
    unknown: 1,
    skipped: 0,
    cancelled: 0,
    pending: 0,
  };
  const resultsUserRow = (index: number, outcome: string) => ({
    row: index + 2,
    userId: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
    userName: `Example User ${index + 1}`,
    primaryEmail: `user${index + 1}@example.org`,
    outcome,
    failureText:
      outcome === 'failed' || outcome === 'unknown'
        ? 'Google did not confirm this change.'
        : null,
    changes: [
      { type: 'status', currentValue: 'active', newValue: 'suspended' },
    ],
  });
  const resultsAllRows = [
    ...Array.from({ length: 7 }, (_, index) =>
      resultsUserRow(index, 'succeeded'),
    ),
    resultsUserRow(7, 'failed'),
    resultsUserRow(8, 'unknown'),
    resultsUserRow(9, 'failed'),
  ];
  const importResultsPage = (view: string) => {
    const failed = view === 'failed';
    return {
      view: failed ? 'failed' : 'all',
      page: 0,
      pageCount: failed ? 1 : 2,
      total: failed ? 3 : 14,
      rows: failed
        ? resultsAllRows.filter((row) =>
            ['failed', 'unknown'].includes(row.outcome),
          )
        : resultsAllRows,
      totals: {
        users: resultsOutcomeCounts,
        changes: resultsOutcomeCounts,
      },
    };
  };
  const executedResultsDetail = (revision = 5): JobDetail => ({
    ...executedImportDetail(importPlan('executed'), 2),
    revision,
    executionCounts: {
      succeeded: 11,
      failed: 2,
      unknown: 1,
      skipped: 0,
      expired: 0,
      cancelled: 0,
      pending: 0,
      notRun: 2,
    },
  });
  const executedResultsAt = (
    revision: number,
    chgRevision: number,
  ): JobDetail => {
    const base = executedResultsDetail(revision);
    return {
      ...base,
      planJobs: (base.planJobs ?? []).map((job) => ({
        ...job,
        revision: chgRevision,
      })),
    };
  };
  const tabOf = (panel: HTMLElement | null, label: string) =>
    [
      ...(panel?.querySelectorAll<HTMLButtonElement>('.report-tabs button') ??
        []),
    ].find((tab) =>
      (tab.textContent ?? '').replace(/\s+/g, ' ').trim().startsWith(label),
    );
  const alertTexts = (panel: HTMLElement | null) =>
    [...(panel?.querySelectorAll('[role="alert"]') ?? [])]
      .map((node) => node.textContent?.replace(/\s+/g, ' ').trim() ?? '')
      .filter((message) => message !== '');
  const resultCells = (panel: HTMLElement | null) =>
    [...(panel?.querySelectorAll('td.col-result') ?? [])].map((cell) =>
      (cell.textContent ?? '').replace(/\s+/g, ' ').trim(),
    );
  const emitChg = (store: UserExportStore, revision: number) =>
    (
      store as unknown as {
        onEvent: (data: string) => void;
      }
    ).onEvent(
      JSON.stringify({
        type: 'job-changed',
        jobId: '22222222-2222-4222-8222-222222222222',
        displayId: 'CHG-001',
        revision,
        requestedBy: PERSON,
      }),
    );

  it('shows both contract modes with Sync changes selected and rechecks the header on a mode change (guards 1 and 5)', async () => {
    const { store, render, panel, button, text } = setup({
      actions: IMPORT_ACTIONS,
    });
    store.openImport();
    await render();
    expect(panel()?.querySelector('h2')?.textContent?.trim()).toBe(
      'Import users',
    );
    expect(radioLabels(panel())).toEqual([
      { label: 'Sync changes', checked: true, disabled: false },
      { label: 'Sync all rows', checked: false, disabled: false },
    ]);
    expect(text()).toContain('Choose CSV file');
    expect(text()).not.toContain('Google Drive');
    // Without Checksum, Sync changes refuses the file.
    await store.chooseImportFile(fileOf(noChecksum, 'no-checksum.csv'));
    await settle(render);
    expect(panel()?.querySelector('.check-line.bad')?.textContent).toContain(
      'Checksum',
    );
    expect(button('Start validation')?.disabled).toBe(true);
    // Sync all rows ignores Checksum and accepts the same file.
    chooseMode(panel(), 'Sync all rows');
    await settle(render);
    expect(radioLabels(panel())).toEqual([
      { label: 'Sync changes', checked: false, disabled: false },
      { label: 'Sync all rows', checked: true, disabled: false },
    ]);
    expect(panel()?.querySelector('.check-line.ok')?.textContent).toContain(
      'Header check passed.',
    );
    expect(button('Start validation')?.disabled).toBe(false);
    // Choosing Sync changes again rechecks the same file and refuses it again.
    chooseMode(panel(), 'Sync changes');
    await settle(render);
    expect(radioLabels(panel())).toEqual([
      { label: 'Sync changes', checked: true, disabled: false },
      { label: 'Sync all rows', checked: false, disabled: false },
    ]);
    expect(panel()?.querySelector('.check-line.bad')?.textContent).toContain(
      'Checksum',
    );
    expect(button('Start validation')?.disabled).toBe(true);
  });

  it('sends the raw CSV as text/csv with mode and name alone in the query for both modes (acceptance 1)', async () => {
    const withChecksum =
      'User ID,Name,Primary email,Current status,New status,Organization unit,Checksum\r\n' +
      'u-1,Ada Example,ada@example.org,ACTIVE,SUSPENDED,,x\r\n';
    for (const scenario of [
      {
        mode: 'sync-changes',
        label: 'Sync changes',
        text: withChecksum,
      },
      {
        mode: 'sync-all-rows',
        label: 'Sync all rows',
        text: noChecksum,
      },
    ] as const) {
      const { store, render, panel, button, request } = setup({
        actions: IMPORT_ACTIONS,
      });
      store.openImport();
      await render();
      chooseMode(panel(), scenario.label);
      await settle(render);
      expect(
        radioLabels(panel()).find((radio) => radio.label === scenario.label)
          ?.checked,
        scenario.mode,
      ).toBe(true);
      const file = fileOf(scenario.text, 'users.csv');
      await store.chooseImportFile(file);
      await settle(render);
      expect(button('Start validation')?.disabled, scenario.mode).toBe(false);
      button('Start validation')?.click();
      await settle(render, 6);
      const calls = request.mock.calls as unknown as [
        string,
        unknown?,
        { raw: File; contentType: string; timeoutMs: number }?,
      ][];
      const call = calls.find(([path]) =>
        String(path).startsWith('/api/users/imports?'),
      );
      expect(call?.[0], scenario.mode).toBe(
        `/api/users/imports?mode=${scenario.mode}&name=users.csv`,
      );
      const options = call?.[2];
      expect(options, scenario.mode).toBeDefined();
      if (!options) throw new Error('No upload request options.');
      expect(options.contentType, scenario.mode).toBe('text/csv');
      expect(options.raw, scenario.mode).toBe(file);
      expect(
        new TextDecoder().decode(await options.raw.arrayBuffer()),
        scenario.mode,
      ).toBe(scenario.text);
      expect(store.step(), scenario.mode).toBe('report');
    }
  });

  it('binds the contract modes, refuses an oversized file and refuses a refused header (guard 5)', async () => {
    const { store, render, panel, button } = setup({ actions: IMPORT_ACTIONS });
    store.openImport();
    // A header without User ID is refused in both modes.
    const bad = fileOf(
      'Name,Primary email\r\nAaron,aaron@example.org\r\n',
      'bad.csv',
    );
    await store.chooseImportFile(bad);
    await settle(render);
    expect(panel()?.querySelector('.check-line.bad')).not.toBeNull();
    store.setImportMode('sync-all-rows');
    await settle(render);
    expect(panel()?.querySelector('.check-line.bad')).not.toBeNull();
    expect(button('Start validation')?.disabled).toBe(true);
    // A file above 1 GiB is refused without reading or uploading.
    const huge = fileOf('x');
    Object.defineProperty(huge, 'size', { value: 1024 ** 3 + 1 });
    await store.chooseImportFile(huge);
    await settle(render);
    expect(panel()?.querySelector('.check-line.bad')?.textContent).toContain(
      '1 GiB',
    );
    expect(button('Start validation')?.disabled).toBe(true);
  });

  it('hides both counters at rowsRead 0 and shows the mode label when rows are read (guard 21)', async () => {
    for (const rowsRead of [0, 10] as const) {
      const { store, render, panel, text } = setup({
        actions: IMPORT_ACTIONS,
        importDetail: importDetail({
          status: 'running',
          finishedAt: null,
          plan: null,
          importSummary: {
            mode: 'sync-all-rows',
            planState: null,
            proposed: 0,
            rejected: 0,
            refusal: null,
          },
          importSource: {
            name: 'users.csv',
            sourceType: 'csv',
            sizeBytes: 120,
            rowsRead,
            candidateRows: rowsRead,
            tabTitle: null,
            refusalText: null,
          },
        }),
      });
      store.openLanding('IMP-001');
      await settle(render, 6);
      expect(store.step()).toBe('validation');
      const counters = panel()?.querySelector('.counters');
      if (rowsRead === 0) {
        expect(counters).toBeNull();
        expect(text()).not.toContain('Rows read');
      } else {
        expect(counters?.textContent).toContain('Rows read');
        expect(counters?.textContent).toContain('Rows to compare');
      }
      expect(text()).toContain('Stop validation');
    }
  });

  it('disables Execute when the plan passed its hour and opens no confirmation (guard 13)', async () => {
    const expired = importPlan(
      'open',
      new Date(Date.now() - 1000).toISOString(),
    );
    const { store, render, panel, button, text } = setup({
      actions: IMPORT_ACTIONS,
      importDetail: importDetail({ plan: expired }),
      importReport: (view) => importReport(view, { plan: expired }),
    });
    store.openLanding('IMP-001');
    await settle(render, 6);
    expect(store.step()).toBe('report');
    expect(text()).toContain('Expired');
    const execute = button('Execute 1 change');
    expect(execute?.disabled).toBe(true);
    execute?.click();
    await render();
    expect(panel()?.querySelector('.step.confirm')).toBeNull();
    expect(store.step()).toBe('report');
  });

  it('requires SUSPEND in upper case and shows the red Execute only with a suspension (guards 13 and 15)', async () => {
    const suspended = setup({ actions: IMPORT_ACTIONS });
    suspended.store.openLanding('IMP-001');
    await settle(suspended.render, 6);
    suspended.button('Execute 1 change')?.click();
    await settle(suspended.render);
    expect(suspended.store.step()).toBe('confirm');
    const red = suspended.button('Execute 1 change');
    expect(red?.disabled).toBe(true);
    expect(red?.className).toContain('destructive');
    const input = suspended
      .panel()
      ?.querySelector<HTMLInputElement>(
        'input[aria-label="Type SUSPEND to confirm"], input',
      );
    expect(input).not.toBeNull();
    if (!input) throw new Error('No confirm phrase input.');
    const phrase = input;
    const type = async (value: string) => {
      phrase.value = value;
      phrase.dispatchEvent(new Event('input', { bubbles: true }));
      await settle(suspended.render);
    };
    await type('suspend');
    expect(suspended.button('Execute 1 change')?.disabled).toBe(true);
    expect(suspended.text()).toContain('Type SUSPEND in upper case.');
    await type(' SUSPEND ');
    expect(suspended.button('Execute 1 change')?.disabled).toBe(false);

    // A move-only plan needs no word, and its confirmation button is not red.
    const moveReport = importReport('proposed', {
      rows: [
        {
          row: 2,
          userId: 'u-1',
          userName: 'Aaron Whitfield',
          primaryEmail: 'aaron@example.org',
          googleRole: null,
          changes: [
            {
              type: 'org-unit',
              currentValue: '/Staff',
              newValue: '/Staff/District Office',
            },
          ],
          reasons: [],
          warnings: [],
          notRun: null,
        },
      ],
      summary: {
        changes: 1,
        attributeChanges: 0,
        attributeUsers: 0,
        moves: 1,
        reactivations: 0,
        suspensions: 0,
        googleAdministrators: 0,
        suspendedAdministrators: 0,
        suspendedNames: [],
      },
    });
    const blue = setup({
      actions: IMPORT_ACTIONS,
      importReport: (view) =>
        view === 'proposed' ? moveReport : importReport(view),
    });
    blue.store.openLanding('IMP-001');
    await settle(blue.render, 6);
    blue.button('Execute 1 change')?.click();
    await settle(blue.render);
    expect(blue.store.step()).toBe('confirm');
    expect(blue.text()).not.toContain('Type SUSPEND to confirm');
    const confirm = blue.button('Execute 1 change');
    expect(confirm?.disabled).toBe(false);
    expect(confirm?.className).not.toContain('destructive');
  });

  it('offers Import again after 410 source-expired on Validate again (route reasons and controls)', async () => {
    const expired = importPlan(
      'open',
      new Date(Date.now() - 1000).toISOString(),
    );
    const { store, render, panel, button, text } = setup({
      actions: IMPORT_ACTIONS,
      importDetail: importDetail({ plan: expired }),
      importReport: (view) => importReport(view, { plan: expired }),
      importRevalidate: () =>
        new Response(JSON.stringify({ reason: 'source-expired' }), {
          status: 410,
        }),
    });
    store.openLanding('IMP-001');
    await settle(render, 6);
    expect(button('Validate again')?.disabled).toBe(false);
    button('Validate again')?.click();
    await settle(render, 6);
    expect(text()).toContain(
      'The uploaded file is no longer available. Import the file again.',
    );
    const again = button('Import again');
    expect(again?.disabled ?? false).toBe(false);
    again?.click();
    await settle(render, 4);
    expect(store.step()).toBe('import');
    expect(panel()?.querySelector('input[type="file"]')).not.toBeNull();
  });

  it('disables Execute and shows Validate again after 410 plan-expired on Execute (route reasons and controls)', async () => {
    const moveReport = importReport('proposed', {
      rows: [
        {
          row: 2,
          userId: 'u-1',
          userName: 'Aaron Whitfield',
          primaryEmail: 'aaron@example.org',
          googleRole: null,
          changes: [
            {
              type: 'org-unit',
              currentValue: '/Staff',
              newValue: '/Staff/District Office',
            },
          ],
          reasons: [],
          warnings: [],
          notRun: null,
        },
      ],
      summary: {
        changes: 1,
        attributeChanges: 0,
        attributeUsers: 0,
        moves: 1,
        reactivations: 0,
        suspensions: 0,
        googleAdministrators: 0,
        suspendedAdministrators: 0,
        suspendedNames: [],
      },
    });
    const expired = {
      ...importPlan('open', new Date(Date.now() - 1000).toISOString()),
      revision: 2,
      state: 'expired',
      changedBy: {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        displayName: 'Ada Admin',
      },
      changedAt: new Date().toISOString(),
    };
    const { store, render, button, text } = setup({
      actions: IMPORT_ACTIONS,
      importReport: (view) =>
        view === 'proposed' ? moveReport : importReport(view),
      importExecute: () =>
        new Response(
          JSON.stringify({ reason: 'plan-expired', plan: expired }),
          { status: 410 },
        ),
    });
    store.openLanding('IMP-001');
    await settle(render, 6);
    button('Execute 1 change')?.click();
    await settle(render, 4);
    expect(store.step()).toBe('confirm');
    const confirm = button('Execute 1 change');
    expect(confirm?.disabled).toBe(false);
    confirm?.click();
    await settle(render, 8);
    expect(store.step()).toBe('report');
    expect(text()).toContain('The plan expired. Validate the file again.');
    expect(button('Execute 1 change')?.disabled).toBe(true);
    expect(button('Validate again')?.disabled ?? false).toBe(false);
  });

  it('renders markup in a user name as text (acceptance 3)', async () => {
    const { store, render, panel } = setup({
      actions: IMPORT_ACTIONS,
      importReport: (view) =>
        importReport(view, {
          rows: [
            {
              row: 2,
              userId: 'u-1',
              userName: '<b>Aaron</b>',
              primaryEmail: 'aaron@example.org',
              googleRole: null,
              changes: [
                {
                  type: 'status',
                  currentValue: 'active',
                  newValue: 'suspended',
                },
              ],
              reasons: [],
              warnings: [],
              notRun: null,
            },
          ],
        }),
    });
    store.openLanding('IMP-001');
    await settle(render, 6);
    const name = panel()?.querySelector('.report-table .nw');
    expect(name?.textContent?.trim()).toBe('<b>Aaron</b>');
    expect(name?.querySelector('b')).toBeNull();
  });

  it('toggles the Not run tab by rows, renders its reasons, and keeps the pager in rows (guard 21)', async () => {
    const executed = importDetail({
      status: 'completed',
      plan: importPlan('executed'),
      planJobs: [
        {
          jobId: '22222222-2222-4222-8222-222222222222',
          displayId: 'CHG-001',
          revision: 1,
          action: 'apply-user-import',
          status: 'completed',
          entityType: 'user',
          scope: { kind: 'rows', deviceCount: 14 },
          requestedBy: { id: PERSON, displayName: 'Ada Admin' },
          createdAt: new Date().toISOString(),
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          progress: {
            total: 14,
            succeeded: 12,
            failed: 0,
            unknown: 0,
            skipped: 0,
            expired: 0,
            cancelled: 0,
            pending: 0,
          },
          phase: null,
          exportSummary: null,
          importSummary: null,
          failure: null,
          cancelRequest: null,
        },
      ],
      executionCounts: {
        succeeded: 12,
        failed: 0,
        unknown: 0,
        skipped: 0,
        expired: 0,
        cancelled: 0,
        pending: 0,
        notRun: 2,
      },
    });
    const notRunReport = importReport('not-run', {
      total: 2,
      pageCount: 1,
      rows: [
        {
          row: 3,
          userId: 'u-2',
          userName: 'Aiden Murphy',
          primaryEmail: 'aiden@example.org',
          googleRole: null,
          changes: [],
          reasons: [],
          warnings: [],
          notRun: {
            reason: 'changed-after-validation',
            text: 'Value changed after validation',
          },
        },
        {
          row: 4,
          userId: 'u-3',
          userName: 'Alex Chen',
          primaryEmail: 'alex@example.org',
          googleRole: null,
          changes: [],
          reasons: [],
          warnings: [],
          notRun: {
            reason: 'no-change-needed',
            text: 'Value already matches',
          },
        },
      ],
      summary: {
        changes: 14,
        attributeChanges: 12,
        attributeUsers: 10,
        moves: 2,
        reactivations: 0,
        suspensions: 0,
        googleAdministrators: 0,
        suspendedAdministrators: 0,
        suspendedNames: [],
      },
      plan: importPlan('executed'),
    });
    const { store, render, panel, text } = setup({
      actions: IMPORT_ACTIONS,
      importDetail: executed,
      importReport: (view) =>
        view === 'not-run' ? notRunReport : importReport(view),
      importResults: (view) => ({
        view,
        page: 0,
        pageCount: 1,
        total: 1,
        rows: [
          {
            row: 2,
            userId: 'u-1',
            userName: 'Aaron Whitfield',
            primaryEmail: 'aaron@example.org',
            outcome: 'succeeded',
            failureText: null,
            changes: [
              { type: 'status', currentValue: 'active', newValue: 'suspended' },
            ],
          },
        ],
        totals: {
          users: {
            all: 1,
            succeeded: 1,
            failed: 0,
            unknown: 0,
            skipped: 0,
            cancelled: 0,
            pending: 0,
          },
          changes: {
            all: 1,
            succeeded: 1,
            failed: 0,
            unknown: 0,
            skipped: 0,
            cancelled: 0,
            pending: 0,
          },
        },
      }),
    });
    store.openLanding('IMP-001');
    await settle(render, 8);
    expect(store.step()).toBe('results');
    const tabs = () =>
      [
        ...(panel()?.querySelectorAll<HTMLButtonElement>(
          '.report-tabs button',
        ) ?? []),
      ].map((tab) => tab.textContent?.replace(/\s+/g, ' ').trim());
    expect(tabs().some((label) => label?.startsWith('Not run'))).toBe(true);
    const notRun = [
      ...(panel()?.querySelectorAll<HTMLButtonElement>('.report-tabs button') ??
        []),
    ].find((tab) => tab.textContent?.includes('Not run'))!;
    notRun.click();
    await settle(render, 6);
    expect(store.reportView()).toBe('not-run');
    expect(text()).toContain('Value changed after validation');
    expect(text()).toContain('Value already matches');
    expect(text()).toContain('Rows 1–2 of 2 rows');
    expect(panel()?.querySelector('.report-table')?.textContent).not.toContain(
      'All changes',
    );
  });

  it('hides Not run when notRun is 0 or no row is in the not-run view (guard 21)', async () => {
    for (const [notRun, total] of [
      [0, 0],
      [1, 0],
    ] as const) {
      const executed = importDetail({
        status: 'completed',
        plan: importPlan('executed'),
        planJobs: [
          {
            jobId: '22222222-2222-4222-8222-222222222222',
            displayId: 'CHG-001',
            revision: 1,
            action: 'apply-user-import',
            status: 'completed',
            entityType: 'user',
            scope: { kind: 'rows', deviceCount: 1 },
            requestedBy: { id: PERSON, displayName: 'Ada Admin' },
            createdAt: new Date().toISOString(),
            startedAt: new Date().toISOString(),
            finishedAt: new Date().toISOString(),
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
            phase: null,
            exportSummary: null,
            importSummary: null,
            failure: null,
            cancelRequest: null,
          },
        ],
        executionCounts: {
          succeeded: 1,
          failed: 0,
          unknown: 0,
          skipped: 0,
          expired: 0,
          cancelled: 0,
          pending: 0,
          notRun,
        },
      });
      const { store, render, panel } = setup({
        actions: IMPORT_ACTIONS,
        importDetail: executed,
        importReport: (view) =>
          view === 'not-run'
            ? importReport(view, { total, rows: [] })
            : importReport(view),
      });
      store.openLanding('IMP-001');
      await settle(render, 8);
      const labels = [
        ...(panel()?.querySelectorAll<HTMLButtonElement>(
          '.report-tabs button',
        ) ?? []),
      ].map((tab) => tab.textContent?.replace(/\s+/g, ' ').trim());
      expect(
        labels.some((label) => label?.startsWith('Not run')),
        `${notRun}/${total}`,
      ).toBe(false);
    }
  });

  it('disables Cancel import and Execute during a held job-changed refresh in review and confirm (finding C)', async () => {
    let release: (value: Response) => void = () => undefined;
    let hold = false;
    const connected = (options: Parameters<typeof setup>[0]) =>
      setup({
        actions: IMPORT_ACTIONS,
        ...options,
        respond: (path) => {
          if (path === '/api/jobs/IMP-001' && hold) {
            return new Promise<Response>((resolve) => {
              release = resolve;
            });
          }
          return undefined;
        },
      });

    const emitRefresh = (store: UserExportStore, revision: number) =>
      (
        store as unknown as {
          onEvent: (data: string) => void;
        }
      ).onEvent(
        JSON.stringify({
          type: 'job-changed',
          jobId: JOB,
          displayId: 'IMP-001',
          revision,
          requestedBy: PERSON,
        }),
      );

    // Review step: an event refresh disables Cancel import and Execute while its read is held.
    const review = connected({});
    review.store.openLanding('IMP-001');
    await settle(review.render, 6);
    expect(review.button('Cancel import')?.disabled).toBe(false);
    expect(review.button('Execute 1 change')?.disabled).toBe(false);
    hold = true;
    vi.useFakeTimers();
    emitRefresh(review.store, 5);
    await vi.advanceTimersByTimeAsync(250);
    vi.useRealTimers();
    await settle(review.render, 6);
    expect(review.store.detailRefreshing()).toBe(true);
    expect(review.button('Cancel import')?.disabled).toBe(true);
    expect(review.button('Execute 1 change')?.disabled).toBe(true);
    release(Response.json(importDetail({ revision: 5 })));
    await settle(review.render, 6);
    expect(review.store.detailRefreshing()).toBe(false);
    expect(review.button('Cancel import')?.disabled).toBe(false);
    expect(review.button('Execute 1 change')?.disabled).toBe(false);
    hold = false;

    // Confirm step: Execute stays disabled during an event refresh.
    const confirm = connected({});
    confirm.store.openLanding('IMP-001');
    await settle(confirm.render, 6);
    confirm.button('Execute 1 change')?.click();
    await settle(confirm.render, 4);
    expect(confirm.store.step()).toBe('confirm');
    const input = confirm.panel()?.querySelector<HTMLInputElement>('input');
    if (!input) throw new Error('No confirm phrase input.');
    input.value = 'SUSPEND';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await settle(confirm.render, 4);
    expect(confirm.button('Execute 1 change')?.disabled).toBe(false);
    hold = true;
    vi.useFakeTimers();
    emitRefresh(confirm.store, 5);
    await vi.advanceTimersByTimeAsync(250);
    vi.useRealTimers();
    await settle(confirm.render, 6);
    expect(confirm.store.detailRefreshing()).toBe(true);
    expect(confirm.button('Execute 1 change')?.disabled).toBe(true);
    release(Response.json(importDetail({ revision: 5 })));
    await settle(confirm.render, 6);
    expect(confirm.store.detailRefreshing()).toBe(false);
    expect(confirm.store.step()).toBe('confirm');
    expect(confirm.button('Execute 1 change')?.disabled).toBe(false);
  });

  it('reconciles the Cancel import refusal plan in the rendered review (finding D, finding 3)', async () => {
    for (const kind of ['expired', 'cancelled', 'executed'] as const) {
      let plan: {
        planId: string;
        revision: number;
        state: 'open' | 'executed' | 'cancelled' | 'expired';
        expiresAt: string;
        changedBy: { id: string; displayName: string } | null;
        changedAt: string | null;
      } = importPlan();
      const { store, render, panel, button, text } = setup({
        actions: IMPORT_ACTIONS,
        respond: (path) => {
          if (path === '/api/jobs/IMP-001')
            return Response.json(
              kind === 'executed' && plan.state === 'executed'
                ? executedImportDetail(plan)
                : importDetail({ plan }),
            );
          if (path.startsWith('/api/users/imports/IMP-001/report')) {
            const url = new URL(path, 'http://x');
            const view = url.searchParams.get('view') ?? 'proposed';
            return Response.json({ ...importReport(view), plan });
          }
          if (path === '/api/users/imports/IMP-001/cancel') {
            plan =
              kind === 'expired'
                ? { ...importPlan(), revision: 2, state: 'expired' }
                : kind === 'executed'
                  ? { ...importPlan(), revision: 2, state: 'executed' }
                  : {
                      ...importPlan(),
                      revision: 2,
                      state: 'cancelled',
                      changedBy: {
                        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                        displayName: 'Ada Admin',
                      },
                      changedAt: new Date().toISOString(),
                    };
            return Response.json(
              {
                reason: kind === 'expired' ? 'plan-expired' : 'plan-conflict',
                plan,
              },
              { status: kind === 'expired' ? 410 : 409 },
            );
          }
          return undefined;
        },
      });
      store.openLanding('IMP-001');
      await settle(render, 8);
      button('Cancel import')?.click();
      await settle(render, 10);
      if (kind === 'executed') {
        expect(store.step(), kind).toBe('results');
        expect(store.plan()?.state, kind).toBe('executed');
        const tabs = [
          ...(panel()?.querySelectorAll<HTMLButtonElement>(
            '.report-tabs button',
          ) ?? []),
        ].map((tab) => tab.textContent?.replace(/\s+/g, ' ').trim());
        expect(tabs.some((label) => label?.startsWith('All changes'))).toBe(
          true,
        );
        expect(tabs.some((label) => label?.startsWith('Failed'))).toBe(true);
        expect(text()).toContain('Aaron Whitfield');
        continue;
      }
      const chip = panel()?.querySelector('[data-plan]');
      expect(chip?.getAttribute('data-plan'), kind).toBe(kind);
      expect(button('Cancel import'), kind).toBeUndefined();
      if (kind === 'expired') {
        expect(button('Validate again')?.disabled ?? true, kind).toBe(false);
        expect(text(), kind).toContain('The plan expired. Validate again.');
        expect(button('Execute 1 change')?.disabled ?? true, kind).toBe(true);
      } else {
        expect(button('Import again'), kind).toBeTruthy();
        expect(button('Validate again'), kind).toBeUndefined();
      }
    }
  });

  it('gives a current refusal precedence to source-expired and shows one scope notice (finding D)', async () => {
    const sourceExpired = () =>
      new Response(JSON.stringify({ reason: 'source-expired' }), {
        status: 410,
      });
    const scopeReport = () =>
      new Response(JSON.stringify({ reason: 'scope-changed' }), {
        status: 409,
      });

    // Report 409 scope-changed: all three views render one notice, then source-expired wins.
    const reportScoped = setup({
      actions: IMPORT_ACTIONS,
      importReport: () => scopeReport(),
      importRevalidate: sourceExpired,
    });
    reportScoped.store.openLanding('IMP-001');
    await settle(reportScoped.render, 10);
    const alerts = [
      ...(reportScoped.panel()?.querySelectorAll('[role="alert"]') ?? []),
    ].filter((element) =>
      element.textContent?.includes(
        'Your access changed after this check. Check the file again.',
      ),
    );
    expect(alerts).toHaveLength(1);
    expect(reportScoped.button('Validate again')?.disabled ?? true).toBe(false);
    reportScoped.button('Validate again')?.click();
    await settle(reportScoped.render, 8);
    expect(reportScoped.text()).toContain(
      'The uploaded file is no longer available. Import the file again.',
    );
    expect(reportScoped.button('Import again'), 'report').toBeTruthy();
    expect(reportScoped.button('Validate again'), 'report').toBeUndefined();

    // Execute 409 scope-changed and category-changed: source-expired wins after Validate again.
    for (const reason of ['scope-changed', 'category-changed'] as const) {
      const executed = setup({
        actions: IMPORT_ACTIONS,
        importExecute: () =>
          new Response(JSON.stringify({ reason }), { status: 409 }),
        importRevalidate: sourceExpired,
      });
      executed.store.openLanding('IMP-001');
      await settle(executed.render, 8);
      executed.button('Execute 1 change')?.click();
      await settle(executed.render, 4);
      const input = executed.panel()?.querySelector<HTMLInputElement>('input');
      if (!input) throw new Error('No confirm phrase input.');
      input.value = 'SUSPEND';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await settle(executed.render, 4);
      executed.button('Execute 1 change')?.click();
      await settle(executed.render, 8);
      expect(executed.store.executeScopeChanged(), reason).toBe(true);
      expect(executed.button('Validate again')?.disabled ?? true, reason).toBe(
        false,
      );
      executed.button('Validate again')?.click();
      await settle(executed.render, 8);
      expect(executed.text(), reason).toContain(
        'The uploaded file is no longer available. Import the file again.',
      );
      expect(executed.button('Import again'), reason).toBeTruthy();
      expect(executed.button('Validate again'), reason).toBeUndefined();
    }
  });

  it('renders no rows, links or plan buttons during a held reread and shows failed read notices (finding F)', async () => {
    let hold = false;
    let release: (value: Response) => void = () => undefined;
    const prior = importDetail();
    const { store, render, panel, button, text } = setup({
      actions: IMPORT_ACTIONS,
      respond: (path) => {
        if (path === '/api/jobs/IMP-001' && hold) {
          return new Promise<Response>((resolve) => {
            release = resolve;
          });
        }
        return undefined;
      },
    });
    store.openLanding('IMP-001');
    await settle(render, 8);
    expect(button('Cancel import')?.disabled).toBe(false);
    expect(panel()?.querySelector('.report-table tbody tr')).not.toBeNull();
    // Close and reopen while the current detail read is held.
    hold = true;
    store.close();
    await render();
    expect(store.open()).toBe(false);
    store.openImport();
    await settle(render, 6);
    expect(store.open()).toBe(true);
    expect(text()).not.toContain('Aaron Whitfield');
    expect(panel()?.querySelector('.report-table tbody tr')).toBeNull();
    expect(panel()?.querySelector('.report-table a[href]')).toBeNull();
    expect(button('Cancel import')).toBeUndefined();
    expect(button('Execute 1 change')).toBeUndefined();
    release(Response.json(prior));
    await settle(render, 8);
    expect(panel()?.querySelector('.report-table tbody tr')).not.toBeNull();
    expect(button('Cancel import')?.disabled).toBe(false);
    expect(button('Execute 1 change')?.disabled).toBe(false);

    // Failed rereads show their sentence and hide plan buttons and links.
    for (const testCase of [
      { name: 'network', answer: () => Promise.reject(new Error('offline')) },
      {
        name: '403',
        answer: () => Response.json({ reason: 'forbidden' }, { status: 403 }),
      },
      {
        name: '404',
        answer: () =>
          Response.json({ reason: 'job-not-found' }, { status: 404 }),
      },
      {
        name: 'scope',
        answer: () =>
          Response.json({ reason: 'scope-changed' }, { status: 409 }),
      },
    ] as const) {
      let failing = false;
      const failed = setup({
        actions: IMPORT_ACTIONS,
        respond: (path) => {
          if (failing && path === '/api/jobs/IMP-001') {
            return testCase.answer() as Response | Promise<Response>;
          }
          return undefined;
        },
      });
      failed.store.openLanding('IMP-001');
      await settle(failed.render, 8);
      expect(failed.button('Cancel import')?.disabled, testCase.name).toBe(
        false,
      );
      const initialRows =
        failed.panel()?.querySelectorAll('.report-table tbody tr').length ?? 0;
      expect(initialRows, testCase.name).toBeGreaterThan(0);
      failing = true;
      failed.store.openLanding('IMP-001');
      await settle(failed.render, 8);
      expect(failed.panel(), testCase.name).not.toBeNull();
      const remainingRows =
        failed.panel()?.querySelectorAll('.report-table tbody tr').length ?? 0;
      expect(remainingRows, `${testCase.name} rows`).toBe(
        testCase.name === 'network' ? initialRows : 0,
      );
      const planActions = [
        ...(failed.panel()?.querySelectorAll<HTMLButtonElement>('button') ??
          []),
      ].filter((candidate) =>
        [
          'Cancel import',
          'Execute 1 change',
          'Validate again',
          'Import again',
        ].includes(candidate.textContent?.replace(/\s+/g, ' ').trim() ?? ''),
      );
      for (const action of planActions) {
        expect(action.disabled, `${testCase.name} ${action.textContent}`).toBe(
          true,
        );
      }
      const downloadLinks = [
        ...(failed.panel()?.querySelectorAll('a,button') ?? []),
      ].filter((element) =>
        element.textContent?.includes('Download rejected rows'),
      );
      expect(downloadLinks, testCase.name).toHaveLength(0);
      expect(
        failed.text().includes('The import state is unavailable.') ||
          failed
            .text()
            .includes(
              'Cannot reach Campus Commander. The import state may be out of date.',
            ) ||
          failed.text().includes('Your access changed'),
        testCase.name,
      ).toBe(true);
      // Tabs stay usable on a network fault and are unavailable for a refused job read.
      const tabButtons = [
        ...(failed
          .panel()
          ?.querySelectorAll<HTMLButtonElement>('.report-tabs button') ?? []),
      ];
      expect(tabButtons.length, testCase.name).toBeGreaterThan(0);
      const reportReads = () =>
        failed.request.mock.calls.filter(([path]) =>
          String(path).includes('/report'),
        ).length;
      if (testCase.name === 'network') {
        expect(
          tabButtons.some(
            (tab) => tab.getAttribute('aria-disabled') === 'true',
          ),
          testCase.name,
        ).toBe(false);
        tabButtons
          .find((tab) => (tab.textContent ?? '').includes('Rejected'))
          ?.click();
        await settle(failed.render, 6);
        expect(failed.store.reportView(), testCase.name).toBe('rejected');
        expect(
          tabButtons.find((tab) => (tab.textContent ?? '').includes('Rejected'))
            ?.className,
          testCase.name,
        ).toContain('mdc-tab--active');
      } else {
        expect(
          tabButtons.every(
            (tab) => tab.getAttribute('aria-disabled') === 'true',
          ),
          testCase.name,
        ).toBe(true);
        const before = reportReads();
        tabButtons
          .find((tab) => (tab.textContent ?? '').includes('Rejected'))
          ?.click();
        await settle(failed.render, 4);
        expect(failed.store.reportView(), testCase.name).toBe('proposed');
        expect(reportReads(), testCase.name).toBe(before);
        expect(failed.text(), testCase.name).not.toContain(
          'No row needs an update.',
        );
        expect(alertTexts(failed.panel()), testCase.name).toEqual([
          'The import state is unavailable.',
        ]);
      }
    }
  });

  it('keeps the plan open and shows sentences for report-not-ready and nothing-to-run (finding F)', async () => {
    // report-not-ready replaces the report with the sentence and hides plan buttons.
    const ready = setup({
      actions: IMPORT_ACTIONS,
      importReport: () =>
        new Response(
          JSON.stringify({ reason: 'report-not-ready', status: 'running' }),
          { status: 409 },
        ),
    });
    ready.store.openLanding('IMP-001');
    await settle(ready.render, 10);
    expect(ready.text()).toContain('The report is unavailable. Try again.');
    expect(ready.button('Cancel import')).toBeUndefined();
    expect(ready.button('Execute 1 change')).toBeUndefined();

    const nothing = setup({
      actions: IMPORT_ACTIONS,
      importExecute: () =>
        new Response(JSON.stringify({ reason: 'nothing-to-run' }), {
          status: 409,
        }),
    });
    nothing.store.openLanding('IMP-001');
    await settle(nothing.render, 8);
    nothing.button('Execute 1 change')?.click();
    await settle(nothing.render, 4);
    const input = nothing.panel()?.querySelector<HTMLInputElement>('input');
    if (!input) throw new Error('No confirm phrase input.');
    input.value = 'SUSPEND';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await settle(nothing.render, 4);
    nothing.button('Execute 1 change')?.click();
    await settle(nothing.render, 8);
    expect(nothing.text()).toContain(
      'Nothing is left to run. The plan stays open.',
    );
    expect(nothing.store.plan()?.state).toBe('open');
    expect(nothing.button('Back to review')).toBeTruthy();
  });

  it('shows failed and stopped validation with reasons, notes and Import again (finding 5)', async () => {
    const failedDetail = importDetail({
      status: 'failed',
      finishedAt: new Date().toISOString(),
      plan: null,
      failure: 'storage-unavailable',
      importSummary: {
        mode: 'sync-changes',
        planState: null,
        proposed: 0,
        rejected: 0,
        refusal: null,
      },
      importSource: {
        name: 'users.csv',
        sourceType: 'csv',
        sizeBytes: 120,
        rowsRead: 0,
        candidateRows: 0,
        tabTitle: null,
        refusalText: null,
      },
    });
    const failed = setup({
      actions: IMPORT_ACTIONS,
      importDetail: failedDetail,
    });
    failed.store.openLanding('IMP-001');
    await settle(failed.render, 8);
    expect(failed.store.step()).toBe('validation');
    expect(failed.text()).toContain('No report');
    expect(failed.text()).toContain(
      'Campus Commander could not store the validation report.',
    );
    expect(failed.text()).toContain('Import the file again.');
    expect(failed.text()).toContain(
      'Validation stopped before any row check. No report and no plan exist. Nothing reached Google.',
    );
    expect(
      failed.panel()?.querySelector('.action-note.error[role="alert"]'),
    ).not.toBeNull();
    expect(failed.button('Stop validation')).toBeUndefined();
    expect(failed.button('Close')?.disabled ?? true).toBe(false);
    expect(failed.button('Import again')?.disabled ?? true).toBe(false);
    failed.button('Import again')?.click();
    await settle(failed.render, 4);
    expect(failed.store.step()).toBe('import');
    expect(failed.panel()?.querySelector('input[type="file"]')).not.toBeNull();

    const stoppedDetail = importDetail({
      status: 'cancelled',
      finishedAt: new Date().toISOString(),
      plan: null,
      cancelRequest: {
        by: { id: PERSON, displayName: 'Ada Admin' },
        at: new Date().toISOString(),
      },
      phase: { name: 'refresh', done: 3, total: 10 },
      importSummary: {
        mode: 'sync-changes',
        planState: null,
        proposed: 0,
        rejected: 0,
        refusal: null,
      },
      importSource: {
        name: 'users.csv',
        sourceType: 'csv',
        sizeBytes: 120,
        rowsRead: 3,
        candidateRows: 10,
        tabTitle: null,
        refusalText: null,
      },
    });
    const stopped = setup({
      actions: IMPORT_ACTIONS,
      importDetail: stoppedDetail,
    });
    stopped.store.openLanding('IMP-001');
    await settle(stopped.render, 8);
    expect(stopped.store.step()).toBe('validation');
    expect(stopped.text()).toContain('No report');
    expect(stopped.text()).toContain(
      'Validation stopped. No report and no plan exist. Nothing reached Google.',
    );
    expect(stopped.text()).toContain('Cancellation requested by Ada Admin');
    expect(stopped.text()).toContain(
      'The 3 user reads that finished before the stop stay stored.',
    );
    expect(stopped.button('Stop validation')).toBeUndefined();
    expect(stopped.button('Import again')?.disabled ?? true).toBe(false);
    stopped.button('Import again')?.click();
    await settle(stopped.render, 4);
    expect(stopped.store.step()).toBe('import');
  });

  it('stops a validation before the upload receipt and cancels once the receipt arrives (finding 5)', async () => {
    const running = importDetail({
      status: 'running',
      finishedAt: null,
      plan: null,
      importSummary: {
        mode: 'sync-all-rows',
        planState: null,
        proposed: 0,
        rejected: 0,
        refusal: null,
      },
      importSource: {
        name: 'users.csv',
        sourceType: 'csv',
        sizeBytes: 120,
        rowsRead: 0,
        candidateRows: 0,
        tabTitle: null,
        refusalText: null,
      },
    });
    let holdUpload = true;
    let releaseUpload: (value: Response) => void = () => undefined;
    const { store, render, panel, button, request } = setup({
      actions: IMPORT_ACTIONS,
      respond: (path) => {
        if (path.startsWith('/api/users/imports?') && holdUpload)
          return new Promise<Response>((resolve) => {
            releaseUpload = resolve;
          });
        if (path === '/api/jobs/IMP-001/cancel')
          return Response.json({ status: 'cancel-accepted' });
        if (path === '/api/jobs/IMP-001') return Response.json(running);
        return undefined;
      },
    });
    store.openImport();
    await render();
    chooseMode(panel(), 'Sync all rows');
    await settle(render);
    const file = fileOf(noChecksum, 'users.csv');
    await store.chooseImportFile(file);
    await settle(render);
    expect(button('Start validation')?.disabled).toBe(false);
    button('Start validation')?.click();
    await settle(render, 3);
    expect(store.step()).toBe('validation');
    expect(
      request.mock.calls.filter(([path]) => String(path).endsWith('/cancel')),
    ).toHaveLength(0);
    const stop = button('Stop validation');
    expect(stop?.disabled).toBe(false);
    stop?.click();
    await settle(render, 3);
    expect(
      request.mock.calls.filter(([path]) => String(path).endsWith('/cancel')),
    ).toHaveLength(0);
    expect(store.stopRequested()).toBe(true);
    holdUpload = false;
    releaseUpload(
      Response.json(
        {
          jobId: JOB,
          displayId: 'IMP-001',
          status: 'accepted',
          mode: 'sync-all-rows',
          name: 'users.csv',
          sizeBytes: 120,
        },
        { status: 201 },
      ),
    );
    await settle(render, 10);
    expect(
      request.mock.calls.filter(([path]) => String(path).endsWith('/cancel')),
    ).toHaveLength(1);
    expect(store.stopRequested()).toBe(false);
    expect(store.step()).toBe('validation');
  });

  it('disables Execute and sends nothing when the plan expires while confirmation is open (guard 13)', async () => {
    const { store, render, panel, button, text, request } = setup({
      actions: IMPORT_ACTIONS,
    });
    store.openLanding('IMP-001');
    await settle(render, 8);
    button('Execute 1 change')?.click();
    await settle(render, 4);
    expect(store.step()).toBe('confirm');
    const input = panel()?.querySelector<HTMLInputElement>('input');
    if (!input) throw new Error('No confirm phrase input.');
    input.value = 'SUSPEND';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await settle(render, 4);
    expect(button('Execute 1 change')?.disabled).toBe(false);
    store.plan.set({
      ...store.plan()!,
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });
    await settle(render, 4);
    expect(store.step()).toBe('confirm');
    expect(text()).toContain('Expired');
    const confirm = button('Execute 1 change');
    expect(confirm?.disabled).toBe(true);
    confirm?.click();
    await settle(render, 4);
    expect(
      request.mock.calls.filter(([path]) => String(path).endsWith('/execute')),
    ).toHaveLength(0);
  });

  it('keeps the selected Not run tab, reasons, row pager and current user totals across a held late detail (findings 5 and 3332)', async () => {
    const pendingUsers = {
      all: 10,
      succeeded: 0,
      failed: 0,
      unknown: 0,
      skipped: 0,
      cancelled: 0,
      pending: 10,
    };
    const pendingChanges = {
      ...pendingUsers,
      all: 14,
      pending: 14,
    };
    const finishedUsers = {
      all: 10,
      succeeded: 8,
      failed: 1,
      unknown: 1,
      skipped: 0,
      cancelled: 0,
      pending: 0,
    };
    const pendingAll = {
      view: 'all',
      page: 0,
      pageCount: 2,
      total: 14,
      rows: resultsAllRows.map((row) => ({
        ...row,
        outcome: 'pending',
        failureText: null,
      })),
      totals: { users: pendingUsers, changes: pendingChanges },
    };
    const emptyFailed = {
      view: 'failed',
      page: 0,
      pageCount: 1,
      total: 0,
      rows: [],
      totals: { users: pendingUsers, changes: pendingChanges },
    };
    const finishedAll = {
      view: 'all',
      page: 0,
      pageCount: 2,
      total: 14,
      rows: resultsAllRows,
      totals: {
        users: finishedUsers,
        changes: resultsOutcomeCounts,
      },
    };
    const finishedFailed = {
      view: 'failed',
      page: 0,
      pageCount: 1,
      total: 3,
      rows: resultsAllRows.filter((row) =>
        ['failed', 'unknown'].includes(row.outcome),
      ),
      totals: {
        users: finishedUsers,
        changes: resultsOutcomeCounts,
      },
    };
    const runningDetail = (): JobDetail => {
      const base = executedImportDetail(importPlan('executed'), 2);
      return {
        ...base,
        revision: 4,
        status: 'running',
        finishedAt: null,
        executionCounts: {
          succeeded: 0,
          failed: 0,
          unknown: 0,
          skipped: 0,
          expired: 0,
          cancelled: 0,
          pending: 14,
          notRun: 2,
        },
        planJobs: (base.planJobs ?? []).map((job) => ({
          ...job,
          status: 'running',
          finishedAt: null,
          progress: {
            ...job.progress,
            total: 14,
            succeeded: 0,
            failed: 0,
            unknown: 0,
            pending: 14,
          },
        })),
      };
    };
    let finished = false;
    let holdDetail = false;
    let releaseDetail: (value: Response) => void = () => undefined;
    const { store, render, panel, text } = setup({
      actions: IMPORT_ACTIONS,
      importReport: (view) =>
        view === 'not-run' ? notRunRowsReport() : importReport(view),
      importResults: (view) =>
        finished
          ? view === 'failed'
            ? finishedFailed
            : finishedAll
          : view === 'failed'
            ? emptyFailed
            : pendingAll,
      respond: (path) => {
        if (path === '/api/jobs/IMP-001') {
          if (holdDetail)
            return new Promise<Response>((resolve) => {
              releaseDetail = resolve;
            });
          return Response.json(
            finished ? executedResultsAt(5, 1) : runningDetail(),
          );
        }
        return undefined;
      },
    });
    store.openLanding('IMP-001');
    await settle(render, 12);
    await settle(render, 6);
    expect(store.step()).toBe('results');
    const findNotRun = () =>
      [
        ...(panel()?.querySelectorAll<HTMLButtonElement>(
          '.report-tabs button',
        ) ?? []),
      ].find((tab) => tab.textContent?.includes('Not run'));
    expect(findNotRun()).toBeTruthy();
    findNotRun()?.click();
    await settle(render, 8);
    expect(store.reportView()).toBe('not-run');
    expect(text()).toContain('0 of 10 users complete · 10 pending');
    holdDetail = true;
    vi.useFakeTimers();
    emitJob(store, 5);
    await vi.advanceTimersByTimeAsync(250);
    vi.useRealTimers();
    await settle(render, 3);
    expect(store.reportView()).toBe('not-run');
    finished = true;
    releaseDetail(Response.json(executedResultsAt(5, 1)));
    await settle(render, 12);
    await settle(render, 8);
    expect(store.reportView()).toBe('not-run');
    expect(text()).toContain('Value changed after validation');
    expect(text()).toContain('Value already matches');
    expect(text()).toContain('Rows 1–2 of 2 rows');
    expect(findNotRun()?.className).toContain('mdc-tab--active');
    // Finding 3332: the finished Failed page supplies the current job-wide user totals,
    // although the Not run page has none. The band shows them and no pending count.
    expect(text()).toContain('10 users: 8 succeeded · 1 failed · 1 unknown');
    expect(text()).not.toContain('10 pending');
  });

  it('reconciles Cancel and Execute outcomes in the rendered dialog after reentry (finding 1)', async () => {
    // Cancel success with Back/Forward before the POST reply and a held post-outcome detail.
    let releaseCancel: (value: Response) => void = () => undefined;
    let releasePostDetail: (value: Response) => void = () => undefined;
    let stage: 'pre' | 'post' = 'pre';
    let reads = 0;
    const cancel = setup({
      actions: IMPORT_ACTIONS,
      respond: (path) => {
        if (path === '/api/users/imports/IMP-001/cancel')
          return new Promise<Response>((resolve) => {
            releaseCancel = resolve;
          });
        if (path === '/api/jobs/IMP-001') {
          reads += 1;
          if (stage === 'post')
            return new Promise<Response>((resolve) => {
              releasePostDetail = resolve;
            });
        }
        return undefined;
      },
    });
    cancel.store.openLanding('IMP-001');
    await settle(cancel.render, 8);
    expect(reads).toBe(1);
    cancel.button('Cancel import')?.click();
    await settle(cancel.render, 3);
    expect(
      cancel.request.mock.calls.filter(([path]) =>
        String(path).endsWith('/cancel'),
      ),
    ).toHaveLength(1);
    cancel.store.abandonLanding();
    cancel.store.openLanding('IMP-001');
    await settle(cancel.render, 6);
    expect(reads).toBe(2);
    expect(cancel.button('Cancel import')?.disabled).toBe(true);
    expect(cancel.button('Execute 1 change')?.disabled).toBe(true);
    const cancelled = {
      ...importPlan(),
      revision: 2,
      state: 'cancelled' as const,
      changedBy: { id: PERSON, displayName: 'Ada Admin' },
      changedAt: new Date().toISOString(),
    };
    stage = 'post';
    releaseCancel(Response.json({ plan: cancelled }));
    await settle(cancel.render, 4);
    expect(reads).toBe(3);
    releasePostDetail(
      Response.json(
        importDetail({
          plan: cancelled,
          importSummary: {
            mode: 'sync-changes',
            planState: 'cancelled',
            proposed: 1,
            rejected: 0,
            refusal: null,
          },
        }),
      ),
    );
    await settle(cancel.render, 10);
    expect(cancel.store.plan()?.state).toBe('cancelled');
    expect(
      cancel.panel()?.querySelector('[data-plan]')?.getAttribute('data-plan'),
    ).toBe('cancelled');
    expect(cancel.button('Import again')).toBeTruthy();
    expect(cancel.button('Cancel import')).toBeUndefined();

    // Execute category-changed after Escape and Bulk Actions -> Import before the reply.
    let releaseExecute: (value: Response) => void = () => undefined;
    let releaseExecuteDetail: (value: Response) => void = () => undefined;
    let execStage: 'pre' | 'post' = 'pre';
    let execReads = 0;
    const execute = setup({
      actions: IMPORT_ACTIONS,
      importReport: (view) =>
        view === 'proposed' ? moveReport() : importReport(view),
      respond: (path) => {
        if (path === '/api/users/imports/IMP-001/execute')
          return new Promise<Response>((resolve) => {
            releaseExecute = resolve;
          });
        if (path === '/api/jobs/IMP-001') {
          execReads += 1;
          if (execStage === 'post')
            return new Promise<Response>((resolve) => {
              releaseExecuteDetail = resolve;
            });
        }
        return undefined;
      },
    });
    execute.store.openLanding('IMP-001');
    await settle(execute.render, 8);
    execute.button('Execute 1 change')?.click();
    await settle(execute.render, 4);
    expect(execute.store.step()).toBe('confirm');
    execute.button('Execute 1 change')?.click();
    await settle(execute.render, 3);
    expect(
      execute.request.mock.calls.filter(([path]) =>
        String(path).endsWith('/execute'),
      ),
    ).toHaveLength(1);
    execute.store.close();
    await execute.render();
    expect(execute.store.open()).toBe(false);
    execute.store.openImport();
    await settle(execute.render, 6);
    expect(execute.store.step()).toBe('confirm');
    expect(execReads).toBe(2);
    execStage = 'post';
    releaseExecute(
      Response.json({ reason: 'category-changed' }, { status: 409 }),
    );
    await settle(execute.render, 4);
    expect(execReads).toBe(3);
    releaseExecuteDetail(Response.json(importDetail()));
    await settle(execute.render, 10);
    expect(execute.store.step()).toBe('report');
    expect(execute.text()).toContain(
      'The attributes changed after this check. Check the file again.',
    );
    expect(execute.button('Validate again')?.disabled ?? true).toBe(false);
    expect(execute.button('Execute 1 change')?.disabled ?? true).toBe(true);
    const notices = [
      ...(execute.panel()?.querySelectorAll('[role="alert"]') ?? []),
    ].filter((element) =>
      element.textContent?.includes(
        'The attributes changed after this check. Check the file again.',
      ),
    );
    expect(notices).toHaveLength(1);
  });

  it('clears rows, links and plan buttons when a background report tab refuses, in both orders (finding 2)', async () => {
    const proposedRows = [
      {
        row: 2,
        userId: 'u-1',
        userName: 'Aaron Whitfield',
        primaryEmail: 'aaron@example.org',
        googleRole: null,
        changes: [
          { type: 'status', currentValue: 'active', newValue: 'suspended' },
        ],
        reasons: [],
        warnings: [],
        notRun: null,
      },
      {
        row: 3,
        userId: 'u-2',
        userName: 'Aiden Murphy',
        primaryEmail: 'aiden@example.org',
        googleRole: null,
        changes: [
          { type: 'status', currentValue: 'active', newValue: 'suspended' },
        ],
        reasons: [],
        warnings: [],
        notRun: null,
      },
    ];
    const rejectedRows = [
      {
        row: 4,
        userId: 'u-3',
        userName: 'Alex Chen',
        primaryEmail: 'alex@example.org',
        googleRole: null,
        changes: [],
        reasons: [
          {
            code: 'user-id-duplicate',
            column: 'User ID',
            submittedValue: 'u-3',
            text: 'Another row uses this User ID.',
          },
        ],
        warnings: [],
        notRun: null,
      },
    ];
    const warningRows = [
      {
        row: 5,
        userId: 'u-4',
        userName: 'Avery Patel',
        primaryEmail: 'avery@example.org',
        googleRole: null,
        changes: [
          { type: 'status', currentValue: 'active', newValue: 'suspended' },
        ],
        reasons: [],
        warnings: [
          'This user is a Google administrator. Review the change before you execute.',
        ],
        notRun: null,
      },
    ];
    const reportOf = (view: string) =>
      importReport(view, {
        total:
          view === 'proposed'
            ? 2
            : view === 'rejected' || view === 'warnings'
              ? 1
              : 0,
        pageCount: 1,
        rows:
          view === 'proposed'
            ? proposedRows
            : view === 'rejected'
              ? rejectedRows
              : view === 'warnings'
                ? warningRows
                : [],
        counts: {
          rows: 3,
          unchanged: 0,
          noChangeNeeded: 0,
          proposed: 2,
          rejected: 1,
        },
        summary: {
          changes: 4,
          attributeChanges: 0,
          attributeUsers: 0,
          moves: 0,
          reactivations: 0,
          suspensions: 4,
          googleAdministrators: 1,
          suspendedAdministrators: 1,
          suspendedNames: ['Aaron Whitfield', 'Aiden Murphy', 'Avery Patel'],
        },
      });
    const refusalOf = (code: '403' | '404' | 'scope') =>
      code === '403'
        ? Response.json({ reason: 'forbidden' }, { status: 403 })
        : code === '404'
          ? Response.json({ reason: 'job-not-found' }, { status: 404 })
          : Response.json({ reason: 'scope-changed' }, { status: 409 });
    for (const scenario of [
      {
        view: 'warnings',
        code: '403' as const,
        order: 'refusal-held' as const,
        notice: 'You do not have permission to read this import.',
      },
      {
        view: 'proposed',
        code: 'scope' as const,
        order: 'sibling-held' as const,
        notice: 'Your access changed after this check. Check the file again.',
      },
    ]) {
      let refreshing = false;
      let releaseRefusal: (value: Response) => void = () => undefined;
      let releaseSibling: (value: Response) => void = () => undefined;
      const label = `${scenario.view} ${scenario.code} ${scenario.order}`;
      const dialog = setup({
        actions: IMPORT_ACTIONS,
        respond: (path) => {
          if (path === '/api/jobs/IMP-001' && refreshing)
            return Response.json(importDetail({ revision: 5 }));
          if (path.startsWith('/api/users/imports/IMP-001/report')) {
            const url = new URL(path, 'http://x');
            const view = url.searchParams.get('view') ?? 'proposed';
            if (!refreshing) return Response.json(reportOf(view));
            if (view === scenario.view && scenario.order === 'refusal-held') {
              return new Promise<Response>((resolve) => {
                releaseRefusal = resolve;
              });
            }
            if (view === scenario.view) return refusalOf(scenario.code);
            if (
              scenario.order === 'sibling-held' &&
              view === (scenario.view === 'proposed' ? 'rejected' : 'proposed')
            ) {
              return new Promise<Response>((resolve) => {
                releaseSibling = resolve;
              });
            }
            return Response.json(reportOf(view));
          }
          return undefined;
        },
      });
      dialog.store.openLanding('IMP-001');
      await settle(dialog.render, 8);
      expect(
        dialog.panel()?.querySelectorAll('.report-table tbody tr').length ?? 0,
        `${label} initial rows`,
      ).toBeGreaterThan(0);
      expect(
        dialog.panel()?.querySelectorAll('.report-table a[href]').length ?? 0,
        `${label} initial links`,
      ).toBeGreaterThan(0);
      expect(
        [...(dialog.panel()?.querySelectorAll('a,button') ?? [])].some(
          (element) => element.textContent?.includes('Download rejected rows'),
        ),
        `${label} initial download`,
      ).toBe(true);
      expect(dialog.button('Cancel import')?.disabled, label).toBe(false);
      expect(dialog.button('Execute 4 changes')?.disabled, label).toBe(false);
      refreshing = true;
      vi.useFakeTimers();
      emitJob(dialog.store, 5);
      await vi.advanceTimersByTimeAsync(250);
      vi.useRealTimers();
      await settle(dialog.render, 6);
      if (scenario.order === 'refusal-held') {
        expect(releaseRefusal, label).toBeDefined();
        releaseRefusal(refusalOf(scenario.code));
        await settle(dialog.render, 10);
      } else {
        expect(releaseSibling, label).toBeDefined();
        expect(dialog.store.reportLines(), `${label} cleared`).toEqual([]);
        releaseSibling(
          Response.json(
            reportOf(scenario.view === 'proposed' ? 'rejected' : 'proposed'),
          ),
        );
        await settle(dialog.render, 10);
      }
      expect(
        dialog.panel()?.querySelectorAll('.report-table tbody tr').length ?? 0,
        `${label} rows`,
      ).toBe(0);
      expect(
        dialog.panel()?.querySelectorAll('.report-table a[href]').length ?? 0,
        `${label} links`,
      ).toBe(0);
      expect(
        [...(dialog.panel()?.querySelectorAll('a,button') ?? [])].filter(
          (element) => element.textContent?.includes('Download rejected rows'),
        ),
        `${label} download`,
      ).toHaveLength(0);
      expect(dialog.button('Cancel import'), label).toBeUndefined();
      const execute = dialog.button('Execute 4 changes');
      if (execute) expect(execute.disabled, label).toBe(true);
      const alerts = [
        ...(dialog.panel()?.querySelectorAll('[role="alert"]') ?? []),
      ].filter((element) => (element.textContent?.trim() ?? '') !== '');
      expect(alerts.length, label).toBe(1);
      expect(alerts[0]?.textContent, label).toContain(scenario.notice);
    }

    // A network failure alone retains the rows with its sentence.
    let refreshing = false;
    const offline = setup({
      actions: IMPORT_ACTIONS,
      importReport: (view) =>
        view === 'proposed' ? moveReport() : importReport(view),
      respond: (path) => {
        if (path === '/api/jobs/IMP-001' && refreshing)
          return Response.json(importDetail({ revision: 5 }));
        if (path.startsWith('/api/users/imports/IMP-001/report') && refreshing)
          throw new Error('offline');
        return undefined;
      },
    });
    offline.store.openLanding('IMP-001');
    await settle(offline.render, 8);
    const rowCount =
      offline.panel()?.querySelectorAll('.report-table tbody tr').length ?? 0;
    expect(rowCount).toBeGreaterThan(0);
    refreshing = true;
    vi.useFakeTimers();
    emitJob(offline.store, 5);
    await vi.advanceTimersByTimeAsync(250);
    vi.useRealTimers();
    await settle(offline.render, 10);
    expect(
      offline.panel()?.querySelectorAll('.report-table tbody tr').length,
    ).toBe(rowCount);
    expect(offline.store.actionError()).toBe('');
  });

  it('ignores duplicate and older job events during a held read on an expired plan (finding 4)', async () => {
    for (const step of ['expired'] as ('review' | 'confirm' | 'expired')[]) {
      const plan =
        step === 'expired'
          ? {
              ...importPlan('open', new Date(Date.now() - 1000).toISOString()),
              state: 'expired' as const,
              revision: 1,
            }
          : importPlan();
      const detailOf = (revision: number) => importDetail({ revision, plan });
      let reads = 0;
      let hold = false;
      let release: (value: Response) => void = () => undefined;
      const dialog = setup({
        actions: IMPORT_ACTIONS,
        importReport: (view) =>
          view === 'proposed'
            ? { ...moveReport(), plan }
            : { ...importReport(view), plan },
        importDetail: detailOf(4),
        respond: (path) => {
          if (path === '/api/jobs/IMP-001') {
            reads += 1;
            if (hold)
              return new Promise<Response>((resolve) => {
                release = resolve;
              });
            return Response.json(detailOf(4));
          }
          return undefined;
        },
      });
      dialog.store.openLanding('IMP-001');
      await settle(dialog.render, 8);
      if (step === 'confirm') {
        dialog.button('Execute 1 change')?.click();
        await settle(dialog.render, 4);
        expect(dialog.store.step(), step).toBe('confirm');
      }
      const control = () =>
        step === 'review'
          ? dialog.button('Cancel import')
          : step === 'confirm'
            ? dialog.button('Execute 1 change')
            : dialog.button('Validate again');
      expect(control()?.disabled, `${step} initial`).toBe(false);
      expect(reads, `${step} initial reads`).toBe(1);
      vi.useFakeTimers();
      emitJob(dialog.store, 4);
      emitJob(dialog.store, 3);
      await vi.advanceTimersByTimeAsync(300);
      vi.useRealTimers();
      await settle(dialog.render, 4);
      expect(reads, `${step} equal/older reads`).toBe(1);
      expect(control()?.disabled, `${step} equal/older`).toBe(false);
      expect(
        dialog.panel()?.querySelectorAll('[role="alert"]').length ?? 0,
        `${step} equal/older alerts`,
      ).toBe(0);
      hold = true;
      vi.useFakeTimers();
      emitJob(dialog.store, 5);
      await vi.advanceTimersByTimeAsync(250);
      vi.useRealTimers();
      await settle(dialog.render, 4);
      expect(reads, `${step} newer reads`).toBe(2);
      expect(control()?.disabled, `${step} held`).toBe(true);
      vi.useFakeTimers();
      emitJob(dialog.store, 4);
      await vi.advanceTimersByTimeAsync(300);
      vi.useRealTimers();
      expect(reads, `${step} redundant during held`).toBe(2);
      hold = false;
      release(Response.json(detailOf(5)));
      await settle(dialog.render, 8);
      expect(control()?.disabled, `${step} restored`).toBe(false);
      expect(dialog.store.actionError(), step).toBe('');
    }
  });

  it('lets a newer report refusal win over an earlier Cancel or Execute outcome in the dialog (finding 1)', async () => {
    // One cancel and one execute outcome cover the rendered template branches. The
    // full action, reply, code and view matrix stays in user-export.store.spec.ts.
    const cases: {
      action: 'cancel' | 'execute';
      reply: 'conflict' | 'expired';
      code: '403' | '404' | 'scope';
      view: 'proposed' | 'rejected' | 'warnings';
    }[] = [
      { action: 'cancel', reply: 'conflict', code: '404', view: 'warnings' },
      { action: 'execute', reply: 'expired', code: 'scope', view: 'warnings' },
    ];
    for (const item of cases) {
      let afterReply = false;
      let detailReads = 0;
      const returnedPlan =
        item.reply === 'expired'
          ? { ...importPlan('expired'), revision: 2 }
          : { ...importPlan(), revision: 2 };
      const dialog = setup({
        actions: IMPORT_ACTIONS,
        importReport: (view) => {
          if (afterReply && view === item.view) {
            return item.code === '403'
              ? Response.json({ reason: 'forbidden' }, { status: 403 })
              : item.code === '404'
                ? Response.json({ reason: 'not-found' }, { status: 404 })
                : Response.json({ reason: 'scope-changed' }, { status: 409 });
          }
          return view === 'proposed' ? moveReport() : importReport(view);
        },
        respond: (path) => {
          if (path === '/api/jobs/IMP-001') {
            detailReads += 1;
            return Response.json(
              importDetail({
                revision: afterReply ? 5 : 4,
                plan: afterReply ? returnedPlan : importPlan(),
                importSummary: {
                  mode: 'sync-changes',
                  planState: afterReply ? returnedPlan.state : 'open',
                  proposed: 1,
                  rejected: 0,
                  refusal: null,
                },
              }),
            );
          }
          if (path.endsWith('/cancel') || path.endsWith('/execute')) {
            afterReply = true;
            return item.reply === 'expired'
              ? Response.json(
                  { reason: 'plan-expired', plan: returnedPlan },
                  { status: 410 },
                )
              : Response.json(
                  { reason: 'plan-conflict', plan: returnedPlan },
                  { status: 409 },
                );
          }
          return undefined;
        },
      });
      dialog.store.openLanding('IMP-001');
      await settle(dialog.render, 8);
      expect(dialog.store.step(), item.action).toBe('report');
      if (item.action === 'cancel') {
        dialog.button('Cancel import')?.click();
      } else {
        dialog.button('Execute 1 change')?.click();
        await settle(dialog.render, 4);
        expect(dialog.store.step()).toBe('confirm');
        dialog.button('Execute 1 change')?.click();
      }
      await settle(dialog.render, 12);
      await settle(dialog.render, 6);
      const label = `${item.action} ${item.reply} ${item.code} ${item.view}`;
      const notice =
        item.code === 'scope'
          ? 'Your access changed after this check. Check the file again.'
          : item.code === '403'
            ? 'You do not have permission to read this import.'
            : 'The import state is unavailable.';
      expect(dialog.store.step(), label).toBe('report');
      expect(dialog.store.reportUnavailable(), label).toBe(true);
      expect(detailReads, label).toBeGreaterThanOrEqual(2);
      expect(alertTexts(dialog.panel()), label).toEqual([notice]);
      expect(dialog.text(), label).not.toContain(
        'The plan changed. Reload the page.',
      );
      expect(dialog.text(), label).not.toContain(
        'The plan expired. Validate again.',
      );
      expect(dialog.text(), label).not.toContain(
        'The plan changed since you opened it. Reload the review, then execute again.',
      );
      expect(dialog.text(), label).not.toContain(
        'The plan expired. Validate the file again.',
      );
      expect(dialog.panel()?.querySelector('[data-plan]'), label).toBeNull();
      expect(dialog.button('Cancel import'), label).toBeUndefined();
      expect(dialog.button('Execute')?.disabled, label).toBe(true);
      expect(dialog.button('Execute 1 change'), label).toBeUndefined();
      if (item.code === 'scope') {
        expect(dialog.button('Validate again')?.disabled, label).toBe(false);
      } else {
        expect(dialog.button('Validate again'), label).toBeUndefined();
      }
      const tabs = [
        ...(dialog
          .panel()
          ?.querySelectorAll<HTMLButtonElement>('.report-tabs button') ?? []),
      ];
      expect(tabs.length, label).toBeGreaterThan(0);
      expect(
        tabs.every((tab) => tab.getAttribute('aria-disabled') === 'true'),
        label,
      ).toBe(true);
      expect(
        tabs.every((tab) => tab.classList.contains('mat-mdc-tab-disabled')),
        label,
      ).toBe(true);
      const rejectedCalls = dialog.request.mock.calls.filter(([path]) =>
        String(path).includes('view=rejected'),
      ).length;
      tabs.find((tab) => (tab.textContent ?? '').includes('Rejected'))?.click();
      await settle(dialog.render, 3);
      expect(dialog.store.reportView(), label).toBe('proposed');
      expect(
        dialog.request.mock.calls.filter(([path]) =>
          String(path).includes('view=rejected'),
        ).length,
        label,
      ).toBe(rejectedCalls);
      expect(
        dialog.panel()?.querySelector('.download-rejected'),
        label,
      ).toBeNull();
    }
  });

  it('shows current result pages and outcomes in the rendered dialog after an Execute refusal (finding 2)', async () => {
    let afterExecute = false;
    let holdAll = true;
    let releaseAll: (value: Response) => void = () => undefined;
    const executeRun = setup({
      actions: IMPORT_ACTIONS,
      importReport: (view) =>
        view === 'proposed'
          ? moveReport()
          : view === 'not-run'
            ? notRunRowsReport()
            : importReport(view),
      importResults: (view) => importResultsPage(view),
      respond: (path) => {
        if (path === '/api/jobs/IMP-001')
          return Response.json(
            afterExecute ? executedResultsDetail(5) : importDetail(),
          );
        if (path === '/api/users/imports/IMP-001/execute') {
          afterExecute = true;
          return Response.json({ reason: 'category-changed' }, { status: 409 });
        }
        if (
          path.startsWith('/api/jobs/CHG-001/user-import-rows') &&
          new URL(path, 'http://x').searchParams.get('view') === 'all' &&
          holdAll
        ) {
          holdAll = false;
          return new Promise<Response>((resolve) => {
            releaseAll = resolve;
          });
        }
        return undefined;
      },
    });
    executeRun.store.openLanding('IMP-001');
    await settle(executeRun.render, 8);
    expect(executeRun.text()).toContain('Aaron Whitfield');
    executeRun.button('Execute 1 change')?.click();
    await settle(executeRun.render, 4);
    expect(executeRun.store.step()).toBe('confirm');
    executeRun.button('Execute 1 change')?.click();
    await settle(executeRun.render, 10);
    expect(executeRun.store.step()).toBe('results');
    expect(executeRun.store.reportLoading()).toBe(true);
    expect(executeRun.text()).not.toContain('Aaron Whitfield');
    expect(executeRun.text()).not.toContain('No row needs an update.');
    releaseAll(Response.json(importResultsPage('all')));
    await settle(executeRun.render, 12);
    await settle(executeRun.render, 6);
    const allCells = resultCells(executeRun.panel());
    expect(allCells).toHaveLength(10);
    expect(allCells.every((cell) => cell !== '')).toBe(true);
    expect(allCells.filter((cell) => cell.includes('Succeeded'))).toHaveLength(
      7,
    );
    expect(allCells.filter((cell) => cell.includes('Failed'))).toHaveLength(2);
    expect(allCells.filter((cell) => cell.includes('Unknown'))).toHaveLength(1);
    expect(executeRun.text()).toContain('All changes 14');
    expect(executeRun.text()).toContain('Failed 3');
    expect(executeRun.text()).toContain('Not run 2');
    const paths = executeRun.request.mock.calls.map(([path]) => String(path));
    expect(
      paths.some((path) => path.includes('/user-import-rows?view=all&page=0')),
    ).toBe(true);
    expect(
      paths.some((path) =>
        path.includes('/user-import-rows?view=failed&page=0'),
      ),
    ).toBe(true);
    expect(
      paths.some((path) => path.includes('/report?view=not-run&page=0')),
    ).toBe(true);
    tabOf(executeRun.panel(), 'Failed')?.click();
    await settle(executeRun.render, 8);
    const failedCells = resultCells(executeRun.panel());
    expect(failedCells).toHaveLength(3);
    expect(failedCells.filter((cell) => cell.includes('Failed'))).toHaveLength(
      2,
    );
    expect(failedCells.filter((cell) => cell.includes('Unknown'))).toHaveLength(
      1,
    );
    expect(tabOf(executeRun.panel(), 'Failed')?.className).toContain(
      'mdc-tab--active',
    );
    tabOf(executeRun.panel(), 'Not run')?.click();
    await settle(executeRun.render, 8);
    expect(resultCells(executeRun.panel())).toHaveLength(2);
    expect(executeRun.text()).toContain('Value changed after validation');
    expect(executeRun.text()).toContain('Value already matches');
    expect(executeRun.text()).toContain('Rows 1–2 of 2 rows');
    expect(alertTexts(executeRun.panel())).toEqual([]);
  });

  it('recovers a refused result page on a fresh current read in the rendered dialog (finding 3)', async () => {
    let fail503 = false;
    for (const item of [
      {
        selected: 'All changes',
        view: 'proposed',
        refuse: 'all',
      },
    ] as {
      selected: string;
      view: 'proposed' | 'not-run';
      refuse: 'all' | 'not-run';
    }[]) {
      let refuse: 'all' | 'failed' | 'not-run' | null = null;
      let detailRevision = 4;
      let chgRevision = 1;
      const dialog = setup({
        actions: IMPORT_ACTIONS,
        importReport: (view) =>
          view === 'not-run' ? notRunRowsReport() : importReport(view),
        importResults: (view) => importResultsPage(view),
        respond: (path) => {
          if (path === '/api/jobs/IMP-001')
            return Response.json(
              executedResultsAt(detailRevision, chgRevision),
            );
          if (path.startsWith('/api/jobs/CHG-001/user-import-rows')) {
            const view =
              new URL(path, 'http://x').searchParams.get('view') === 'failed'
                ? 'failed'
                : 'all';
            if (fail503 && item.view === 'proposed' && view === 'all')
              return Response.json({ reason: 'unavailable' }, { status: 503 });
            if (refuse === 'all' && view === 'all') {
              refuse = null;
              return Response.json({ reason: 'not-found' }, { status: 404 });
            }
            if (refuse === 'failed' && view === 'failed') {
              refuse = null;
              return Response.json({ reason: 'not-found' }, { status: 404 });
            }
            return undefined;
          }
          if (path.startsWith('/api/users/imports/IMP-001/report')) {
            const view =
              new URL(path, 'http://x').searchParams.get('view') ?? 'proposed';
            if (view === 'not-run' && fail503 && item.view === 'not-run')
              return Response.json({ reason: 'unavailable' }, { status: 503 });
            if (view === 'not-run' && refuse === 'not-run') {
              refuse = null;
              return Response.json({ reason: 'not-found' }, { status: 404 });
            }
          }
          return undefined;
        },
      });
      dialog.store.openLanding('IMP-001');
      await settle(dialog.render, 12);
      await settle(dialog.render, 6);
      expect(dialog.store.step()).toBe('results');
      expect(resultCells(dialog.panel())).toHaveLength(10);
      refuse = item.refuse;
      detailRevision = 5;
      chgRevision = 2;
      vi.useFakeTimers();
      emitChg(dialog.store, 2);
      await vi.advanceTimersByTimeAsync(250);
      vi.useRealTimers();
      await settle(dialog.render, 12);
      await settle(dialog.render, 6);
      expect(dialog.store.reportUnavailable()).toBe(true);
      expect(alertTexts(dialog.panel())).toEqual([
        'The import state is unavailable.',
      ]);
      expect(dialog.text()).not.toContain('No row needs an update.');
      expect(resultCells(dialog.panel())).toEqual([]);
      const tabs = [
        ...(dialog
          .panel()
          ?.querySelectorAll<HTMLButtonElement>('.report-tabs button') ?? []),
      ];
      expect(tabs.length).toBeGreaterThan(0);
      expect(
        tabs.every((tab) => tab.getAttribute('aria-disabled') === 'true'),
      ).toBe(true);
      tabOf(dialog.panel(), 'Failed')?.click();
      await settle(dialog.render, 3);
      expect(dialog.store.reportView()).toBe(item.view);
      // A failed recovery read shows one error, never a false zero or empty sentence.
      fail503 = true;
      detailRevision = 6;
      chgRevision = 3;
      vi.useFakeTimers();
      emitChg(dialog.store, 3);
      await vi.advanceTimersByTimeAsync(250);
      vi.useRealTimers();
      await settle(dialog.render, 12);
      await settle(dialog.render, 6);
      expect(dialog.store.reportState(), item.selected).toBe('failed');
      expect(alertTexts(dialog.panel()), item.selected).toEqual([
        'The report is unavailable. Try again.',
      ]);
      expect(dialog.text(), item.selected).not.toContain(
        'No row needs an update.',
      );
      expect(dialog.text(), item.selected).not.toContain('No change failed.');
      expect(
        dialog.panel()?.querySelector('.pager-text')?.textContent?.trim() ?? '',
        item.selected,
      ).toBe('');
      expect(resultCells(dialog.panel()), item.selected).toEqual([]);
      expect(
        tabOf(dialog.panel(), 'Failed')?.getAttribute('aria-disabled'),
        item.selected,
      ).not.toBe('true');
      const beforeRecovery = dialog.request.mock.calls.filter(
        ([path]) =>
          String(path).includes('user-import-rows') ||
          String(path).includes('view=not-run'),
      ).length;
      fail503 = false;
      detailRevision = 7;
      chgRevision = 4;
      vi.useFakeTimers();
      emitChg(dialog.store, 4);
      await vi.advanceTimersByTimeAsync(250);
      vi.useRealTimers();
      await settle(dialog.render, 12);
      await settle(dialog.render, 8);
      expect(dialog.store.reportUnavailable()).toBe(false);
      expect(alertTexts(dialog.panel())).toEqual([]);
      expect(resultCells(dialog.panel())).toHaveLength(
        item.view === 'not-run' ? 2 : 10,
      );
      expect(tabOf(dialog.panel(), item.selected)?.className).toContain(
        'mdc-tab--active',
      );
      expect(
        dialog.request.mock.calls.filter(
          ([path]) =>
            String(path).includes('user-import-rows') ||
            String(path).includes('view=not-run'),
        ).length,
      ).toBeGreaterThan(beforeRecovery);
      detailRevision = 8;
      vi.useFakeTimers();
      emitJob(dialog.store, 8);
      await vi.advanceTimersByTimeAsync(250);
      vi.useRealTimers();
      await settle(dialog.render, 10);
      tabOf(dialog.panel(), 'Failed')?.click();
      await settle(dialog.render, 8);
      expect(dialog.store.reportView()).toBe('failed');
      expect(resultCells(dialog.panel())).toHaveLength(3);
      expect(tabOf(dialog.panel(), 'Failed')?.className).toContain(
        'mdc-tab--active',
      );
    }
    // Failed recovery: a 503 after a 404 is a failed read, never "No change failed."
    // (finding 3315). A genuine empty page and a network fault with rows are distinct.
    let failedPhase: 'rows' | 'refuse' | 'fail' | 'empty' | 'throw' = 'rows';
    let detailRefuse = false;
    let detailRevision = 4;
    let chgRevision = 1;
    const emptyCounts = {
      all: 14,
      succeeded: 14,
      failed: 0,
      unknown: 0,
      skipped: 0,
      cancelled: 0,
      pending: 0,
    };
    const emptyFailed = {
      view: 'failed',
      page: 0,
      pageCount: 1,
      total: 0,
      rows: [],
      totals: { users: emptyCounts, changes: emptyCounts },
    };
    const resultDetail = (
      revision: number,
      changeRevision: number,
      counts: { succeeded: number; failed: number; unknown: number },
    ): JobDetail => {
      const base = executedResultsAt(revision, changeRevision);
      return {
        ...base,
        executionCounts: {
          ...counts,
          skipped: 0,
          expired: 0,
          cancelled: 0,
          pending: 0,
          notRun: 2,
        },
        planJobs: (base.planJobs ?? []).map((job) => ({
          ...job,
          progress: { ...job.progress, total: 14, ...counts, pending: 0 },
        })),
      };
    };
    const failedDialog = setup({
      actions: IMPORT_ACTIONS,
      importReport: (view) =>
        view === 'not-run' ? notRunRowsReport() : importReport(view),
      importResults: (view) =>
        view === 'failed' && failedPhase === 'empty'
          ? emptyFailed
          : importResultsPage(view),
      respond: (path) => {
        if (path === '/api/jobs/IMP-001') {
          if (detailRefuse)
            return Response.json({ reason: 'forbidden' }, { status: 403 });
          return Response.json(
            resultDetail(
              detailRevision,
              chgRevision,
              failedPhase === 'empty'
                ? { succeeded: 14, failed: 0, unknown: 0 }
                : { succeeded: 11, failed: 2, unknown: 1 },
            ),
          );
        }
        if (path.startsWith('/api/jobs/CHG-001/user-import-rows')) {
          const view =
            new URL(path, 'http://x').searchParams.get('view') === 'failed'
              ? 'failed'
              : 'all';
          if (view === 'failed') {
            if (failedPhase === 'refuse')
              return Response.json({ reason: 'not-found' }, { status: 404 });
            if (failedPhase === 'fail')
              return Response.json({ reason: 'unavailable' }, { status: 503 });
            if (failedPhase === 'throw') throw new Error('offline');
          }
        }
        return undefined;
      },
    });
    failedDialog.store.openLanding('IMP-001');
    await settle(failedDialog.render, 12);
    await settle(failedDialog.render, 6);
    expect(failedDialog.store.step()).toBe('results');
    expect(resultCells(failedDialog.panel())).toHaveLength(10);
    tabOf(failedDialog.panel(), 'Failed')?.click();
    await settle(failedDialog.render, 8);
    expect(failedDialog.store.reportView()).toBe('failed');
    expect(resultCells(failedDialog.panel())).toHaveLength(3);
    const bumpFailed = async (next: typeof failedPhase) => {
      failedPhase = next;
      detailRevision += 1;
      chgRevision += 1;
      vi.useFakeTimers();
      emitChg(failedDialog.store, chgRevision);
      await vi.advanceTimersByTimeAsync(250);
      vi.useRealTimers();
      await settle(failedDialog.render, 12);
      await settle(failedDialog.render, 6);
    };
    await bumpFailed('refuse');
    expect(failedDialog.store.reportState()).toBe('refused');
    expect(resultCells(failedDialog.panel())).toEqual([]);
    expect(alertTexts(failedDialog.panel())).toEqual([
      'The import state is unavailable.',
    ]);
    expect(failedDialog.text()).not.toContain('No change failed.');
    await bumpFailed('fail');
    expect(failedDialog.store.reportState()).toBe('failed');
    expect(resultCells(failedDialog.panel())).toEqual([]);
    expect(alertTexts(failedDialog.panel())).toEqual([
      'The report is unavailable. Try again.',
    ]);
    expect(failedDialog.text()).not.toContain('No change failed.');
    expect(failedDialog.text()).not.toContain('No row needs an update.');
    expect(
      failedDialog.panel()?.querySelector('.pager-text')?.textContent?.trim() ??
        '',
    ).toBe('');
    expect(tabOf(failedDialog.panel(), 'Failed')?.className).toContain(
      'mdc-tab--active',
    );
    expect(
      (tabOf(failedDialog.panel(), 'Failed')?.textContent ?? '')
        .replace(/\s+/g, ' ')
        .trim(),
    ).toBe('Failed');
    await bumpFailed('rows');
    expect(failedDialog.store.reportState()).toBe('ready');
    expect(alertTexts(failedDialog.panel())).toEqual([]);
    expect(
      resultCells(failedDialog.panel())
        .map((cell) => cell.split(' ')[0])
        .sort(),
    ).toEqual(['Failed', 'Failed', 'Unknown']);
    expect(tabOf(failedDialog.panel(), 'Failed')?.className).toContain(
      'mdc-tab--active',
    );
    expect(
      (tabOf(failedDialog.panel(), 'Failed')?.textContent ?? '')
        .replace(/\s+/g, ' ')
        .trim(),
    ).toBe('Failed 3');
    // A network fault alone keeps the readable rows and shows its one notice.
    await bumpFailed('throw');
    expect(failedDialog.store.reportState()).toBe('failed');
    expect(resultCells(failedDialog.panel())).toHaveLength(3);
    expect(alertTexts(failedDialog.panel())).toEqual([
      'Cannot reach Campus Commander. The import state may be out of date.',
    ]);
    expect(failedDialog.text()).not.toContain('No change failed.');
    await bumpFailed('rows');
    expect(resultCells(failedDialog.panel())).toHaveLength(3);
    expect(alertTexts(failedDialog.panel())).toEqual([]);
    // A successful empty Failed page is the one state that says "No change failed."
    await bumpFailed('empty');
    expect(failedDialog.store.reportState()).toBe('ready');
    expect(resultCells(failedDialog.panel())).toEqual([]);
    expect(alertTexts(failedDialog.panel())).toEqual([]);
    expect(failedDialog.text()).toContain('No change failed.');
    expect(
      failedDialog.panel()?.querySelector('.pager-text')?.textContent?.trim(),
    ).toBe('0 changes');
    // 3317: a refused job read disables the inert tabs and shows one error, not an empty state.
    detailRefuse = true;
    await bumpFailed('rows');
    expect(failedDialog.store.reportState()).toBe('refused');
    expect(resultCells(failedDialog.panel())).toEqual([]);
    expect(alertTexts(failedDialog.panel())).toEqual([
      'The import state is unavailable.',
    ]);
    expect(failedDialog.text()).not.toContain('No row needs an update.');
    expect(failedDialog.text()).not.toContain('No change failed.');
    const disabledTabs = [
      ...(failedDialog
        .panel()
        ?.querySelectorAll<HTMLButtonElement>('.report-tabs button') ?? []),
    ];
    expect(disabledTabs.length).toBeGreaterThan(0);
    expect(
      disabledTabs.every((tab) => tab.getAttribute('aria-disabled') === 'true'),
    ).toBe(true);
    const beforeRefusedClick = failedDialog.request.mock.calls.length;
    tabOf(failedDialog.panel(), 'Failed')?.click();
    await settle(failedDialog.render, 3);
    expect(failedDialog.request.mock.calls.length).toBe(beforeRefusedClick);
    expect(failedDialog.store.reportView()).toBe('proposed');
    detailRefuse = false;
    detailRevision += 1;
    chgRevision += 1;
    failedDialog.store.close();
    await settle(failedDialog.render, 4);
    failedDialog.store.openImport();
    await settle(failedDialog.render, 12);
    await settle(failedDialog.render, 6);
    expect(failedDialog.store.reportState()).toBe('ready');
    expect(alertTexts(failedDialog.panel())).toEqual([]);
    expect(resultCells(failedDialog.panel())).toHaveLength(10);

    // Findings 3324 and 3325: consistent running and finished answers. A genuinely empty
    // Failed page gains outcomes on the Failed tab click before the next event, and a failed
    // Failed count read never leaves the earlier zero beside the new outcomes.
    const pendingCounts = {
      all: 14,
      succeeded: 0,
      failed: 0,
      unknown: 0,
      skipped: 0,
      cancelled: 0,
      pending: 14,
    };
    const emptyFailedRunning = {
      view: 'failed',
      page: 0,
      pageCount: 1,
      total: 0,
      rows: [],
      totals: { users: pendingCounts, changes: pendingCounts },
    };
    const pendingAll = {
      view: 'all',
      page: 0,
      pageCount: 2,
      total: 14,
      rows: resultsAllRows.map((row) => ({
        ...row,
        outcome: 'pending',
        failureText: null,
      })),
      totals: { users: pendingCounts, changes: pendingCounts },
    };
    const resultsDetailAt = (
      revision: number,
      changeRevision: number,
      state: 'running' | 'finished',
    ): JobDetail => {
      const base = executedResultsAt(revision, changeRevision);
      const finished = state === 'finished';
      return {
        ...base,
        status: finished ? 'completed' : 'running',
        finishedAt: finished ? base.finishedAt : null,
        executionCounts: finished
          ? {
              succeeded: 11,
              failed: 2,
              unknown: 1,
              skipped: 0,
              expired: 0,
              cancelled: 0,
              pending: 0,
              notRun: 0,
            }
          : {
              succeeded: 0,
              failed: 0,
              unknown: 0,
              skipped: 0,
              expired: 0,
              cancelled: 0,
              pending: 14,
              notRun: 0,
            },
        planJobs: (base.planJobs ?? []).map((job) => ({
          ...job,
          status: finished ? 'completed' : 'running',
          finishedAt: finished ? job.finishedAt : null,
          progress: finished
            ? {
                ...job.progress,
                total: 14,
                succeeded: 11,
                failed: 2,
                unknown: 1,
                pending: 0,
              }
            : {
                ...job.progress,
                total: 14,
                succeeded: 0,
                failed: 0,
                unknown: 0,
                pending: 14,
              },
        })),
      };
    };
    // Finding 3324: the running job shows All changes 14 pending and Failed 0. It finishes
    // before the next event; the Failed tab click makes one read and shows the 3 outcomes.
    let grewFinished = false;
    const grew = setup({
      actions: IMPORT_ACTIONS,
      importReport: (view) => importReport(view),
      importResults: (view) => {
        if (view === 'failed')
          return grewFinished
            ? importResultsPage('failed')
            : emptyFailedRunning;
        return grewFinished ? importResultsPage('all') : pendingAll;
      },
      respond: (path) => {
        if (path === '/api/jobs/IMP-001')
          return Response.json(
            resultsDetailAt(4, 1, grewFinished ? 'finished' : 'running'),
          );
        return undefined;
      },
    });
    grew.store.openLanding('IMP-001');
    await settle(grew.render, 12);
    await settle(grew.render, 6);
    expect(grew.store.step()).toBe('results');
    expect(resultCells(grew.panel())).toHaveLength(10);
    expect(
      (tabOf(grew.panel(), 'Failed')?.textContent ?? '')
        .replace(/\s+/g, ' ')
        .trim(),
    ).toBe('Failed 0');
    grewFinished = true;
    tabOf(grew.panel(), 'Failed')?.click();
    await settle(grew.render, 8);
    const grewCells = resultCells(grew.panel());
    expect(grewCells).toHaveLength(3);
    expect(grewCells.map((cell) => cell.split(' ')[0]).sort()).toEqual([
      'Failed',
      'Failed',
      'Unknown',
    ]);
    expect(tabOf(grew.panel(), 'Failed')?.className).toContain(
      'mdc-tab--active',
    );
    expect(
      (tabOf(grew.panel(), 'Failed')?.textContent ?? '')
        .replace(/\s+/g, ' ')
        .trim(),
    ).toBe('Failed 3');
    expect(
      grew.panel()?.querySelector('.pager-text')?.textContent?.trim(),
    ).toBe('Rows 1–3 of 3 changes');
    expect(grew.text()).not.toContain('No change failed.');
    expect(alertTexts(grew.panel())).toEqual([]);
    // Finding 3325: All changes stays selected with the finished outcomes while the Failed
    // count read returns 503. No earlier Failed 0 stays and one notice shows.
    let staleFinished = false;
    let staleCountFail = false;
    let staleDetailRevision = 4;
    let staleChgRevision = 1;
    const stale = setup({
      actions: IMPORT_ACTIONS,
      importReport: (view) => importReport(view),
      importResults: (view) => {
        if (view === 'failed')
          return staleFinished
            ? importResultsPage('failed')
            : emptyFailedRunning;
        return staleFinished ? importResultsPage('all') : pendingAll;
      },
      respond: (path) => {
        if (path === '/api/jobs/IMP-001')
          return Response.json(
            resultsDetailAt(
              staleDetailRevision,
              staleChgRevision,
              staleFinished ? 'finished' : 'running',
            ),
          );
        if (
          staleCountFail &&
          path.includes('user-import-rows') &&
          path.includes('view=failed')
        )
          return Response.json({ reason: 'unavailable' }, { status: 503 });
        return undefined;
      },
    });
    stale.store.openLanding('IMP-001');
    await settle(stale.render, 12);
    await settle(stale.render, 6);
    expect(tabOf(stale.panel(), 'All changes')?.className).toContain(
      'mdc-tab--active',
    );
    staleFinished = true;
    staleCountFail = true;
    staleDetailRevision = 5;
    staleChgRevision = 2;
    vi.useFakeTimers();
    emitChg(stale.store, staleChgRevision);
    await vi.advanceTimersByTimeAsync(250);
    vi.useRealTimers();
    await settle(stale.render, 12);
    await settle(stale.render, 6);
    expect(tabOf(stale.panel(), 'All changes')?.className).toContain(
      'mdc-tab--active',
    );
    const staleCells = resultCells(stale.panel());
    expect(staleCells).toHaveLength(10);
    expect(staleCells.filter((cell) => cell.startsWith('Failed'))).toHaveLength(
      2,
    );
    expect(
      staleCells.filter((cell) => cell.startsWith('Unknown')),
    ).toHaveLength(1);
    expect(
      staleCells.filter((cell) => cell.startsWith('Succeeded')),
    ).toHaveLength(7);
    expect(
      (tabOf(stale.panel(), 'Failed')?.textContent ?? '')
        .replace(/\s+/g, ' ')
        .trim(),
    ).toBe('Failed');
    expect(
      stale.panel()?.querySelector('.pager-text')?.textContent?.trim(),
    ).toBe('Rows 1–10 of 14 changes');
    expect(alertTexts(stale.panel())).toEqual([
      'The report is unavailable. Try again.',
    ]);
  });

  it('keeps review tabs usable after an Execute refusal and disables them when the report refuses (finding 4)', async () => {
    const proposedRows = [
      {
        row: 2,
        userId: 'u-1',
        userName: 'Aaron Whitfield',
        primaryEmail: 'aaron@example.org',
        googleRole: null,
        changes: [
          {
            type: 'org-unit',
            currentValue: '/Staff',
            newValue: '/Staff/District Office',
          },
        ],
        reasons: [],
        warnings: [],
        notRun: null,
      },
    ];
    const rejectedRows = [
      {
        row: 4,
        userId: 'u-3',
        userName: 'Alex Chen',
        primaryEmail: 'alex@example.org',
        googleRole: null,
        changes: [],
        reasons: [
          {
            code: 'user-id-duplicate',
            column: 'User ID',
            submittedValue: 'u-3',
            text: 'Another row uses this User ID.',
          },
        ],
        warnings: [],
        notRun: null,
      },
    ];
    const warningRows = [
      {
        row: 5,
        userId: 'u-4',
        userName: 'Avery Patel',
        primaryEmail: 'avery@example.org',
        googleRole: null,
        changes: [
          {
            type: 'org-unit',
            currentValue: '/Staff',
            newValue: '/Staff/District Office',
          },
        ],
        reasons: [],
        warnings: [
          'This user is a Google administrator. Review the change before you execute.',
        ],
        notRun: null,
      },
    ];
    const reportFixture = (view: string) =>
      importReport(view, {
        total:
          view === 'proposed' || view === 'warnings' || view === 'rejected'
            ? 1
            : 0,
        pageCount: 1,
        rows:
          view === 'proposed'
            ? proposedRows
            : view === 'rejected'
              ? rejectedRows
              : view === 'warnings'
                ? warningRows
                : [],
        counts: {
          rows: 2,
          unchanged: 0,
          noChangeNeeded: 0,
          proposed: 1,
          rejected: 1,
        },
        summary: {
          changes: 1,
          attributeChanges: 0,
          attributeUsers: 0,
          moves: 1,
          reactivations: 0,
          suspensions: 0,
          googleAdministrators: 1,
          suspendedAdministrators: 0,
          suspendedNames: [],
        },
        plan: importPlan(),
      });
    for (const reason of ['category-changed', 'scope-changed'] as const) {
      for (const readable of [true, false] as const) {
        // The scope-changed unreadable branch repeats category-changed's disabled tabs and
        // missing Download; its store rule stays in user-export.store.spec.ts.
        if (reason === 'scope-changed' && !readable) continue;
        let afterExecute = false;
        let detailReads = 0;
        const dialog = setup({
          actions: IMPORT_ACTIONS,
          importReport: (view) => {
            if (!readable && afterExecute)
              return Response.json(
                { reason: 'scope-changed' },
                { status: 409 },
              );
            return reportFixture(view);
          },
          respond: (path) => {
            if (path === '/api/jobs/IMP-001') {
              detailReads += 1;
              return Response.json(
                importDetail({ revision: afterExecute ? 5 : 4 }),
              );
            }
            if (path === '/api/users/imports/IMP-001/execute') {
              afterExecute = true;
              return Response.json({ reason }, { status: 409 });
            }
            return undefined;
          },
        });
        dialog.store.openLanding('IMP-001');
        await settle(dialog.render, 8);
        dialog.button('Execute 1 change')?.click();
        await settle(dialog.render, 4);
        expect(dialog.store.step(), `${reason} ${readable}`).toBe('confirm');
        dialog.button('Execute 1 change')?.click();
        await settle(dialog.render, 12);
        await settle(dialog.render, 6);
        const label = `${reason} readable=${readable}`;
        expect(dialog.store.step(), label).toBe('report');
        expect(detailReads, label).toBeGreaterThanOrEqual(2);
        if (readable) {
          const notice =
            reason === 'category-changed'
              ? 'The attributes changed after this check. Check the file again.'
              : 'Your access changed after this check. Check the file again.';
          expect(alertTexts(dialog.panel()), label).toEqual([notice]);
          expect(dialog.button('Validate again')?.disabled, label).toBe(false);
          expect(dialog.button('Execute 1 change')?.disabled, label).toBe(true);
          const rejectedTab = tabOf(dialog.panel(), 'Rejected');
          const warningsTab = tabOf(dialog.panel(), 'Warnings');
          expect(rejectedTab, label).toBeTruthy();
          expect(warningsTab, label).toBeTruthy();
          expect(rejectedTab?.getAttribute('aria-disabled'), label).not.toBe(
            'true',
          );
          expect(warningsTab?.getAttribute('aria-disabled'), label).not.toBe(
            'true',
          );
          rejectedTab?.click();
          await settle(dialog.render, 8);
          expect(dialog.store.reportView(), label).toBe('rejected');
          expect(rejectedTab?.className, label).toContain('mdc-tab--active');
          expect(dialog.text(), label).toContain('Alex Chen');
          expect(dialog.text(), label).toContain(
            'Another row uses this User ID.',
          );
          warningsTab?.click();
          await settle(dialog.render, 8);
          expect(dialog.store.reportView(), label).toBe('warnings');
          expect(dialog.text(), label).toContain('Avery Patel');
          expect(dialog.text(), label).toContain(
            'This user is a Google administrator. Review the change before you execute.',
          );
          expect(
            Boolean(dialog.panel()?.querySelector('.download-rejected')),
            label,
          ).toBe(reason === 'category-changed');
        } else {
          expect(alertTexts(dialog.panel()), label).toEqual([
            'Your access changed after this check. Check the file again.',
          ]);
          expect(dialog.button('Validate again')?.disabled, label).toBe(false);
          expect(dialog.button('Execute 1 change'), label).toBeUndefined();
          expect(dialog.button('Execute')?.disabled, label).toBe(true);
          expect(dialog.button('Cancel import'), label).toBeUndefined();
          expect(
            dialog.panel()?.querySelectorAll('.tab-count').length,
            label,
          ).toBe(0);
          expect(dialog.text(), label).not.toContain('Alex Chen');
          expect(
            dialog.panel()?.querySelector('.download-rejected'),
            label,
          ).toBeNull();
          expect(
            dialog.panel()?.querySelector('[data-plan]'),
            label,
          ).toBeNull();
          const tabs = [
            ...(dialog
              .panel()
              ?.querySelectorAll<HTMLButtonElement>('.report-tabs button') ??
              []),
          ];
          expect(tabs.length, label).toBeGreaterThan(0);
          expect(
            tabs.every((tab) => tab.getAttribute('aria-disabled') === 'true'),
            label,
          ).toBe(true);
          const countBefore = dialog.request.mock.calls.length;
          tabOf(dialog.panel(), 'Rejected')?.click();
          await settle(dialog.render, 3);
          expect(dialog.request.mock.calls.length, label).toBe(countBefore);
          expect(dialog.store.reportView(), label).toBe('proposed');
        }
      }
    }
    // Findings 3316 and 3317 in the rendered dialog: a refused page keeps the controls
    // and Download policy across a readable reopen; a failed page turn keeps the rows,
    // shows the one read error, hides Download until a successful read, and keeps the
    // requirement to validate again.
    const makeBigRows = (start: number, count: number) =>
      Array.from({ length: count }, (_, index) => ({
        row: start + index + 2,
        userId: `u-${start + index + 1}`,
        userName: `Example User ${start + index + 1}`,
        primaryEmail: `user${start + index + 1}@example.org`,
        googleRole: null,
        changes: [
          { type: 'status', currentValue: 'active', newValue: 'suspended' },
        ],
        reasons: [],
        warnings: [],
        notRun: null,
      }));
    const bigPage0 = makeBigRows(0, 10);
    const bigPage1 = makeBigRows(10, 4);
    const bigSummary = {
      changes: 14,
      attributeChanges: 0,
      attributeUsers: 0,
      moves: 0,
      reactivations: 0,
      suspensions: 14,
      googleAdministrators: 0,
      suspendedAdministrators: 0,
      suspendedNames: [...bigPage0, ...bigPage1]
        .slice(0, 10)
        .map((row) => row.userName),
    };
    const bigReport = (view: string, page: number) => {
      if (view === 'proposed')
        return importReport(view, {
          page,
          pageCount: 2,
          total: 14,
          rows: page === 0 ? bigPage0 : bigPage1,
          counts: {
            rows: 15,
            unchanged: 0,
            noChangeNeeded: 0,
            proposed: 14,
            rejected: 1,
          },
          summary: bigSummary,
          plan: importPlan(),
        });
      if (view === 'rejected')
        return importReport(view, {
          total: 1,
          pageCount: 1,
          rows: [rejectedRows[0]],
          counts: {
            rows: 15,
            unchanged: 0,
            noChangeNeeded: 0,
            proposed: 14,
            rejected: 1,
          },
          summary: bigSummary,
          plan: importPlan(),
        });
      if (view === 'warnings') return reportFixture('warnings');
      return reportFixture(view);
    };
    for (const item of [{ reason: 'category-changed', code: 404 }] as {
      reason: 'scope-changed' | 'category-changed';
      code: 403 | 404;
    }[]) {
      const label = `${item.reason} ${item.code}`;
      let phase: 'rows' | 'refusePage' | 'throwPage' = 'rows';
      let detailRevision = 4;
      let interrupt: () => void = () => undefined;
      const dialog = setup({
        actions: IMPORT_ACTIONS,
        importReport: (view, page) => {
          if (phase === 'refusePage' && view === 'proposed' && page === 1)
            return Response.json(
              { reason: 'not-found' },
              { status: item.code },
            );
          return bigReport(view, page);
        },
        respond: (path) => {
          if (path === '/api/jobs/IMP-001')
            return Response.json(importDetail({ revision: detailRevision }));
          if (path === '/api/users/imports/IMP-001/execute') {
            detailRevision = 5;
            return Response.json({ reason: item.reason }, { status: 409 });
          }
          if (
            phase === 'throwPage' &&
            path.startsWith('/api/users/imports/IMP-001/report')
          ) {
            const url = new URL(path, 'http://x');
            const view = url.searchParams.get('view') ?? 'proposed';
            const page = Number(url.searchParams.get('page') ?? '0');
            if (view === 'proposed' && page === 1)
              return new Promise<Response>((_, reject) => {
                interrupt = () => reject(new Error('offline'));
              });
          }
          return undefined;
        },
      });
      const nextButton = () =>
        dialog
          .panel()
          ?.querySelector<HTMLButtonElement>(
            '[aria-label="Next results page"]',
          );
      const hasDownload = () =>
        Boolean(dialog.panel()?.querySelector('.download-rejected'));
      dialog.store.openLanding('IMP-001');
      await settle(dialog.render, 10);
      dialog.button('Execute 14 changes')?.click();
      await settle(dialog.render, 4);
      expect(dialog.store.step(), label).toBe('confirm');
      const phrase = dialog
        .panel()
        ?.querySelector<HTMLInputElement>(
          'input[aria-label="Type SUSPEND to confirm"], input',
        );
      if (phrase) {
        phrase.value = 'SUSPEND';
        phrase.dispatchEvent(new Event('input', { bubbles: true }));
        await settle(dialog.render, 4);
      }
      dialog.button('Execute 14 changes')?.click();
      await settle(dialog.render, 12);
      await settle(dialog.render, 8);
      const notice =
        item.reason === 'scope-changed'
          ? 'Your access changed after this check. Check the file again.'
          : 'The attributes changed after this check. Check the file again.';
      expect(dialog.store.step(), label).toBe('report');
      expect(dialog.store.reportState(), label).toBe('ready');
      expect(dialog.store.reportLines(), label).toHaveLength(10);
      expect(alertTexts(dialog.panel()), label).toEqual([notice]);
      expect(dialog.button('Validate again')?.disabled, label).toBe(false);
      expect(dialog.button('Execute 14 changes')?.disabled, label).toBe(true);
      expect(hasDownload(), label).toBe(item.reason === 'category-changed');
      // 3317: an interrupted uncached page turn keeps the rows, shows the read error,
      // hides Download until a successful read, and keeps the requirement.
      phase = 'throwPage';
      nextButton()?.click();
      await settle(dialog.render, 10);
      // While the next page loads, the pager still names the ten rows on screen.
      expect(dialog.store.reportState(), label).toBe('reading');
      expect(dialog.store.reportLines(), label).toHaveLength(10);
      expect(
        dialog.panel()?.querySelector('.pager-text')?.textContent?.trim(),
        label,
      ).toBe('Rows 1–10 of 14 proposed changes');
      interrupt();
      await settle(dialog.render, 10);
      await settle(dialog.render, 4);
      expect(dialog.store.reportState(), label).toBe('failed');
      expect(dialog.store.reportLines(), label).toHaveLength(10);
      expect(alertTexts(dialog.panel()), label).toEqual([
        'Cannot reach Campus Commander. The import state may be out of date.',
      ]);
      expect(hasDownload(), label).toBe(false);
      expect(dialog.button('Validate again')?.disabled, label).toBe(false);
      expect(dialog.button('Execute 14 changes')?.disabled, label).toBe(true);
      phase = 'rows';
      nextButton()?.click();
      await settle(dialog.render, 10);
      await settle(dialog.render, 4);
      expect(dialog.store.reportState(), label).toBe('ready');
      expect(dialog.store.reportPage(), label).toBe(1);
      expect(dialog.store.reportLines(), label).toHaveLength(4);
      expect(alertTexts(dialog.panel()), label).toEqual([notice]);
      expect(dialog.button('Validate again')?.disabled, label).toBe(false);
      expect(dialog.button('Execute 14 changes')?.disabled, label).toBe(true);
      expect(hasDownload(), label).toBe(item.reason === 'category-changed');
      // Back to page 1, then a newer job revision drops cached page 2.
      dialog
        .panel()
        ?.querySelector<HTMLButtonElement>(
          '[aria-label="Previous results page"]',
        )
        ?.click();
      await settle(dialog.render, 6);
      expect(dialog.store.reportPage(), label).toBe(0);
      detailRevision = 6;
      vi.useFakeTimers();
      emitJob(dialog.store, 6);
      await vi.advanceTimersByTimeAsync(250);
      vi.useRealTimers();
      await settle(dialog.render, 10);
      expect(dialog.store.reportState(), label).toBe('ready');
      expect(dialog.store.reportLines(), label).toHaveLength(10);
      // 3316: an uncached page 2 refusal clears the report; reopening the unchanged
      // plan keeps Validate again, the disabled Execute, the notice and Download policy.
      phase = 'refusePage';
      nextButton()?.click();
      await settle(dialog.render, 10);
      await settle(dialog.render, 4);
      expect(dialog.store.reportState(), label).toBe('refused');
      expect(dialog.store.reportLines(), label).toEqual([]);
      expect(hasDownload(), label).toBe(false);
      expect(alertTexts(dialog.panel()), label).toEqual([
        item.code === 403
          ? 'You do not have permission to read this import.'
          : 'The import state is unavailable.',
      ]);
      expect(dialog.button('Validate again')?.disabled, label).toBe(false);
      expect(dialog.button('Execute')?.disabled, label).toBe(true);
      expect(dialog.button('Cancel import'), label).toBeUndefined();
      const tabs = [
        ...(dialog
          .panel()
          ?.querySelectorAll<HTMLButtonElement>('.report-tabs button') ?? []),
      ];
      expect(tabs.length, label).toBeGreaterThan(0);
      expect(
        tabs.every((tab) => tab.getAttribute('aria-disabled') === 'true'),
        label,
      ).toBe(true);
      const countBefore = dialog.request.mock.calls.length;
      tabOf(dialog.panel(), 'Rejected')?.click();
      await settle(dialog.render, 3);
      expect(dialog.request.mock.calls.length, label).toBe(countBefore);
      phase = 'rows';
      // Finding 3326: an unrelated export view of the same person is not a new validation.
      dialog.store.openJob('EXP-001');
      await settle(dialog.render, 10);
      await settle(dialog.render, 4);
      expect(dialog.store.displayId(), label).toBe('EXP-001');
      expect(dialog.store.step(), label).toBe('file');
      dialog.store.leaveView();
      await settle(dialog.render, 4);
      dialog.store.openImport();
      await settle(dialog.render, 12);
      await settle(dialog.render, 6);
      expect(dialog.store.step(), label).toBe('report');
      expect(dialog.store.plan()?.state, label).toBe('open');
      expect(dialog.store.reportState(), label).toBe('ready');
      expect(dialog.store.reportLines(), label).toHaveLength(10);
      expect(alertTexts(dialog.panel()), label).toEqual([notice]);
      expect(dialog.button('Validate again')?.disabled, label).toBe(false);
      expect(dialog.button('Execute 14 changes')?.disabled, label).toBe(true);
      expect(dialog.button('Cancel import'), label).toBeUndefined();
      expect(hasDownload(), label).toBe(item.reason === 'category-changed');
    }
  });
});
