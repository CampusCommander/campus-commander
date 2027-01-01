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
    store.setImportMode('sync-all-rows');
    await settle(render);
    expect(panel()?.querySelector('.check-line.ok')?.textContent).toContain(
      'Header check passed.',
    );
    expect(button('Start validation')?.disabled).toBe(false);
    // Choosing Sync changes again rechecks the same file and refuses it again.
    store.setImportMode('sync-changes');
    await settle(render);
    expect(panel()?.querySelector('.check-line.bad')?.textContent).toContain(
      'Checksum',
    );
    expect(button('Start validation')?.disabled).toBe(true);
  });

  it('sends the raw CSV as text/csv with mode and name alone in the query (acceptance 1)', async () => {
    const { store, render, button, request } = setup({
      actions: IMPORT_ACTIONS,
    });
    store.openImport();
    store.setImportMode('sync-all-rows');
    await render();
    const file = fileOf(noChecksum, 'users.csv');
    await store.chooseImportFile(file);
    await settle(render);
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
    expect(call?.[0]).toBe(
      '/api/users/imports?mode=sync-all-rows&name=users.csv',
    );
    const options = call?.[2];
    expect(options).toBeDefined();
    if (!options) throw new Error('No upload request options.');
    expect(options.contentType).toBe('text/csv');
    expect(options.raw).toBe(file);
    expect(new TextDecoder().decode(await options.raw.arrayBuffer())).toBe(
      noChecksum,
    );
    expect(store.step()).toBe('report');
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
      importReport: () => moveReport,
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
      importReport: () => moveReport,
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
    emitRefresh(review.store, 5);
    await new Promise((resolve) => setTimeout(resolve, 320));
    await settle(review.render, 4);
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
    emitRefresh(confirm.store, 5);
    await new Promise((resolve) => setTimeout(resolve, 320));
    await settle(confirm.render, 4);
    expect(confirm.store.detailRefreshing()).toBe(true);
    expect(confirm.button('Execute 1 change')?.disabled).toBe(true);
    release(Response.json(importDetail({ revision: 5 })));
    await settle(confirm.render, 6);
    expect(confirm.store.detailRefreshing()).toBe(false);
    expect(confirm.store.step()).toBe('confirm');
    expect(confirm.button('Execute 1 change')?.disabled).toBe(false);
  });

  it('reconciles the Cancel import refusal plan in the rendered review (finding D)', async () => {
    for (const kind of ['expired', 'cancelled'] as const) {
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
            return Response.json(importDetail({ plan }));
          if (path.startsWith('/api/users/imports/IMP-001/report')) {
            const url = new URL(path, 'http://x');
            const view = url.searchParams.get('view') ?? 'proposed';
            return Response.json({ ...importReport(view), plan });
          }
          if (path === '/api/users/imports/IMP-001/cancel') {
            plan =
              kind === 'expired'
                ? { ...importPlan(), revision: 2, state: 'expired' }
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
      await settle(render, 8);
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
      failing = true;
      failed.store.openLanding('IMP-001');
      await settle(failed.render, 8);
      expect(failed.panel(), testCase.name).not.toBeNull();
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
});
