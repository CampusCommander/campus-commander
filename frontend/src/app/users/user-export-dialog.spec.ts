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

function setup(
  options: {
    count?: number;
    actions?: readonly string[];
    details?: Record<string, JobDetail>;
    submit?: (body: unknown) => Promise<Response> | Response;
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
