import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { jobDetailSchema, type JobDetail } from '@campus/application-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthStore } from '../auth.store';
import {
  USER_EXPORT_CONNECTION_CHANGED_TEXT,
  USER_EXPORT_OFFLINE_EXPORT_TEXT,
  USER_EXPORT_OFFLINE_REPORT_TEXT,
  USER_EXPORT_PERMISSION_DENIED_TEXT,
  USER_EXPORT_SELECTION_EXPIRED_TEXT,
  USER_EXPORT_UNCONFIRMED_TEXT,
  USER_EXPORT_CATEGORY_CHANGED_TEXT,
  userExportLimitText,
} from './user-export-messages';
import { UserExportStore } from './user-export.store';
import { UsersStore } from './users.store';
import type { UserAttributeColumn } from './user-fields';

const IMPORT_ACTIONS = [
  'users:read',
  'users:write',
  'users:bulk-actions',
  'users:export',
] as const;

// jsdom has no Blob.arrayBuffer; browsers do. The dialog header read uses it.
if (typeof Blob.prototype.arrayBuffer !== 'function') {
  Blob.prototype.arrayBuffer = function arrayBuffer(this: Blob) {
    return new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(this);
    });
  };
}

const PERSON = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TAB = '6f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10';
const THREE = ['users:read', 'users:bulk-actions', 'users:export'] as const;

const gradeLevel: UserAttributeColumn = {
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

const homeroom: UserAttributeColumn = {
  ...gradeLevel,
  id: 'attr:School.homeroom',
  schemaName: 'School',
  fieldName: 'homeroom',
  schemaDisplayName: 'School information',
  label: 'Homeroom',
  field: {
    ...gradeLevel.field,
    fieldId: 'School.homeroom',
    fieldName: 'homeroom',
    displayName: 'Homeroom',
  },
};

interface DetailOptions {
  displayId?: string;
  action?: JobDetail['action'];
  entityType?: JobDetail['entityType'];
  requestedBy?: JobDetail['requestedBy'];
  purpose?: 'edit' | 'report';
  status?: JobDetail['status'];
  phase?: JobDetail['phase'];
  file?: Partial<NonNullable<JobDetail['exportFile']>> | null;
}

function userJob(options: DetailOptions = {}): JobDetail {
  const displayId = options.displayId ?? 'EXP-001';
  const purpose = options.purpose ?? 'edit';
  const name =
    purpose === 'edit'
      ? `users-for-editing-${displayId}.csv`
      : `user-report-${displayId}.csv`;
  return jobDetailSchema.parse({
    jobId: '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
    displayId,
    revision: 4,
    action: options.action ?? 'export-users',
    status: options.status ?? 'completed',
    entityType: options.entityType ?? 'user',
    scope: { kind: 'rows', deviceCount: 48 },
    requestedBy: options.requestedBy ?? {
      id: PERSON,
      displayName: 'Ada Admin',
    },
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
    phase: options.phase ?? null,
    exportSummary: { purpose },
    importSummary: null,
    exportFile:
      options.file === null
        ? null
        : {
            name,
            format: 'csv',
            sizeBytes: 11400,
            rows: 48,
            columns: 21,
            expiresAt: null,
            sheetUrl: null,
            canDownload: true,
            ...options.file,
          },
    importSource: null,
    plan: null,
    importDisplayId: null,
    planJobs: null,
    executionCounts: null,
  });
}

function setup(
  options: {
    actions?: readonly string[];
    grants?: readonly string[];
    coverage?: readonly string[];
    coverageKind?: 'scoped' | 'all';
    selectedCount?: number;
    sync?: { customerId: string; generation: number } | null;
    offline?: boolean;
    attributes?: readonly UserAttributeColumn[];
    respond?: (path: string, body?: unknown) => Promise<Response> | Response;
  } = {},
) {
  const grantsList = options.grants ?? options.actions ?? THREE;
  const coverageList = options.coverage ?? options.actions ?? THREE;
  const session = signal({
    identity: {
      id: PERSON,
      displayName: 'Ada Admin',
      permissionVersion: 1,
      grants: grantsList.map((action) => ({
        action,
        scope: { kind: 'platform' as const },
      })),
      assetCoverage: coverageList.map((action) => ({
        action,
        coverage: (options.coverageKind ?? 'scoped') as 'scoped' | 'all',
      })),
    },
    csrfToken: 'a'.repeat(64),
  });
  const metadata = signal({ phase: 3 });
  const interrupted = signal(false);
  const request = vi.fn(
    async (path: string, body?: unknown): Promise<Response> => {
      if (options.respond) return options.respond(path, body);
      if (path === '/api/users/exports')
        return Response.json(
          {
            jobId: '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
            displayId: 'EXP-001',
            status: 'accepted',
            rows: 48,
            omittedCount: 2,
          },
          { status: 201 },
        );
      if (path === '/api/jobs/EXP-001') return Response.json(userJob());
      return Response.json({}, { status: 404 });
    },
  );
  const sync = signal(
    options.sync === undefined
      ? { customerId: 'C0123', generation: 1 }
      : options.sync,
  );
  const offline = signal(options.offline ?? false);
  const view = signal<{
    predicates: readonly unknown[];
    sort: { field: 'fullName' | 'primaryEmail'; direction: 'asc' | 'desc' };
    selection: null;
  }>({
    predicates: [],
    sort: { field: 'fullName', direction: 'asc' },
    selection: null,
  });
  const attributes = signal<readonly UserAttributeColumn[]>(
    options.attributes ?? [gradeLevel, homeroom],
  );
  const categories = signal<null>(null);
  const selectedCount = signal(options.selectedCount ?? 48);
  const selectionRevision = signal(0);
  const users: {
    sync: typeof sync;
    offline: typeof offline;
    view: typeof view;
    attributes: typeof attributes;
    categories: typeof categories;
    selectedCount: typeof selectedCount;
    selection: { revision: typeof selectionRevision };
    selectionTab: string;
  } = {
    sync,
    offline,
    view,
    attributes,
    categories,
    selectedCount,
    selection: { revision: selectionRevision },
    selectionTab: TAB,
  };
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      {
        provide: UsersStore,
        useValue: users,
      },
      {
        provide: AuthStore,
        useValue: { session, metadata, interrupted, request },
      },
    ],
  });
  const store = TestBed.inject(UserExportStore);
  TestBed.flushEffects();
  store.eventSource = () =>
    ({ addEventListener: () => undefined, close: () => undefined }) as never;
  // A mounted Users page provides the visible grid columns; the default here keeps them
  // equal to the setup columns until a case changes its source.
  store.setColumnsSource(() => store.columns());
  return {
    store,
    session,
    metadata,
    interrupted,
    request,
    sync,
    offline,
    view,
    attributes,
    selectedCount,
    selectionRevision,
    users,
  };
}

const flush = async () => {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

const source = (tabId = TAB) => ({
  gridId: 'users' as const,
  tabId,
  sort: { field: 'fullName' as const, direction: 'asc' as const },
});

/** The export POST calls of one request double. */
const posts = (request: ReturnType<typeof vi.fn>) =>
  request.mock.calls.filter(([path]) => path === '/api/users/exports');

/** A held response that a test releases at its chosen moment. */
function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** The parts of EventSource that the live feeds use, so a test can deliver an event. */
class FakeSource {
  readyState = 1;
  readonly listeners = new Map<string, ((event: Event) => void)[]>();

  addEventListener(name: string, listener: (event: Event) => void): void {
    const list = this.listeners.get(name) ?? [];
    list.push(listener);
    this.listeners.set(name, list);
  }

  close(): void {
    this.readyState = 2;
  }

  emit(name: string, event: Event = new Event(name)): void {
    for (const listener of this.listeners.get(name) ?? []) listener(event);
  }
}

/** One job-changed frame of the confirmed job. */
const jobChanged = (revision = 5) =>
  new MessageEvent('job-changed', {
    data: JSON.stringify({
      type: 'job-changed',
      jobId: '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
      displayId: 'EXP-001',
      revision,
      requestedBy: PERSON,
    }),
  });

const accepted = (displayId = 'EXP-001', omittedCount = 2) =>
  Response.json(
    {
      jobId: '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
      displayId,
      status: 'accepted',
      rows: 48,
      omittedCount,
    },
    { status: 201 },
  );

afterEach(() => {
  vi.useRealTimers();
  TestBed.resetTestingModule();
});

describe('the user export profile (S5-F2 scope item 2)', () => {
  it('turns off Drive, Sheets and schedule and fills imports (S5-F3)', () => {
    const { store } = setup();
    const profile = store.profile;
    expect(profile.drive).toBe(false);
    expect(profile.sheet).toBe(false);
    expect(profile.schedule).toBe(false);
    expect(profile.plainFormat).toBe(true);
    expect(profile.fileExpires).toBe(false);
    expect(profile.imports).not.toBeNull();
    expect(profile.routes.exports).toBe('/api/users/exports');
    expect(profile.imports!.routes.imports).toBe('/api/users/imports');
    expect(profile.actions.export).toBe('export-users');
    expect(profile.imports!.actions.validate).toBe('validate-user-import');
    expect(profile.help.map((topic) => topic.id)).toEqual([
      'export',
      'report',
      'import',
      'review',
    ]);
  });

  it('builds the exact POST body for edit and report and drops extra choices', () => {
    const { store } = setup();
    const profile = store.profile;
    const edit = profile.exportRequest(source(), {
      purpose: 'edit',
      columns: ['fullName', 'primaryEmail'],
      format: 'sheet',
      schedule: { frequency: 'daily' },
    } as never);
    expect(edit).toStrictEqual({
      gridId: 'users',
      tabId: TAB,
      purpose: 'edit',
      sort: { field: 'fullName', direction: 'asc' },
      columns: [],
    });
    const report = profile.exportRequest(
      {
        gridId: 'users',
        tabId: TAB,
        sort: { field: 'fullName', direction: 'desc' },
      },
      {
        purpose: 'report',
        columns: ['fullName', 'attr:Student.grade_level'],
        format: 'csv',
      } as never,
    );
    expect(report).toStrictEqual({
      gridId: 'users',
      tabId: TAB,
      purpose: 'report',
      sort: { field: 'fullName', direction: 'desc' },
      columns: ['fullName', 'attr:Student.grade_level'],
    });
  });
});

describe('open and send coverage (behavior 1)', () => {
  it.each(['users:read', 'users:bulk-actions', 'users:export'] as const)(
    'opens neither purpose without coverage of %s, even with every grant',
    (missing) => {
      const { store } = setup({
        grants: [...THREE],
        coverage: THREE.filter((action) => action !== missing),
      });
      store.openExport(48);
      expect(store.open()).toBe(false);
      store.openReport(48, ['fullName']);
      expect(store.open()).toBe(false);
    },
  );

  it('opens for scoped coverage without a grant and sends without User Write (U1)', async () => {
    const { store, request } = setup({
      grants: [],
      coverage: ['users:read', 'users:bulk-actions', 'users:export'],
    });
    // The grant list is empty; only coverage answers.
    store.openReport(48, ['fullName', 'attr:Student.grade_level']);
    expect(store.open()).toBe(true);
    expect(store.purpose()).toBe('report');
    expect(store.count()).toBe(48);
    expect(store.columns()).toEqual(['fullName', 'attr:Student.grade_level']);
    const body = store.profile.exportRequest(source(), {
      purpose: 'report',
      format: 'csv',
      schedule: null,
      columns: store.columns(),
    });
    expect(await store.submit(body)).toBe(true);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[0]).toEqual(['/api/users/exports', body]);
    expect(JSON.stringify(body)).not.toContain('users:write');
  });

  it('refuses to open with zero selected, offline or no connected customer', () => {
    const zero = setup({ selectedCount: 0 });
    zero.store.openExport(0);
    expect(zero.store.open()).toBe(false);

    const offline = setup({ offline: true });
    offline.store.openExport(48);
    expect(offline.store.open()).toBe(false);

    const noCustomer = setup({ sync: null });
    noCustomer.store.openExport(48);
    expect(noCustomer.store.open()).toBe(false);
  });

  it.each([
    ['edit', 'users:read'],
    ['edit', 'users:bulk-actions'],
    ['edit', 'users:export'],
    ['report', 'users:read'],
    ['report', 'users:bulk-actions'],
    ['report', 'users:export'],
  ] as const)(
    'sends no %s POST after %s is revoked while the setup is open',
    async (purpose, missing) => {
      const { store, session, request } = setup();
      const columns = purpose === 'report' ? ['fullName'] : [];
      store.setColumnsSource(() => store.columns());
      if (purpose === 'report') store.openReport(48, [...columns]);
      else store.openExport(48);
      const identity = session().identity;
      session.set({
        ...session()!,
        identity: {
          ...identity,
          assetCoverage: identity.assetCoverage.filter(
            (entry) => entry.action !== missing,
          ),
        },
      });
      const sent = await store.submit(
        store.profile.exportRequest(source(), {
          purpose,
          format: 'csv',
          columns: [...columns],
          schedule: null,
        }),
      );
      expect(sent).toBe(false);
      expect(request).not.toHaveBeenCalled();
      expect(store.submitError()).toBe(USER_EXPORT_PERMISSION_DENIED_TEXT);
    },
  );

  it('sends no POST after a permission version change', async () => {
    const version = setup();
    version.store.openExport(48);
    version.session.set({
      ...version.session()!,
      identity: { ...version.session()!.identity, permissionVersion: 2 },
    });
    expect(
      await version.store.submit(
        version.store.profile.exportRequest(source(), {
          purpose: 'edit',
          format: 'csv',
          schedule: null,
          columns: [],
        }),
      ),
    ).toBe(false);
    expect(version.request).not.toHaveBeenCalled();
  });

  it.each(['edit', 'report'] as const)(
    'sends no %s POST when only the Users sync generation changes (S5-F2 F2)',
    async (purpose) => {
      const columns = purpose === 'report' ? ['fullName'] : [];
      const open = (target: ReturnType<typeof setup>) => {
        target.store.setColumnsSource(() => target.store.columns());
        if (purpose === 'report') target.store.openReport(48, [...columns]);
        else target.store.openExport(48);
        return target.store.profile.exportRequest(source(), {
          purpose,
          format: 'csv',
          schedule: null,
          columns: [...columns],
        });
      };
      // Control: the unchanged generation sends one POST for each purpose.
      const control = setup();
      expect(await control.store.submit(open(control))).toBe(true);
      expect(posts(control.request)).toHaveLength(1);

      // Only generation changes: customer, selection, revision and connection stay stable.
      const generation = setup();
      const body = open(generation);
      generation.sync.set({ customerId: 'C0123', generation: 2 });
      expect(await generation.store.submit(body)).toBe(false);
      expect(posts(generation.request)).toHaveLength(0);
      expect(generation.store.submitError()).toBe(
        USER_EXPORT_CONNECTION_CHANGED_TEXT,
      );
      expect(generation.store.open()).toBe(true);
      expect(generation.store.submitting()).toBe(false);
    },
  );

  it('refuses an offline send with the offline reason', async () => {
    const { store, offline, request } = setup();
    store.openExport(48);
    offline.set(true);
    expect(
      await store.submit(
        store.profile.exportRequest(source(), {
          purpose: 'edit',
          format: 'csv',
          columns: [],
          schedule: null,
        }),
      ),
    ).toBe(false);
    expect(request).not.toHaveBeenCalled();
    expect(store.submitError()).toBe(USER_EXPORT_OFFLINE_EXPORT_TEXT);

    const report = setup();
    report.store.openReport(48, ['fullName']);
    report.offline.set(true);
    expect(
      await report.store.submit(
        report.store.profile.exportRequest(source(), {
          purpose: 'report',
          format: 'csv',
          schedule: null,
          columns: ['fullName'],
        }),
      ),
    ).toBe(false);
    expect(report.store.submitError()).toBe(USER_EXPORT_OFFLINE_REPORT_TEXT);
  });

  it('sends no POST when the selection, tab or sort changes during setup', async () => {
    const revised = setup();
    revised.store.openExport(48);
    // Revision alone changes while the count and every other setup value stay fixed.
    revised.selectionRevision.update((value) => value + 1);
    expect(
      await revised.store.submit(
        revised.store.profile.exportRequest(source(), {
          purpose: 'edit',
          format: 'csv',
          schedule: null,
          columns: [],
        }),
      ),
    ).toBe(false);
    expect(revised.request).not.toHaveBeenCalled();
    expect(revised.store.submitError()).toBe(
      USER_EXPORT_SELECTION_EXPIRED_TEXT,
    );

    const selection = setup();
    selection.store.openExport(48);
    selection.selectedCount.set(47);
    selection.selectionRevision.update((value) => value + 1);
    expect(
      await selection.store.submit(
        selection.store.profile.exportRequest(source(), {
          purpose: 'edit',
          format: 'csv',
          schedule: null,
          columns: [],
        }),
      ),
    ).toBe(false);
    expect(selection.request).not.toHaveBeenCalled();
    expect(selection.store.submitError()).toBe(
      USER_EXPORT_SELECTION_EXPIRED_TEXT,
    );

    const sort = setup();
    sort.store.openExport(48);
    sort.view.set({
      predicates: [],
      sort: { field: 'fullName', direction: 'desc' },
      selection: null,
    });
    expect(
      await sort.store.submit(
        sort.store.profile.exportRequest(
          {
            gridId: 'users',
            tabId: TAB,
            sort: { field: 'fullName', direction: 'desc' },
          },
          { purpose: 'edit', format: 'csv', columns: [], schedule: null },
        ),
      ),
    ).toBe(false);
    expect(sort.request).not.toHaveBeenCalled();

    const tab = setup();
    tab.store.openExport(48);
    tab.users.selectionTab = 'other-tab';
    expect(
      await tab.store.submit(
        tab.store.profile.exportRequest(source('other-tab'), {
          purpose: 'edit',
          format: 'csv',
          schedule: null,
          columns: [],
        }),
      ),
    ).toBe(false);
    expect(tab.request).not.toHaveBeenCalled();
  });

  it('sends no POST when the visible columns or attributes change', async () => {
    let currentColumns = ['fullName', 'attr:Student.grade_level'];
    const { store, request } = setup();
    store.setColumnsSource(() => currentColumns as never);
    store.openReport(48, currentColumns as never);
    currentColumns = ['fullName'];
    expect(
      await store.submit(
        store.profile.exportRequest(source(), {
          purpose: 'report',
          format: 'csv',
          schedule: null,
          columns: ['fullName', 'attr:Student.grade_level'],
        }),
      ),
    ).toBe(false);
    expect(request).not.toHaveBeenCalled();
    expect(store.submitError()).toBe(USER_EXPORT_CATEGORY_CHANGED_TEXT);

    const moved = setup();
    moved.store.openReport(48, ['fullName', 'attr:Student.grade_level']);
    moved.attributes.set([homeroom]);
    expect(
      await moved.store.submit(
        moved.store.profile.exportRequest(source(), {
          purpose: 'report',
          format: 'csv',
          schedule: null,
          columns: ['fullName', 'attr:Student.grade_level'],
        }),
      ),
    ).toBe(false);
    expect(moved.request).not.toHaveBeenCalled();
    expect(moved.store.submitError()).toBe(USER_EXPORT_CATEGORY_CHANGED_TEXT);
  });

  it('refuses a report without current visible columns (S5-F2 F3)', async () => {
    const empty = setup();
    empty.store.openReport(48, []);
    expect(empty.store.open()).toBe(false);
    expect(empty.request).not.toHaveBeenCalled();

    const cleared = setup();
    cleared.store.openReport(48, ['fullName']);
    cleared.store.setColumnsSource(() => []);
    expect(
      await cleared.store.submit(
        cleared.store.profile.exportRequest(source(), {
          purpose: 'report',
          format: 'csv',
          schedule: null,
          columns: ['fullName'],
        }),
      ),
    ).toBe(false);
    expect(cleared.request).not.toHaveBeenCalled();
    expect(cleared.store.submitError()).toBe(USER_EXPORT_CATEGORY_CHANGED_TEXT);

    const missing = setup();
    missing.store.openReport(48, ['fullName']);
    missing.store.setColumnsSource(null);
    expect(
      await missing.store.submit(
        missing.store.profile.exportRequest(source(), {
          purpose: 'report',
          format: 'csv',
          schedule: null,
          columns: ['fullName'],
        }),
      ),
    ).toBe(false);
    expect(missing.request).not.toHaveBeenCalled();
    expect(missing.store.submitError()).toBe(USER_EXPORT_CATEGORY_CHANGED_TEXT);
  });

  it('refuses invalid columns, mismatched requests and stale setup before any POST', async () => {
    const { store, request } = setup();
    store.openReport(48, ['fullName']);
    for (const bad of [
      {
        purpose: 'report' as const,
        gridId: 'users',
        tabId: TAB,
        sort: { field: 'fullName', direction: 'asc' },
        columns: [],
      },
      {
        purpose: 'report' as const,
        gridId: 'users',
        tabId: TAB,
        sort: { field: 'fullName', direction: 'asc' },
        columns: ['fullName', 'fullName'],
      },
      {
        purpose: 'report' as const,
        gridId: 'users',
        tabId: TAB,
        sort: { field: 'fullName', direction: 'asc' },
        columns: ['attr:Missing.value'],
      },
      {
        purpose: 'report' as const,
        gridId: 'users',
        tabId: TAB,
        sort: { field: 'fullName', direction: 'asc' },
        columns: ['primaryEmail'],
      },
      {
        purpose: 'report' as const,
        gridId: 'users',
        tabId: TAB,
        sort: { field: 'fullName', direction: 'asc' },
        columns: ['fullName'],
        format: 'sheet',
      },
      {
        purpose: 'edit' as const,
        gridId: 'users',
        tabId: TAB,
        sort: { field: 'fullName', direction: 'asc' },
        columns: ['fullName'],
      },
    ]) {
      expect(await store.submit(bad as never)).toBe(false);
    }
    expect(request).not.toHaveBeenCalled();
  });

  it('never sends on zero, 50,000 is allowed and 50,001 and 62,480 are refused', async () => {
    const zero = setup({ selectedCount: 0 });
    zero.store.openExport(0);
    zero.selectedCount.set(48);
    expect(
      await zero.store.submit(
        zero.store.profile.exportRequest(source(), {
          purpose: 'edit',
          format: 'csv',
          schedule: null,
          columns: [],
        }),
      ),
    ).toBe(false);
    expect(zero.request).not.toHaveBeenCalled();

    for (const [count, allowed] of [
      [50000, true],
      [50001, false],
      [62480, false],
    ] as const) {
      const { store, request } = setup({ selectedCount: count });
      store.openExport(count);
      expect(store.open()).toBe(true);
      if (!allowed) expect(store.overLimit()).toBe(true);
      const sent = await store.submit(
        store.profile.exportRequest(source(), {
          purpose: 'edit',
          format: 'csv',
          schedule: null,
          columns: [],
        }),
      );
      expect(sent).toBe(allowed);
      if (allowed) {
        expect(
          request.mock.calls.filter(([path]) => path === '/api/users/exports'),
        ).toHaveLength(1);
      } else {
        expect(request).not.toHaveBeenCalled();
        expect(store.submitError()).toBe(userExportLimitText(count, 'edit'));
      }
    }
  });
});

describe('one start (behavior 2)', () => {
  it('holds the first send and sends one POST on a second click', async () => {
    let release: (value: Response) => void = () => undefined;
    const held = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const { store, request } = setup({
      respond: (path) => {
        if (path === '/api/users/exports') return held;
        return Response.json(userJob());
      },
    });
    store.openReport(48, ['fullName']);
    const body = store.profile.exportRequest(source(), {
      purpose: 'report',
      format: 'csv',
      schedule: null,
      columns: ['fullName'],
    });
    const first = store.submit(body);
    expect(store.submitting()).toBe(true);
    expect(await store.submit(body)).toBe(false);
    expect(request).toHaveBeenCalledTimes(1);
    release(
      Response.json(
        {
          jobId: '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
          displayId: 'EXP-001',
          status: 'accepted',
          rows: 48,
          omittedCount: 2,
        },
        { status: 201 },
      ),
    );
    expect(await first).toBe(true);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[0]).toEqual(['/api/users/exports', body]);
    expect(request.mock.calls[1]).toEqual(['/api/jobs/EXP-001']);
    expect(store.displayId()).toBe('EXP-001');
    expect(store.step()).toBe('monitor');
    expect(store.activeJobs().report?.displayId).toBe('EXP-001');
    expect(store.activeJobs().report?.omittedCount).toBe(2);
    expect(store.activeJobs().edit).toBeNull();
  });

  it('sends one POST for a double click with an immediate success', async () => {
    const { store, request } = setup();
    store.openExport(48);
    const body = store.profile.exportRequest(source(), {
      purpose: 'edit',
      format: 'csv',
      schedule: null,
      columns: [],
    });
    const [first, second] = await Promise.all([
      store.submit(body),
      store.submit(body),
    ]);
    expect([first, second].filter(Boolean)).toHaveLength(1);
    expect(
      request.mock.calls.filter(([path]) => path === '/api/users/exports'),
    ).toHaveLength(1);
  });

  it('sends one POST for a double click with an immediate refusal', async () => {
    const { store, request } = setup({
      respond: (path) =>
        path === '/api/users/exports'
          ? Response.json({ reason: 'selection-expired' }, { status: 409 })
          : Response.json(userJob()),
    });
    store.openExport(48);
    const body = store.profile.exportRequest(source(), {
      purpose: 'edit',
      format: 'csv',
      schedule: null,
      columns: [],
    });
    const first = await store.submit(body);
    const second = await store.submit(body);
    expect(first).toBe(false);
    expect(second).toBe(false);
    expect(request).toHaveBeenCalledTimes(1);
    expect(store.submitError()).toBe(USER_EXPORT_SELECTION_EXPIRED_TEXT);
  });

  it('does not repeat an unconfirmed start after a lost answer or invalid receipt', async () => {
    const lost = setup({
      respond: (path) => {
        if (path === '/api/users/exports') throw new Error('offline');
        return Response.json(userJob());
      },
    });
    lost.store.openExport(48);
    const body = lost.store.profile.exportRequest(source(), {
      purpose: 'edit',
      format: 'csv',
      schedule: null,
      columns: [],
    });
    expect(await lost.store.submit(body)).toBe(false);
    expect(lost.request).toHaveBeenCalledTimes(1);
    expect(lost.store.submitError()).toBe(USER_EXPORT_UNCONFIRMED_TEXT);
    // A later click with the same setup sends nothing.
    await new Promise((resolve) => setTimeout(resolve, 750));
    expect(await lost.store.submit(body)).toBe(false);
    expect(lost.request).toHaveBeenCalledTimes(1);

    const invalid = setup({
      respond: (path) =>
        path === '/api/users/exports'
          ? Response.json(
              {
                jobId: '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
                displayId: 'EXP-001',
                status: 'accepted',
                rows: 48,
              },
              { status: 201 },
            )
          : Response.json(userJob()),
    });
    invalid.store.openReport(48, ['fullName']);
    const reportBody = invalid.store.profile.exportRequest(source(), {
      purpose: 'report',
      format: 'csv',
      schedule: null,
      columns: ['fullName'],
    });
    expect(await invalid.store.submit(reportBody)).toBe(false);
    expect(invalid.request).toHaveBeenCalledTimes(1);
    expect(invalid.store.submitError()).toBe(USER_EXPORT_UNCONFIRMED_TEXT);
    await new Promise((resolve) => setTimeout(resolve, 750));
    expect(await invalid.store.submit(reportBody)).toBe(false);
    expect(invalid.request).toHaveBeenCalledTimes(1);
    expect(invalid.store.activeJobs().report).toBeNull();
  });

  it('keeps one retained job per purpose and Done releases only its own entry', async () => {
    const details: Record<string, JobDetail> = {
      'EXP-001': userJob({ displayId: 'EXP-001', purpose: 'edit' }),
      'EXP-002': userJob({ displayId: 'EXP-002', purpose: 'report' }),
    };
    const { store, request } = setup({
      respond: (path, body) => {
        if (path === '/api/users/exports') {
          const purpose = (body as { purpose: string }).purpose;
          const displayId = purpose === 'edit' ? 'EXP-001' : 'EXP-002';
          return Response.json(
            {
              jobId: '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
              displayId,
              status: 'accepted',
              rows: 48,
              omittedCount: purpose === 'edit' ? 2 : 0,
            },
            { status: 201 },
          );
        }
        const id = path.split('/').at(-1)!;
        return Response.json(details[id] ?? userJob());
      },
    });
    store.openExport(48);
    expect(
      await store.submit(
        store.profile.exportRequest(source(), {
          purpose: 'edit',
          format: 'csv',
          columns: [],
          schedule: null,
        }),
      ),
    ).toBe(true);
    await flush();
    store.close();
    expect(store.activeJobs().edit?.displayId).toBe('EXP-001');
    store.openReport(48, ['fullName']);
    expect(
      await store.submit(
        store.profile.exportRequest(source(), {
          purpose: 'report',
          format: 'csv',
          schedule: null,
          columns: ['fullName'],
        }),
      ),
    ).toBe(true);
    await flush();
    expect(store.activeJobs().edit?.displayId).toBe('EXP-001');
    expect(store.activeJobs().report?.displayId).toBe('EXP-002');
    store.done();
    expect(store.activeJobs().report).toBeNull();
    expect(store.activeJobs().edit?.displayId).toBe('EXP-001');
    expect(
      request.mock.calls.filter(([path]) => path === '/api/users/exports'),
    ).toHaveLength(2);
  });

  it.each(['edit', 'report'] as const)(
    'resumes a held %s start when its setup reopens (S5-F2 F4)',
    async (purpose) => {
      const gate = deferred<Response>();
      const { store, request } = setup({
        respond: (path) =>
          path === '/api/users/exports'
            ? gate.promise
            : Response.json(userJob({ purpose })),
      });
      const columns = purpose === 'report' ? ['fullName'] : [];
      const open = () => {
        store.setColumnsSource(() => store.columns());
        if (purpose === 'report') store.openReport(48, [...columns]);
        else store.openExport(48);
      };
      const body = store.profile.exportRequest(source(), {
        purpose,
        format: 'csv',
        schedule: null,
        columns: [...columns],
      });
      open();
      const first = store.submit(body);
      expect(store.submitting()).toBe(true);
      // Close (X) and reopen the same entry while the POST is held.
      store.close();
      expect(store.open()).toBe(false);
      open();
      expect(store.open()).toBe(true);
      expect(store.step()).toBe('configure');
      expect(store.submitting()).toBe(true);
      // Beyond the 700 ms duplicate-click window the reopened view still sends nothing.
      await new Promise((resolve) => setTimeout(resolve, 750));
      expect(await store.submit(body)).toBe(false);
      expect(posts(request)).toHaveLength(1);
      gate.resolve(accepted());
      expect(await first).toBe(true);
      expect(store.step()).toBe('monitor');
      expect(store.displayId()).toBe('EXP-001');
      expect(store.activeJobs()[purpose]?.displayId).toBe('EXP-001');
      expect(posts(request)).toHaveLength(1);
      await flush();
      expect(store.job()?.displayId).toBe('EXP-001');
    },
  );

  it('keeps a report setup when a held edit start answers after close (S5-F2 F4)', async () => {
    const gate = deferred<Response>();
    let exportPosts = 0;
    const { store, request } = setup({
      respond: (path, body) => {
        if (path === '/api/users/exports') {
          exportPosts += 1;
          if (exportPosts === 1) return gate.promise;
          return accepted('EXP-002', 0);
        }
        const id = path.split('/').at(-1) ?? 'EXP-001';
        return Response.json(
          userJob({
            displayId: id,
            purpose:
              (body as { purpose?: string } | undefined)?.purpose ===
                'report' || id === 'EXP-002'
                ? 'report'
                : 'edit',
          }),
        );
      },
    });
    store.openExport(48);
    const editBody = store.profile.exportRequest(source(), {
      purpose: 'edit',
      format: 'csv',
      schedule: null,
      columns: [],
    });
    const first = store.submit(editBody);
    store.close();
    store.openReport(48, ['fullName']);
    expect(store.open()).toBe(true);
    expect(store.purpose()).toBe('report');
    expect(store.submitting()).toBe(true);
    gate.resolve(accepted());
    expect(await first).toBe(true);
    await flush();
    // The held edit start does not replace the report setup on screen.
    expect(store.open()).toBe(true);
    expect(store.purpose()).toBe('report');
    expect(store.step()).toBe('configure');
    expect(store.displayId()).toBeNull();
    expect(store.job()).toBeNull();
    expect(store.activeJobs().edit?.displayId).toBe('EXP-001');
    expect(store.submitting()).toBe(false);
    // The report setup now sends its own start and follows its own job.
    const reportBody = store.profile.exportRequest(source(), {
      purpose: 'report',
      format: 'csv',
      schedule: null,
      columns: ['fullName'],
    });
    expect(await store.submit(reportBody)).toBe(true);
    await flush();
    expect(posts(request)).toHaveLength(2);
    expect(store.activeJobs().report?.displayId).toBe('EXP-002');
    expect(store.displayId()).toBe('EXP-002');
    expect(store.job()?.displayId).toBe('EXP-002');
  });
});

describe('own job and file decision (behaviors 4 and 6)', () => {
  it("accepts this person's user export of the expected purpose and file", async () => {
    const { store, request } = setup();
    store.openExport(48);
    await store.submit(
      store.profile.exportRequest(source(), {
        purpose: 'edit',
        format: 'csv',
        columns: [],
        schedule: null,
      }),
    );
    await flush();
    expect(store.open()).toBe(true);
    expect(store.job()?.displayId).toBe('EXP-001');
    expect(store.job()?.exportFile?.canDownload).toBe(true);
    expect(request).toHaveBeenCalledWith('/api/jobs/EXP-001');
  });

  it('opens a fresh landing only after the detail passes, with the file route rule', async () => {
    const { store } = setup({
      respond: (path) =>
        path === '/api/jobs/EXP-001'
          ? Response.json(userJob({ purpose: 'report' }))
          : Response.json({}),
    });
    store.openLanding('EXP-001');
    expect(store.open()).toBe(false);
    expect(store.job()).toBeNull();
    await flush();
    expect(store.open()).toBe(true);
    expect(store.job()?.exportSummary?.purpose).toBe('report');
    expect(store.validLanding()).toBe('EXP-001');
  });

  it('ignores a malformed or non-export landing without a read', () => {
    const { store, request } = setup();
    store.openLanding('not-a-job');
    store.openLanding('UPD-001');
    store.openLanding('EXP-');
    expect(request).not.toHaveBeenCalled();
    expect(store.open()).toBe(false);
    expect(store.validLanding()).toBeNull();
  });

  it.each([
    ['wrong display ID', userJob({ displayId: 'EXP-999' })],
    [
      'device action',
      userJob({ action: 'export-devices', entityType: 'device' }),
    ],
    [
      'another person',
      userJob({
        requestedBy: {
          id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          displayName: 'Other',
        },
      }),
    ],
    ['device entity', userJob({ entityType: 'device' })],
    ['sheet format', userJob({ file: { format: 'sheet' } })],
    [
      'sheet link',
      userJob({ file: { sheetUrl: 'https://example.org/sheet' } }),
    ],
    ['expiry', userJob({ file: { expiresAt: '2026-12-25T00:00:00.000Z' } })],
    ['missing file size', userJob({ file: { sizeBytes: null } })],
    [
      'sheet phase',
      userJob({
        phase: { name: 'create-sheet', done: 0, total: 48 },
        file: null,
      }),
    ],
    ['running file', userJob({ status: 'running' })],
    ['no file', userJob({ file: null })],
  ])(
    'refuses a landing with %s and holds no dialog, job or link',
    async (_, detail) => {
      const { store } = setup({
        respond: (path) =>
          path.startsWith('/api/jobs/')
            ? Response.json(detail)
            : Response.json({}),
      });
      store.openLanding('EXP-001');
      await flush();
      if (_ === 'no file') {
        // A job without a file at the completed status is valid facts but no file link.
        expect(store.open()).toBe(true);
        expect(store.job()?.exportFile).toBeNull();
        expect(store.validLanding()).toBe('EXP-001');
        return;
      }
      expect(store.open()).toBe(false);
      expect(store.job()).toBeNull();
      expect(store.displayId()).toBeNull();
      expect(store.validLanding()).toBeNull();
    },
  );

  it('refuses a fresh landing of the opposite purpose to the retained job', async () => {
    let gets = 0;
    const { store, request } = setup({
      respond: (path) => {
        if (path === '/api/users/exports')
          return Response.json(
            {
              jobId: '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
              displayId: 'EXP-001',
              status: 'accepted',
              rows: 48,
              omittedCount: 0,
            },
            { status: 201 },
          );
        if (path === '/api/jobs/EXP-001') {
          gets += 1;
          return Response.json(
            userJob({ purpose: gets === 1 ? 'edit' : 'report' }),
          );
        }
        return Response.json({}, { status: 404 });
      },
    });
    store.openExport(48);
    await store.submit(
      store.profile.exportRequest(source(), {
        purpose: 'edit',
        format: 'csv',
        columns: [],
        schedule: null,
      }),
    );
    await flush();
    expect(store.job()?.exportSummary?.purpose).toBe('edit');
    const calls = request.mock.calls.length;
    // A fresh landing of EXP-001 as report cannot replace the retained edit job.
    store.openLanding('EXP-001');
    expect(store.job()).toBeNull();
    await flush();
    expect(store.open()).toBe(false);
    expect(store.job()).toBeNull();
    expect(store.validLanding()).toBeNull();
    expect(request.mock.calls.length).toBe(calls + 1);
  });
});

describe('old answers, identity and landing links (behavior 5)', () => {
  it('ignores a held landing answer after the person or permission version changes', async () => {
    let release: (value: Response) => void = () => undefined;
    const held = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const { store, session } = setup({
      respond: () => held,
    });
    store.openLanding('EXP-001');
    session.set({
      ...session()!,
      identity: { ...session()!.identity, permissionVersion: 2 },
    });
    TestBed.flushEffects();
    release(Response.json(userJob()));
    await flush();
    expect(store.open()).toBe(false);
    expect(store.job()).toBeNull();
    expect(store.validLanding()).toBeNull();
  });

  it('ignores a held read of a closed dialog and accepts the later attempt only', async () => {
    const readers: ((value: Response) => void)[] = [];
    const { store } = setup({
      respond: (path) => {
        if (path !== '/api/jobs/EXP-001')
          return Response.json(
            {
              jobId: '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
              displayId: 'EXP-001',
              status: 'accepted',
              rows: 48,
              omittedCount: 0,
            },
            { status: 201 },
          );
        return new Promise<Response>((resolve) => readers.push(resolve));
      },
    });
    store.openExport(48);
    await store.submit(
      store.profile.exportRequest(source(), {
        purpose: 'edit',
        format: 'csv',
        columns: [],
        schedule: null,
      }),
    );
    // The first detail read is held. Close and open the retained job again.
    expect(readers).toHaveLength(1);
    store.close();
    store.openExport(48);
    expect(readers).toHaveLength(1);
    // A late answer to the first attempt paints nothing; the queued read starts after it.
    readers[0](Response.json(userJob({ file: { canDownload: false } })));
    await flush();
    expect(readers).toHaveLength(2);
    expect(store.job()).toBeNull();
    // The second answer paints its own facts.
    readers[1](Response.json(userJob()));
    await flush();
    expect(store.job()?.displayId).toBe('EXP-001');
    expect(store.job()?.exportFile?.canDownload).toBe(true);
  });

  it('accepts the landing again after close and a fresh openJob', async () => {
    const { store, request } = setup({
      respond: (path) =>
        path === '/api/jobs/EXP-001'
          ? Response.json(userJob())
          : Response.json({}),
    });
    for (let round = 0; round < 2; round += 1) {
      store.openLanding('EXP-001');
      await flush();
      expect(store.validLanding()).toBe('EXP-001');
      expect(store.open()).toBe(true);
      store.close();
      store.clearLanding();
    }
    expect(
      request.mock.calls.filter(([path]) => path === '/api/jobs/EXP-001'),
    ).toHaveLength(2);
  });

  it('clears stale content and links when a read is denied', async () => {
    let status = 200;
    const { store } = setup({
      respond: (path) => {
        if (path !== '/api/jobs/EXP-001') return Response.json({});
        return status === 200
          ? Response.json(userJob())
          : Response.json({}, { status: 403 });
      },
    });
    store.openLanding('EXP-001');
    await flush();
    expect(store.job()).not.toBeNull();
    status = 403;
    store.openJob('EXP-001');
    expect(store.job()).toBeNull();
    await flush();
    expect(store.job()).toBeNull();
    expect(store.displayId()).toBe('EXP-001');
    expect(store.error()).toBe('The export state is unavailable.');
    expect(store.step()).toBe('monitor');
  });

  it('raises no dialog for a fresh landing whose read is denied', async () => {
    const { store } = setup({
      respond: (path) =>
        path === '/api/jobs/EXP-001'
          ? Response.json({}, { status: 403 })
          : Response.json({}),
    });
    store.openLanding('EXP-001');
    await flush();
    expect(store.open()).toBe(false);
    expect(store.job()).toBeNull();
    expect(store.validLanding()).toBeNull();
    expect(store.error()).toBe('The export state is unavailable.');
  });

  it('ignores a held landing answer after the person changes', async () => {
    const gate = deferred<Response>();
    const { store, session } = setup({ respond: () => gate.promise });
    store.openLanding('EXP-001');
    session.set({
      ...session()!,
      identity: {
        ...session()!.identity,
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      },
    });
    TestBed.flushEffects();
    gate.resolve(Response.json(userJob()));
    await flush();
    expect(store.open()).toBe(false);
    expect(store.job()).toBeNull();
    expect(store.validLanding()).toBeNull();
  });

  it.each(['person', 'permission version'] as const)(
    'ignores a held POST answer after the %s changes',
    async (change) => {
      const gate = deferred<Response>();
      const { store, session, request } = setup({
        respond: (path) =>
          path === '/api/users/exports'
            ? gate.promise
            : Response.json(userJob()),
      });
      store.openExport(48);
      const first = store.submit(
        store.profile.exportRequest(source(), {
          purpose: 'edit',
          format: 'csv',
          schedule: null,
          columns: [],
        }),
      );
      expect(store.submitting()).toBe(true);
      session.set({
        ...session()!,
        identity: {
          ...session()!.identity,
          ...(change === 'person'
            ? { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }
            : { permissionVersion: 2 }),
        },
      });
      TestBed.flushEffects();
      gate.resolve(accepted());
      expect(await first).toBe(false);
      expect(posts(request)).toHaveLength(1);
      expect(store.activeJobs().edit).toBeNull();
      expect(store.open()).toBe(false);
      expect(store.displayId()).toBeNull();
      expect(store.job()).toBeNull();
      expect(store.submitting()).toBe(false);
    },
  );

  it('ignores a held landing answer after the link is abandoned (S5-F2 F5)', async () => {
    const gate = deferred<Response>();
    const { store } = setup({ respond: () => gate.promise });
    store.openLanding('EXP-001');
    expect(store.open()).toBe(false);
    store.abandonLanding();
    gate.resolve(Response.json(userJob()));
    await flush();
    expect(store.open()).toBe(false);
    expect(store.job()).toBeNull();
    expect(store.displayId()).toBeNull();
    expect(store.validLanding()).toBeNull();
    expect(store.loading()).toBe(false);
  });

  it('closes a valid landing on abandon and keeps the accepted work (S5-F2 F5)', async () => {
    const { store } = setup({
      respond: (path) =>
        path === '/api/users/exports' ? accepted() : Response.json(userJob()),
    });
    store.openExport(48);
    expect(
      await store.submit(
        store.profile.exportRequest(source(), {
          purpose: 'edit',
          format: 'csv',
          schedule: null,
          columns: [],
        }),
      ),
    ).toBe(true);
    await flush();
    expect(store.open()).toBe(true);
    expect(store.job()?.exportFile?.canDownload).toBe(true);
    // Reopen the retained job from its ?job= link, then leave to a bare link.
    store.close();
    expect(store.open()).toBe(false);
    store.openLanding('EXP-001');
    await flush();
    expect(store.open()).toBe(true);
    expect(store.validLanding()).toBe('EXP-001');
    expect(store.job()?.exportFile?.canDownload).toBe(true);
    store.abandonLanding();
    expect(store.open()).toBe(false);
    expect(store.job()).toBeNull();
    expect(store.displayId()).toBeNull();
    expect(store.validLanding()).toBeNull();
    expect(store.activeJobs().edit?.displayId).toBe('EXP-001');
  });

  it.each(['403', 'missing flag', 'string flag', 'network'] as const)(
    'clears a shown file when an in-place refresh answers %s (S5-F2 F1)',
    async (mode) => {
      const fake = new FakeSource();
      let refresh = false;
      const ready = userJob();
      const raw =
        mode === 'missing flag'
          ? {
              ...ready,
              exportFile: Object.fromEntries(
                Object.entries(ready.exportFile!).filter(
                  ([key]) => key !== 'canDownload',
                ),
              ),
            }
          : mode === 'string flag'
            ? {
                ...ready,
                exportFile: { ...ready.exportFile, canDownload: 'yes' },
              }
            : ready;
      const { store, request } = setup({
        respond: (path) => {
          if (!path.startsWith('/api/jobs/')) return Response.json({});
          if (!refresh) return Response.json(ready);
          if (mode === '403') return Response.json({}, { status: 403 });
          if (mode === 'network') throw new Error('offline');
          return Response.json(raw);
        },
      });
      store.eventSource = () => fake as never;
      store.openLanding('EXP-001');
      await flush();
      expect(store.open()).toBe(true);
      expect(store.job()?.exportFile?.canDownload).toBe(true);
      refresh = true;
      fake.emit('job-changed', jobChanged());
      await new Promise((resolve) => setTimeout(resolve, 320));
      expect(store.job()).toBeNull();
      expect(store.step()).toBe('monitor');
      expect(store.loading()).toBe(false);
      expect(store.error()).not.toBe('');
      expect(
        request.mock.calls.some(([path]) => String(path).endsWith('/file')),
      ).toBe(false);
      store.close();
    },
  );

  it('keeps the file facts and removes the link on a valid false refresh (S5-F2 F1)', async () => {
    const fake = new FakeSource();
    let refresh = false;
    const { store } = setup({
      respond: (path) =>
        path.startsWith('/api/jobs/')
          ? Response.json(
              refresh ? userJob({ file: { canDownload: false } }) : userJob(),
            )
          : Response.json({}),
    });
    store.eventSource = () => fake as never;
    store.openLanding('EXP-001');
    await flush();
    expect(store.job()?.exportFile?.canDownload).toBe(true);
    refresh = true;
    fake.emit('job-changed', jobChanged());
    await new Promise((resolve) => setTimeout(resolve, 320));
    expect(store.open()).toBe(true);
    expect(store.step()).toBe('file');
    expect(store.job()?.exportFile?.canDownload).toBe(false);
    expect(store.job()?.exportFile?.rows).toBe(48);
    expect(store.error()).toBe('');
    store.close();
  });
});

describe('page exit fences grid-started work (S5-F2 F5)', () => {
  it.each([
    ['edit', 'EXP-001', []],
    ['report', 'EXP-002', ['fullName']],
  ] as const)(
    'ends the %s view and its held read on page exit, then re-reads on explicit reopen',
    async (purpose, displayId, columns) => {
      const first = deferred<Response>();
      const second = deferred<Response>();
      let reads = 0;
      const { store, request } = setup({
        respond: (path) => {
          if (path === '/api/users/exports') return accepted(displayId);
          if (path === `/api/jobs/${displayId}`) {
            reads += 1;
            return reads === 1 ? first.promise : second.promise;
          }
          return Response.json({}, { status: 404 });
        },
      });
      store.setColumnsSource(() => store.columns());
      if (purpose === 'report') store.openReport(48, [...columns]);
      else store.openExport(48);
      const body = store.profile.exportRequest(source(), {
        purpose,
        format: 'csv',
        columns: [...columns],
        schedule: null,
      });
      expect(await store.submit(body)).toBe(true);
      await flush();
      expect(store.open()).toBe(true);
      expect(store.displayId()).toBe(displayId);
      expect(store.job()).toBeNull();
      expect(reads).toBe(1);

      // Leaving bare /users ends the dialog view and fences the held detail read.
      store.leaveView();
      expect(store.open()).toBe(false);
      expect(store.displayId()).toBeNull();
      expect(store.job()).toBeNull();
      expect(store.loading()).toBe(false);
      expect(store.activeJobs()[purpose]?.displayId).toBe(displayId);
      first.resolve(Response.json(userJob({ displayId, purpose })));
      await flush();
      expect(store.open()).toBe(false);
      expect(store.job()).toBeNull();
      expect(store.displayId()).toBeNull();

      // An explicit reopen reads the current detail before showing a job or a link.
      if (purpose === 'report') store.openReport(48, [...columns]);
      else store.openExport(48);
      await flush();
      expect(reads).toBe(2);
      expect(store.open()).toBe(true);
      expect(store.job()).toBeNull();
      expect(store.displayId()).toBe(displayId);
      second.resolve(
        Response.json(
          userJob({ displayId, purpose, file: { canDownload: false } }),
        ),
      );
      await flush();
      expect(store.job()?.displayId).toBe(displayId);
      expect(store.job()?.exportFile?.canDownload).toBe(false);
      expect(posts(request)).toHaveLength(1);
      expect(
        request.mock.calls.some(([path]) => String(path).endsWith('/file')),
      ).toBe(false);
    },
  );

  it('keeps both accepted purposes in the tab when the page exits', async () => {
    const { store, request } = setup({
      respond: (path, body) => {
        if (path === '/api/users/exports') {
          const purpose = (body as { purpose: string }).purpose;
          return accepted(purpose === 'report' ? 'EXP-002' : 'EXP-001');
        }
        if (path === '/api/jobs/EXP-001')
          return Response.json(
            userJob({ displayId: 'EXP-001', purpose: 'edit' }),
          );
        if (path === '/api/jobs/EXP-002')
          return Response.json(
            userJob({ displayId: 'EXP-002', purpose: 'report' }),
          );
        return Response.json({}, { status: 404 });
      },
    });
    store.setColumnsSource(() => ['fullName'] as never);
    store.openExport(48);
    expect(
      await store.submit(
        store.profile.exportRequest(source(), {
          purpose: 'edit',
          format: 'csv',
          columns: [],
          schedule: null,
        }),
      ),
    ).toBe(true);
    await flush();
    store.openReport(48, ['fullName']);
    expect(
      await store.submit(
        store.profile.exportRequest(source(), {
          purpose: 'report',
          format: 'csv',
          columns: ['fullName'],
          schedule: null,
        }),
      ),
    ).toBe(true);
    await flush();
    expect(store.activeJobs().edit?.displayId).toBe('EXP-001');
    expect(store.activeJobs().report?.displayId).toBe('EXP-002');
    expect(store.displayId()).toBe('EXP-002');

    store.leaveView();
    expect(store.open()).toBe(false);
    expect(store.job()).toBeNull();
    expect(store.displayId()).toBeNull();
    expect(store.activeJobs().edit?.displayId).toBe('EXP-001');
    expect(store.activeJobs().report?.displayId).toBe('EXP-002');
    expect(
      request.mock.calls.some(([path]) => String(path).includes('/cancel')),
    ).toBe(false);

    store.openExport(48);
    await flush();
    expect(store.purpose()).toBe('edit');
    expect(store.displayId()).toBe('EXP-001');
    expect(store.job()?.exportSummary?.purpose).toBe('edit');
    store.leaveView();
    store.openReport(48, ['fullName']);
    await flush();
    expect(store.purpose()).toBe('report');
    expect(store.displayId()).toBe('EXP-002');
    expect(store.job()?.exportSummary?.purpose).toBe('report');
  });

  it('keeps a held start across page exit and resumes its accepted job on reopen', async () => {
    const gate = deferred<Response>();
    let get = 0;
    const { store, request } = setup({
      respond: (path) => {
        if (path === '/api/users/exports') return gate.promise;
        if (path === '/api/jobs/EXP-001') {
          get += 1;
          return Response.json(userJob());
        }
        return Response.json({}, { status: 404 });
      },
    });
    store.openExport(48);
    const sending = store.submit(
      store.profile.exportRequest(source(), {
        purpose: 'edit',
        format: 'csv',
        columns: [],
        schedule: null,
      }),
    );
    expect(store.submitting()).toBe(true);
    store.leaveView();
    expect(store.open()).toBe(false);
    expect(store.displayId()).toBeNull();
    expect(store.activeJobs().edit).toBeNull();
    gate.resolve(accepted());
    expect(await sending).toBe(true);
    await flush();
    expect(store.open()).toBe(false);
    expect(store.job()).toBeNull();
    expect(store.displayId()).toBeNull();
    expect(store.activeJobs().edit?.displayId).toBe('EXP-001');
    expect(get).toBe(0);

    store.openExport(48);
    await flush();
    expect(get).toBe(1);
    expect(store.open()).toBe(true);
    expect(store.job()?.displayId).toBe('EXP-001');
    expect(posts(request)).toHaveLength(1);
  });
});

/* ---------- S5-F3 import (Users grid) ---------- */

const IMPORT_PLAN = () => ({
  planId: '11111111-1111-4111-8111-111111111111',
  revision: 1,
  state: 'open' as const,
  expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  changedBy: null,
  changedAt: null,
});

const importDetail = (overrides: Record<string, unknown> = {}): JobDetail =>
  jobDetailSchema.parse({
    ...userJob(),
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
      rowsRead: 1,
      candidateRows: 1,
      tabTitle: null,
      refusalText: null,
    },
    plan: IMPORT_PLAN(),
    importDisplayId: null,
    planJobs: null,
    executionCounts: null,
    ...overrides,
  });

const importReport = (overrides: Record<string, unknown> = {}) => ({
  jobId: '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
  displayId: 'IMP-001',
  view: 'proposed',
  page: 0,
  pageCount: 1,
  total: 1,
  rows: [
    {
      row: 2,
      userId: 'u-1',
      userName: 'Ada Example',
      primaryEmail: 'ada@example.org',
      googleRole: null,
      changes: [
        { type: 'status', currentValue: 'active', newValue: 'suspended' },
      ],
      reasons: [],
      warnings: [],
      notRun: null,
    },
  ],
  counts: {
    rows: 1,
    unchanged: 0,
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
    suspendedNames: ['Ada Example'],
  },
  plan: IMPORT_PLAN(),
  ...overrides,
});

const executedImportDetail = (overrides: Record<string, unknown> = {}) =>
  importDetail({
    status: 'completed',
    plan: { ...IMPORT_PLAN(), state: 'executed' },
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
      notRun: 0,
    },
    ...overrides,
  });

const importPlanEvent = (revision = 5) =>
  new MessageEvent('job-changed', {
    data: JSON.stringify({
      type: 'job-changed',
      jobId: '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
      displayId: 'IMP-001',
      revision,
      requestedBy: PERSON,
    }),
  });

const executedAnswer = () =>
  Response.json({
    plan: { ...IMPORT_PLAN(), state: 'executed' },
    receipt: {
      jobId: '22222222-2222-4222-8222-222222222222',
      displayId: 'CHG-001',
      action: 'apply-user-import',
      status: 'accepted',
      userCount: 1,
    },
    notRunCount: 0,
  });

const cancelledPlan = (revision = 2) => ({
  ...IMPORT_PLAN(),
  revision,
  state: 'cancelled' as const,
  changedBy: { id: PERSON, displayName: 'Ada Admin' },
  changedAt: new Date().toISOString(),
});
const expiredPlan = (revision = 2) => ({
  ...IMPORT_PLAN(),
  revision,
  state: 'expired' as const,
});
const executedPlan = (revision = 2) => ({
  ...IMPORT_PLAN(),
  revision,
  state: 'executed' as const,
});

const importFile = () =>
  new File(
    [
      'User ID,Name,Primary email,Current status,New status,Organization unit,Checksum\r\nu-1,Ada Example,ada@example.org,ACTIVE,SUSPENDED,,x\r\n',
    ],
    'users.csv',
  );

const reportFor = (path: string) => {
  const view = new URL(path, 'http://x').searchParams.get('view') ?? 'proposed';
  if (view === 'proposed') return importReport();
  return importReport({ view, total: 0, rows: [], pageCount: 1 });
};

/** The eight outcome counts of one change-rows page. */
const outcomeCount = (
  all: number,
  extra: Partial<Record<string, number>> = {},
) => ({
  all,
  succeeded: all,
  failed: 0,
  unknown: 0,
  skipped: 0,
  cancelled: 0,
  pending: 0,
  ...extra,
});

/** One user of a user import change job, with one status change. */
const userResultRow = (index: number, outcome: string) => ({
  row: index + 2,
  userId: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
  userName: `Example User ${index + 1}`,
  primaryEmail: `user${index + 1}@example.org`,
  outcome,
  failureText:
    outcome === 'failed' || outcome === 'unknown'
      ? 'Google did not confirm this change.'
      : null,
  changes: [{ type: 'status', currentValue: 'active', newValue: 'suspended' }],
});

const USER_RESULT_ROWS = [
  ...Array.from({ length: 7 }, (_, index) => userResultRow(index, 'succeeded')),
  userResultRow(7, 'failed'),
  userResultRow(8, 'unknown'),
  userResultRow(9, 'failed'),
];
const USER_FAILED_ROWS = USER_RESULT_ROWS.filter((row) =>
  ['failed', 'unknown'].includes(row.outcome),
);

/** A change-rows page: 10 changes of 14 in All changes, and the 3 Failed ones. */
const userResultsPage = (view: 'all' | 'failed') => {
  const changes = outcomeCount(14, { succeeded: 11, failed: 2, unknown: 1 });
  const rows = view === 'all' ? USER_RESULT_ROWS : USER_FAILED_ROWS;
  return {
    view,
    page: 0,
    pageCount: view === 'all' ? 2 : 1,
    total: view === 'all' ? changes.all : changes.failed + changes.unknown,
    rows,
    totals: { users: changes, changes },
  };
};

const USER_EXECUTED_COUNTS = {
  succeeded: 11,
  failed: 2,
  unknown: 1,
  skipped: 0,
  expired: 0,
  cancelled: 0,
  pending: 0,
  notRun: 2,
};

/** An executed import detail whose change job still names one revision. */
const executedResultsDetail = (
  revision: number,
  chgRevision: number,
  overrides: Record<string, unknown> = {},
) => {
  const base = executedImportDetail({
    revision,
    plan: { ...IMPORT_PLAN(), state: 'executed' },
    executionCounts: USER_EXECUTED_COUNTS,
  });
  return executedImportDetail({
    ...base,
    planJobs: (base.planJobs ?? []).map((job) => ({
      ...job,
      revision: chgRevision,
    })),
    ...overrides,
  });
};

/** A running executed import whose change job has all 14 changes pending. */
const runningResultsDetail = (revision: number, chgRevision: number) => {
  const base = executedResultsDetail(revision, chgRevision, {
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
      notRun: 0,
    },
  });
  return executedResultsDetail(revision, chgRevision, {
    ...base,
    planJobs: (base.planJobs ?? []).map((job) => ({
      ...job,
      status: 'running',
      finishedAt: null,
      revision: chgRevision,
      progress: {
        ...job.progress,
        total: 14,
        succeeded: 0,
        failed: 0,
        unknown: 0,
        pending: 14,
      },
    })),
  });
};

/** The Not run page of a change job: two rows with their contract reasons. */
const userNotRunReport = () =>
  importReport({
    view: 'not-run',
    total: 2,
    rows: [
      {
        row: 12,
        userId: '00000000-0000-4000-8000-000000000012',
        userName: 'Example Twelve',
        primaryEmail: 'twelve@example.org',
        googleRole: null,
        changes: [
          { type: 'status', currentValue: 'active', newValue: 'suspended' },
        ],
        reasons: [],
        warnings: [],
        notRun: {
          reason: 'changed-after-validation',
          text: 'Value changed after validation',
        },
      },
      {
        row: 13,
        userId: '00000000-0000-4000-8000-000000000013',
        userName: 'Example Thirteen',
        primaryEmail: 'thirteen@example.org',
        googleRole: null,
        changes: [
          { type: 'status', currentValue: 'active', newValue: 'suspended' },
        ],
        reasons: [],
        warnings: [],
        notRun: { reason: 'no-change-needed', text: 'Value already matches' },
      },
    ],
    counts: {
      rows: 14,
      unchanged: 0,
      noChangeNeeded: 0,
      proposed: 14,
      rejected: 0,
    },
    summary: {
      changes: 14,
      attributeChanges: 0,
      attributeUsers: 0,
      moves: 0,
      reactivations: 0,
      suspensions: 14,
      googleAdministrators: 0,
      suspendedAdministrators: 0,
      suspendedNames: [],
    },
    plan: null,
  });

/** One job-changed frame of the change job of an executed plan. */
const chgPlanEvent = (revision: number) =>
  new MessageEvent('job-changed', {
    data: JSON.stringify({
      type: 'job-changed',
      jobId: '22222222-2222-4222-8222-222222222222',
      displayId: 'CHG-001',
      revision,
      requestedBy: PERSON,
    }),
  });

const importResponder =
  (
    extra?: (
      path: string,
      body?: unknown,
    ) => Response | Promise<Response> | undefined,
  ) =>
  async (path: string, body?: unknown): Promise<Response> => {
    const handled = extra?.(path, body);
    if (handled) return handled;
    if (path === '/api/jobs/IMP-001') return Response.json(importDetail());
    if (path.startsWith('/api/users/imports/IMP-001/report'))
      return Response.json(reportFor(path));
    if (path.startsWith('/api/users/imports?') || path === '/api/users/imports')
      return Response.json(
        {
          jobId: '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
          displayId: 'IMP-001',
          status: 'accepted',
          mode: 'sync-changes',
          name: 'users.csv',
          sizeBytes: 120,
        },
        { status: 201 },
      );
    if (path.endsWith('/cancel'))
      return Response.json({ plan: { ...IMPORT_PLAN(), state: 'cancelled' } });
    if (path.endsWith('/revalidate'))
      return Response.json(
        {
          jobId: '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
          displayId: 'IMP-001',
          status: 'accepted',
          mode: 'sync-changes',
          name: 'users.csv',
          sizeBytes: 120,
        },
        { status: 201 },
      );
    if (path.endsWith('/execute'))
      return Response.json({
        plan: { ...IMPORT_PLAN(), state: 'executed' },
        receipt: {
          jobId: '22222222-2222-4222-8222-222222222222',
          displayId: 'CHG-001',
          action: 'apply-user-import',
          status: 'accepted',
          userCount: 1,
        },
        notRunCount: 0,
      });
    return Response.json({}, { status: 404 });
  };

const openImportPlan = async () => {
  const grid = setup({
    actions: IMPORT_ACTIONS,
    respond: importResponder(),
  });
  grid.store.openLanding('IMP-001');
  await flush();
  await flush();
  expect(grid.store.open()).toBe(true);
  expect(grid.store.step()).toBe('report');
  return grid;
};

const callsTo = (request: ReturnType<typeof vi.fn>, suffix: string) =>
  request.mock.calls.filter(([path]) => String(path).includes(suffix));

const setRights = (
  grid: ReturnType<typeof setup>,
  actions: readonly string[],
) => {
  grid.session.update((session) => ({
    ...session,
    identity: {
      ...session.identity,
      grants: actions.map((action) => ({
        action,
        scope: { kind: 'platform' as const },
      })),
      assetCoverage: actions.map((action) => ({
        action,
        coverage: 'scoped' as const,
      })),
    },
  }));
};

describe('import send guard (S5-F3 scope 4)', () => {
  it('blocks each import send for every guard term and coverage loss', async () => {
    const terms: {
      name: string;
      mutate: (grid: ReturnType<typeof setup>) => void;
      expected: string;
    }[] = [
      {
        name: 'offline',
        mutate: (g) => g.offline.set(true),
        expected: 'Import is unavailable while you are offline.',
      },
      {
        name: 'users:read',
        mutate: (g) =>
          setRights(g, ['users:write', 'users:bulk-actions', 'users:export']),
        expected: 'You do not have permission to import users.',
      },
      {
        name: 'users:write',
        mutate: (g) =>
          setRights(g, ['users:read', 'users:bulk-actions', 'users:export']),
        expected: 'You do not have permission to import users.',
      },
      {
        name: 'users:bulk-actions',
        mutate: (g) =>
          setRights(g, ['users:read', 'users:write', 'users:export']),
        expected: 'You do not have permission to import users.',
      },
      {
        name: 'users:read coverage',
        mutate: (g) =>
          g.session.update((s) => ({
            ...s,
            identity: {
              ...s.identity,
              assetCoverage: s.identity.assetCoverage.filter(
                (entry) => entry.action !== 'users:read',
              ),
            },
          })),
        expected: 'You do not have permission to import users.',
      },
      {
        name: 'users:write coverage',
        mutate: (g) =>
          g.session.update((s) => ({
            ...s,
            identity: {
              ...s.identity,
              assetCoverage: s.identity.assetCoverage.filter(
                (entry) => entry.action !== 'users:write',
              ),
            },
          })),
        expected: 'You do not have permission to import users.',
      },
      {
        name: 'users:bulk-actions coverage',
        mutate: (g) =>
          g.session.update((s) => ({
            ...s,
            identity: {
              ...s.identity,
              assetCoverage: s.identity.assetCoverage.filter(
                (entry) => entry.action !== 'users:bulk-actions',
              ),
            },
          })),
        expected: 'You do not have permission to import users.',
      },
      {
        name: 'person',
        mutate: (g) =>
          g.session.update((s) => ({
            ...s,
            identity: {
              ...s.identity,
              id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            },
          })),
        expected: 'Your session ended. Sign in again, then import.',
      },
      {
        name: 'permission version',
        mutate: (g) =>
          g.session.update((s) => ({
            ...s,
            identity: { ...s.identity, permissionVersion: 2 },
          })),
        expected: 'You do not have permission to import users.',
      },
      {
        name: 'connection generation',
        mutate: (g) =>
          g.users.sync.update((s) => (s ? { ...s, generation: 2 } : s)),
        expected: 'The Google connection changed. Import the file again.',
      },
      {
        name: 'customer',
        mutate: (g) =>
          g.users.sync.update((s) => (s ? { ...s, customerId: 'C0999' } : s)),
        expected: 'The Google connection changed. Import the file again.',
      },
      {
        name: 'no connection',
        mutate: (g) => g.users.sync.set(null),
        expected: 'Connect Google Workspace before you import users.',
      },
    ];
    for (const term of terms) {
      // Upload.
      {
        const grid = setup({
          actions: IMPORT_ACTIONS,
          respond: importResponder(),
        });
        grid.store.openImport();
        await grid.store.chooseImportFile(importFile());
        await flush();
        term.mutate(grid);
        const before = callsTo(grid.request, '/api/users/imports').length;
        expect(await grid.store.startValidation(), term.name).toBe(false);
        expect(callsTo(grid.request, '/api/users/imports').length).toBe(before);
        expect(grid.store.uploadError(), term.name).toBe(term.expected);
      }
      // Cancel import.
      {
        const grid = await openImportPlan();
        term.mutate(grid);
        const before = callsTo(grid.request, '/cancel').length;
        expect(await grid.store.cancelImport(), term.name).toBe(false);
        expect(callsTo(grid.request, '/cancel').length).toBe(before);
        expect(grid.store.actionError(), term.name).toBe(term.expected);
      }
      // Validate again.
      {
        const grid = await openImportPlan();
        term.mutate(grid);
        const before = callsTo(grid.request, '/revalidate').length;
        expect(await grid.store.revalidate(), term.name).toBe(false);
        expect(callsTo(grid.request, '/revalidate').length).toBe(before);
        expect(grid.store.actionError(), term.name).toBe(term.expected);
      }
      // Execute.
      {
        const grid = await openImportPlan();
        grid.store.typedPhrase.set('SUSPEND');
        term.mutate(grid);
        const before = callsTo(grid.request, '/execute').length;
        expect(await grid.store.execute(), term.name).toBe(false);
        expect(callsTo(grid.request, '/execute').length).toBe(before);
        expect(grid.store.executeError(), term.name).toBe(term.expected);
      }
    }
  });

  it('accepts an immediate second click once only for the upload start', async () => {
    const grid = setup({ actions: IMPORT_ACTIONS, respond: importResponder() });
    grid.store.openImport();
    await grid.store.chooseImportFile(importFile());
    await flush();
    const first = grid.store.startValidation();
    const second = grid.store.startValidation();
    expect(await Promise.all([first, second])).toEqual([true, false]);
    expect(callsTo(grid.request, '/api/users/imports')).toHaveLength(1);
  });
});

describe('own user import detail (S5-F3 scope 5)', () => {
  it.each([
    ['display ID', { displayId: 'IMP-002' }],
    ['action', { action: 'validate-device-import' }],
    ['entity type', { entityType: 'device' }],
    [
      'requester',
      {
        requestedBy: {
          id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          displayName: 'Other',
        },
      },
    ],
    [
      'source type',
      {
        importSource: {
          name: 'users.csv',
          sourceType: 'drive-csv',
          sizeBytes: 120,
          rowsRead: 1,
          candidateRows: 1,
          tabTitle: null,
          refusalText: null,
        },
      },
    ],
  ])('refuses an import with another %s', async (_, overrides) => {
    const grid = setup({
      actions: IMPORT_ACTIONS,
      respond: importResponder((path) =>
        path === '/api/jobs/IMP-001'
          ? Response.json(importDetail(overrides))
          : undefined,
      ),
    });
    grid.store.openLanding('IMP-001');
    await flush();
    expect(grid.store.open()).toBe(false);
    expect(grid.store.job()).toBeNull();
    expect(grid.store.reportLines()).toEqual([]);
    expect(grid.store.plan()).toBeNull();
    expect(callsTo(grid.request, '/report')).toHaveLength(0);
  });

  it('opens the valid user import report of this requester', async () => {
    const grid = await openImportPlan();
    expect(grid.store.job()?.displayId).toBe('IMP-001');
    expect(grid.store.plan()?.state).toBe('open');
    expect(grid.store.reportLines().length).toBeGreaterThan(0);
  });

  it('shows no row, link or plan button on reopen before the current read passes', async () => {
    const grid = await openImportPlan();
    const before = grid.store.reportLines().length;
    expect(before).toBeGreaterThan(0);
    let release: (value: Response) => void = () => undefined;
    const held = new Promise<Response>((resolve) => {
      release = resolve;
    });
    let hold = true;
    grid.request.mockImplementation(async (path: string) => {
      if (path === '/api/jobs/IMP-001' && hold) {
        hold = false;
        return held;
      }
      return importResponder()(path);
    });
    grid.store.close();
    grid.store.openImport();
    expect(grid.store.open()).toBe(true);
    expect(grid.store.reportLines()).toEqual([]);
    expect(grid.store.reportCounts()).toBeNull();
    expect(grid.store.plan()).toBeNull();
    expect(grid.store.detailFresh()).toBe(false);
    expect(grid.store.loading()).toBe(true);
    release(Response.json(importDetail()));
    await flush();
    await flush();
    expect(grid.store.detailFresh()).toBe(true);
    expect(grid.store.reportLines().length).toBeGreaterThan(0);
  });

  it('keeps one pending upload across close, reopen and page exit (guard 3)', async () => {
    const pending = deferred<Response>();
    let uploads = 0;
    const grid = setup({
      actions: IMPORT_ACTIONS,
      respond: (path, body) => {
        if (
          path.startsWith('/api/users/imports?') ||
          path === '/api/users/imports'
        ) {
          uploads += 1;
          return pending.promise;
        }
        return importResponder()(path, body);
      },
    });
    grid.store.openImport();
    await grid.store.chooseImportFile(importFile());
    await flush();
    const first = grid.store.startValidation();
    expect(grid.store.uploading()).toBe(true);
    expect(uploads).toBe(1);
    grid.store.close();
    grid.store.openImport();
    expect(grid.store.open()).toBe(true);
    expect(grid.store.step()).toBe('validation');
    expect(await grid.store.startValidation()).toBe(false);
    expect(uploads).toBe(1);
    grid.store.leaveView();
    grid.store.openImport();
    expect(await grid.store.startValidation()).toBe(false);
    expect(uploads).toBe(1);
    grid.store.close();
    pending.resolve(
      Response.json(
        {
          jobId: '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
          displayId: 'IMP-001',
          status: 'accepted',
          mode: 'sync-changes',
          name: 'users.csv',
          sizeBytes: 120,
        },
        { status: 201 },
      ),
    );
    expect(await first).toBe(true);
    await flush();
    expect(grid.store.uploading()).toBe(false);
    expect(grid.store.open()).toBe(false);
    expect(grid.store.activeImport()).toBe('IMP-001');
    expect(callsTo(grid.request, '/api/jobs/IMP-001')).toHaveLength(0);
    grid.store.openImport();
    await flush();
    await flush();
    expect(grid.store.open()).toBe(true);
    expect(grid.store.step()).toBe('report');
    expect(grid.store.reportLines().length).toBeGreaterThan(0);
  });

  it('keeps a stop without an execution and resends the cancel on the job read that shows the execution (R97)', async () => {
    const queued = () =>
      importDetail({
        status: 'accepted',
        startedAt: null,
        finishedAt: null,
        importSummary: null,
        plan: null,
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
      });
    const receipt = () =>
      Response.json(
        {
          jobId: '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
          displayId: 'IMP-001',
          status: 'accepted',
          mode: 'sync-changes',
          name: 'users.csv',
          sizeBytes: 120,
        },
        { status: 201 },
      );
    const open = () => {
      const detail = { value: queued() };
      const pending = deferred<Response>();
      let cancels = 0;
      const grid = setup({
        actions: IMPORT_ACTIONS,
        respond: (path, body) => {
          if (
            path.startsWith('/api/users/imports?') ||
            path === '/api/users/imports'
          )
            return pending.promise;
          if (path === '/api/jobs/IMP-001/cancel') {
            cancels += 1;
            // The real server answers nothing-to-stop until an execution row exists.
            if (cancels === 1)
              return Response.json(
                { reason: 'nothing-to-stop' },
                { status: 409 },
              );
            return Response.json({
              outcome: 'requested',
              executionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            });
          }
          if (path === '/api/jobs/IMP-001') return Response.json(detail.value);
          return importResponder()(path, body);
        },
      });
      // The shared feed is already open, as on the Users page when the dialog opens (R97).
      const run = {
        grid,
        detail,
        pending,
        fake: null as FakeSource | null,
        cancels: () => cancels,
      };
      grid.store.eventSource = () => {
        const fake = new FakeSource();
        const add = fake.addEventListener.bind(fake);
        fake.addEventListener = (name, listener) => {
          add(name, listener);
          if (name === 'open') listener(new Event('open'));
        };
        run.fake = fake;
        return fake as never;
      };
      return run;
    };

    // No job event arrives: the refusal asks for one read, and that read sees the execution.
    const firstRun = open();
    firstRun.grid.store.openImport();
    await firstRun.grid.store.chooseImportFile(importFile());
    await flush();
    const firstUpload = firstRun.grid.store.startValidation();
    expect(await firstRun.grid.store.stopValidation()).toBe(true);
    expect(firstRun.grid.store.stopRequested()).toBe(true);
    expect(firstRun.cancels()).toBe(0);
    firstRun.pending.resolve(receipt());
    expect(await firstUpload).toBe(true);
    await flush();
    await flush();
    expect(firstRun.cancels()).toBe(1);
    // No execution row yet: the wish waits with no error.
    expect(firstRun.grid.store.stopRequested()).toBe(true);
    expect(firstRun.grid.store.actionError()).toBe('');
    expect(firstRun.grid.store.step()).toBe('validation');
    firstRun.detail.value = importDetail({ status: 'running' });
    await new Promise((resolve) => setTimeout(resolve, 320));
    await flush();
    await flush();
    expect(firstRun.cancels()).toBe(2);
    expect(firstRun.grid.store.stopRequested()).toBe(false);
    expect(firstRun.grid.store.actionError()).toBe('');
    firstRun.grid.store.close();

    // Close and reopen keep the wish for the same upload, and a job event leads to the
    // read that shows the execution and resends the cancel (R97).
    const secondRun = open();
    secondRun.grid.store.openImport();
    await secondRun.grid.store.chooseImportFile(importFile());
    await flush();
    const secondUpload = secondRun.grid.store.startValidation();
    expect(await secondRun.grid.store.stopValidation()).toBe(true);
    secondRun.pending.resolve(receipt());
    expect(await secondUpload).toBe(true);
    await flush();
    await flush();
    expect(secondRun.cancels()).toBe(1);
    secondRun.grid.store.close();
    secondRun.grid.store.openImport();
    await flush();
    await flush();
    expect(secondRun.grid.store.stopRequested()).toBe(true);
    expect(secondRun.grid.store.actionError()).toBe('');
    expect(secondRun.cancels()).toBe(1);
    secondRun.detail.value = importDetail({ status: 'running' });
    secondRun.fake?.emit('job-changed', importPlanEvent(5));
    await new Promise((resolve) => setTimeout(resolve, 320));
    await flush();
    await flush();
    expect(secondRun.cancels()).toBe(2);
    expect(secondRun.grid.store.stopRequested()).toBe(false);
    expect(secondRun.grid.store.actionError()).toBe('');
    secondRun.grid.store.close();
  });

  it('takes the connection of the first job read when the setup opened before sync', async () => {
    const grid = setup({ actions: IMPORT_ACTIONS, respond: importResponder() });
    grid.users.sync.set(null);
    grid.store.openImport();
    await grid.store.chooseImportFile(importFile());
    await flush();
    expect(await grid.store.startValidation()).toBe(false);
    expect(callsTo(grid.request, '/api/users/imports')).toHaveLength(0);
    grid.users.sync.set({ customerId: 'C0123', generation: 1 });
    expect(await grid.store.startValidation()).toBe(true);
    expect(callsTo(grid.request, '/api/users/imports')).toHaveLength(1);
  });

  it('refuses a detail of another person as the requester, not this tab', async () => {
    const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const grid = setup({
      actions: IMPORT_ACTIONS,
      respond: importResponder((path) => {
        if (path === '/api/jobs/IMP-001')
          return Response.json(
            importDetail({
              requestedBy: { id: other, displayName: 'Other Admin' },
            }),
          );
        return undefined;
      }),
    });
    grid.store.openLanding('IMP-001');
    await flush();
    await flush();
    expect(grid.store.open()).toBe(false);
    expect(grid.store.reportLines()).toEqual([]);
    expect(grid.store.plan()).toBeNull();
  });

  it('ignores a late job read, cancel, repeat and Execute after the view closes (guard 8)', async () => {
    // A held job read after close paints nothing.
    const heldRead = deferred<Response>();
    const grid = setup({
      actions: IMPORT_ACTIONS,
      respond: (path, body) => {
        if (path === '/api/jobs/IMP-001') return heldRead.promise;
        return importResponder()(path, body);
      },
    });
    grid.store.openLanding('IMP-001');
    grid.store.close();
    heldRead.resolve(Response.json(importDetail()));
    await flush();
    await flush();
    expect(grid.store.open()).toBe(false);
    expect(grid.store.reportLines()).toEqual([]);
    expect(grid.store.plan()).toBeNull();

    // Each held action answer after close paints nothing and keeps its tab receipt only.
    for (const kind of ['cancel', 'revalidate', 'execute'] as const) {
      const held = deferred<Response>();
      const g = setup({
        actions: IMPORT_ACTIONS,
        respond: (path, body) => {
          if (path.endsWith(`/${kind}`)) return held.promise;
          return importResponder()(path, body);
        },
      });
      g.store.openLanding('IMP-001');
      await flush();
      await flush();
      expect(g.store.step()).toBe('report');
      g.store.typedPhrase.set('SUSPEND');
      const pending =
        kind === 'cancel'
          ? g.store.cancelImport()
          : kind === 'revalidate'
            ? g.store.revalidate()
            : g.store.execute();
      await flush();
      expect(callsTo(g.request, `/${kind}`), kind).toHaveLength(1);
      g.store.close();
      if (kind === 'cancel')
        held.resolve(
          Response.json({ plan: { ...IMPORT_PLAN(), state: 'cancelled' } }),
        );
      else if (kind === 'revalidate')
        held.resolve(
          Response.json(
            {
              jobId: '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
              displayId: 'IMP-002',
              status: 'accepted',
              mode: 'sync-changes',
              name: 'users.csv',
              sizeBytes: 120,
            },
            { status: 201 },
          ),
        );
      else
        held.resolve(
          Response.json({
            plan: { ...IMPORT_PLAN(), state: 'executed' },
            receipt: {
              jobId: '22222222-2222-4222-8222-222222222222',
              displayId: 'CHG-001',
              action: 'apply-user-import',
              status: 'accepted',
              userCount: 1,
            },
            notRunCount: 0,
          }),
        );
      await pending;
      await flush();
      await flush();
      expect(g.store.open(), kind).toBe(false);
      expect(g.store.step(), kind).not.toBe('results');
      expect(g.store.step(), kind).not.toBe('validation');
      if (kind === 'cancel') expect(g.store.plan()?.state).toBe('open');
    }
  });

  it('applies no response of the first person after the signed-in person changes', async () => {
    const grid = await openImportPlan();
    const held = deferred<Response>();
    grid.request.mockImplementation(async (path: string) => {
      if (path.endsWith('/execute')) return held.promise;
      return importResponder()(path);
    });
    grid.store.typedPhrase.set('SUSPEND');
    const pending = grid.store.execute();
    await flush();
    expect(callsTo(grid.request, '/execute')).toHaveLength(1);
    grid.session.update((session) => ({
      ...session,
      identity: {
        ...session.identity,
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      },
    }));
    TestBed.flushEffects();
    held.resolve(
      Response.json({
        plan: { ...IMPORT_PLAN(), state: 'executed' },
        receipt: {
          jobId: '22222222-2222-4222-8222-222222222222',
          displayId: 'CHG-001',
          action: 'apply-user-import',
          status: 'accepted',
          userCount: 1,
        },
        notRunCount: 0,
      }),
    );
    await pending;
    await flush();
    await flush();
    expect(grid.store.open()).toBe(false);
    expect(grid.store.activeImport()).toBeNull();
    expect(grid.store.step()).not.toBe('results');
  });

  it('clears rows on 403, 404 and scope-changed, keeps rows on a network fault, and disables plan actions (guard 10)', async () => {
    for (const failure of ['403', '404', 'scope', 'network'] as const) {
      let mode: typeof failure | 'ok' = 'ok';
      const grid = setup({
        actions: IMPORT_ACTIONS,
        respond: (path, body) => {
          if (path === '/api/jobs/IMP-001' && mode !== 'ok') {
            if (mode === '403')
              return Response.json({ reason: 'forbidden' }, { status: 403 });
            if (mode === '404')
              return Response.json({ reason: 'not-found' }, { status: 404 });
            if (mode === 'scope')
              return Response.json(
                { reason: 'scope-changed' },
                { status: 409 },
              );
            throw new Error('network down');
          }
          return importResponder()(path, body);
        },
      });
      grid.store.openLanding('IMP-001');
      await flush();
      await flush();
      expect(grid.store.reportLines().length).toBeGreaterThan(0);
      mode = failure;
      grid.store.openJob('IMP-001');
      await flush();
      await flush();
      expect(grid.store.detailFresh(), failure).toBe(false);
      if (failure === 'network') {
        expect(grid.store.reportLines().length, failure).toBeGreaterThan(0);
        expect(grid.store.error(), failure).not.toBe('');
      } else {
        expect(grid.store.plan(), failure).toBeNull();
        expect(grid.store.reportLines(), failure).toEqual([]);
      }
    }
  });

  it('shows Validate again after scope-changed or category-changed and revalidate after source-expired', async () => {
    for (const kind of ['scope', 'category'] as const) {
      const grid = setup({
        actions: IMPORT_ACTIONS,
        respond: importResponder((path) => {
          if (!path.endsWith('/execute')) return undefined;
          return kind === 'scope'
            ? Response.json({ reason: 'scope-changed' }, { status: 409 })
            : Response.json({ reason: 'category-changed' }, { status: 409 });
        }),
      });
      grid.store.openLanding('IMP-001');
      await flush();
      await flush();
      grid.store.typedPhrase.set('SUSPEND');
      expect(await grid.store.execute()).toBe(false);
      await flush();
      await flush();
      expect(grid.store.executeScopeChanged(), kind).toBe(true);
      expect(grid.store.actionError(), kind).not.toBe('');
      expect(grid.store.executeError(), kind).toBe('');
      expect(grid.store.detailFresh(), kind).toBe(true);
    }
    const grid = setup({
      actions: IMPORT_ACTIONS,
      respond: importResponder((path) => {
        if (path.endsWith('/revalidate'))
          return Response.json({ reason: 'source-expired' }, { status: 410 });
        return undefined;
      }),
    });
    grid.store.openLanding('IMP-001');
    await flush();
    await flush();
    expect(await grid.store.revalidate()).toBe(false);
    expect(grid.store.sourceExpired()).toBe(true);
    expect(grid.store.actionError()).not.toBe('');
    expect(grid.store.step()).toBe('report');
  });

  it('reconciles Execute refusals from plan-conflict and waits for a held read before results', async () => {
    for (const kind of [
      'conflict-open',
      'conflict-executed',
      'expired',
    ] as const) {
      const held = deferred<Response>();
      let holdRead = false;
      let detailReads = 0;
      const grid = setup({
        actions: IMPORT_ACTIONS,
        respond: (path, body) => {
          if (path === '/api/jobs/IMP-001') {
            detailReads += 1;
            if (holdRead) return held.promise;
            return Response.json(importDetail());
          }
          if (path.endsWith('/execute')) {
            if (kind === 'expired')
              return Response.json(
                {
                  reason: 'plan-expired',
                  plan: { ...IMPORT_PLAN(), state: 'expired' },
                },
                { status: 410 },
              );
            return Response.json(
              {
                reason: 'plan-conflict',
                plan: {
                  ...IMPORT_PLAN(),
                  revision: 2,
                  state: kind === 'conflict-executed' ? 'executed' : 'open',
                },
              },
              { status: 409 },
            );
          }
          return importResponder()(path, body);
        },
      });
      grid.store.openLanding('IMP-001');
      await flush();
      await flush();
      grid.store.typedPhrase.set('SUSPEND');
      holdRead = kind === 'conflict-executed';
      const before = detailReads;
      expect(await grid.store.execute()).toBe(false);
      await flush();
      await flush();
      if (kind === 'conflict-executed') {
        expect(detailReads).toBeGreaterThan(before);
        // The plan can have run; Execute stays unavailable until the current read passes.
        expect(grid.store.executeUncertain()).toBe(false);
        expect(grid.store.plan()?.state).toBe('executed');
        held.resolve(
          Response.json(
            importDetail({
              status: 'completed',
              plan: { ...IMPORT_PLAN(), revision: 2, state: 'executed' },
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
                notRun: 0,
              },
            }),
          ),
        );
        await flush();
        await flush();
        expect(grid.store.step()).toBe('results');
      } else if (kind === 'conflict-open') {
        expect(grid.store.plan()?.state).toBe('open');
        expect(grid.store.detailFresh()).toBe(true);
      } else {
        expect(grid.store.plan()?.state).toBe('expired');
        expect(grid.store.actionError()).not.toBe('');
      }
    }
  });

  it('reads the job again and holds Execute uncertain after a 503, invalid answer or lost answer', async () => {
    for (const kind of ['503', 'invalid', 'lost'] as const) {
      const grid = setup({
        actions: IMPORT_ACTIONS,
        respond: importResponder((path) => {
          if (!path.endsWith('/execute')) return undefined;
          if (kind === '503')
            return Response.json({ reason: 'unavailable' }, { status: 503 });
          if (kind === 'invalid') return Response.json({ wrong: true });
          throw new Error('network lost');
        }),
      });
      grid.store.openLanding('IMP-001');
      await flush();
      await flush();
      expect(grid.store.step()).toBe('report');
      grid.store.typedPhrase.set('SUSPEND');
      const before = callsTo(grid.request, '/api/jobs/IMP-001').length;
      expect(await grid.store.execute()).toBe(false);
      expect(grid.store.executeUncertain()).toBe(true);
      expect(grid.store.executeError()).not.toBe('');
      await flush();
      await flush();
      expect(callsTo(grid.request, '/api/jobs/IMP-001').length).toBeGreaterThan(
        before,
      );
      expect(grid.store.executeUncertain()).toBe(false);
    }
  });

  it('keeps Execute disabled across Back, Forward and a held post-outcome read (finding A)', async () => {
    for (const kind of ['executed', '503'] as const) {
      const held = deferred<Response>();
      const post = deferred<Response>();
      let state: 'open' | 'after' = 'open';
      let holdPost = false;
      const grid = setup({
        actions: IMPORT_ACTIONS,
        respond: (path, body) => {
          if (path === '/api/jobs/IMP-001') {
            if (holdPost) return post.promise;
            return Response.json(
              state === 'after' ? executedImportDetail() : importDetail(),
            );
          }
          if (path.endsWith('/execute')) return held.promise;
          return importResponder()(path, body);
        },
      });
      grid.store.openLanding('IMP-001');
      await flush();
      await flush();
      grid.store.openConfirm();
      expect(grid.store.step()).toBe('confirm');
      grid.store.typedPhrase.set('SUSPEND');
      const pending = grid.store.execute();
      await flush();
      expect(callsTo(grid.request, '/execute')).toHaveLength(1);

      grid.store.abandonLanding();
      expect(grid.store.open()).toBe(false);
      expect(grid.store.activeImport()).toBe('IMP-001');
      grid.store.openLanding('IMP-001');
      await flush();
      await flush();
      expect(grid.store.open()).toBe(true);
      expect(grid.store.step()).toBe('confirm');
      expect(grid.store.detailFresh()).toBe(true);

      holdPost = true;
      state = 'after';
      held.resolve(
        kind === 'executed'
          ? executedAnswer()
          : Response.json({ reason: 'unavailable' }, { status: 503 }),
      );
      expect(await pending).toBe(kind === 'executed');
      await flush();
      expect(grid.store.executeOutcomePending(), kind).toBe(true);
      expect(grid.store.detailFresh(), kind).toBe(false);
      expect(grid.store.detailRefreshing(), kind).toBe(true);
      expect(await grid.store.execute(), kind).toBe(false);
      if (kind === '503') {
        expect(grid.store.executeUncertain()).toBe(true);
        expect(grid.store.executeError()).not.toBe('');
      }
      expect(callsTo(grid.request, '/execute')).toHaveLength(1);

      post.resolve(
        Response.json(
          kind === 'executed' ? executedImportDetail() : importDetail(),
        ),
      );
      await flush();
      await flush();
      await flush();
      expect(grid.store.executeOutcomePending(), kind).toBe(false);
      expect(grid.store.detailRefreshing(), kind).toBe(false);
      if (kind === 'executed') {
        expect(grid.store.step()).toBe('results');
      } else {
        expect(grid.store.step()).toBe('confirm');
        expect(grid.store.plan()?.state).toBe('open');
        expect(grid.store.executeUncertain()).toBe(false);
        expect(grid.store.executeError()).not.toBe('');
      }
    }
  });

  it('drops a Forward read that began before the outcome and queues a post-outcome read (finding A)', async () => {
    const execute = deferred<Response>();
    const forward = deferred<Response>();
    let reads = 0;
    let holdForward = false;
    const grid = setup({
      actions: IMPORT_ACTIONS,
      respond: (path, body) => {
        if (path === '/api/jobs/IMP-001') {
          reads += 1;
          if (holdForward) {
            holdForward = false;
            return forward.promise;
          }
          return Response.json(
            reads >= 3 ? executedImportDetail() : importDetail(),
          );
        }
        if (path.endsWith('/execute')) return execute.promise;
        return importResponder()(path, body);
      },
    });
    grid.store.openLanding('IMP-001');
    await flush();
    await flush();
    grid.store.openConfirm();
    grid.store.typedPhrase.set('SUSPEND');
    const pending = grid.store.execute();
    await flush();
    grid.store.abandonLanding();
    holdForward = true;
    grid.store.openLanding('IMP-001');
    await flush();
    expect(reads).toBe(2);
    execute.resolve(executedAnswer());
    await pending;
    await flush();
    forward.resolve(Response.json(importDetail()));
    await flush();
    await flush();
    await flush();
    expect(reads).toBeGreaterThanOrEqual(3);
    expect(grid.store.step()).toBe('results');
    expect(grid.store.executeOutcomePending()).toBe(false);
  });

  it('finishes a held upload in a reopened dialog and shows its 409 refusal there (finding B)', async () => {
    for (const outcome of ['201', '409'] as const) {
      const pending = deferred<Response>();
      let uploads = 0;
      const grid = setup({
        actions: IMPORT_ACTIONS,
        respond: (path, body) => {
          if (
            path.startsWith('/api/users/imports?') ||
            path === '/api/users/imports'
          ) {
            uploads += 1;
            return pending.promise;
          }
          return importResponder()(path, body);
        },
      });
      grid.store.openImport();
      await grid.store.chooseImportFile(importFile());
      await flush();
      const first = grid.store.startValidation();
      expect(grid.store.uploading()).toBe(true);
      expect(uploads).toBe(1);
      grid.store.close();
      grid.store.openImport();
      expect(grid.store.open()).toBe(true);
      expect(grid.store.step()).toBe('validation');
      expect(grid.store.uploading()).toBe(true);
      expect(await grid.store.startValidation()).toBe(false);
      pending.resolve(
        outcome === '201'
          ? Response.json(
              {
                jobId: '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
                displayId: 'IMP-001',
                status: 'accepted',
                mode: 'sync-changes',
                name: 'users.csv',
                sizeBytes: 120,
              },
              { status: 201 },
            )
          : Response.json({ reason: 'connection-required' }, { status: 409 }),
      );
      expect(await first).toBe(outcome === '201');
      await flush();
      await flush();
      expect(grid.store.open()).toBe(true);
      expect(uploads).toBe(1);
      expect(grid.store.uploading()).toBe(false);
      if (outcome === '201') {
        expect(grid.store.activeImport()).toBe('IMP-001');
        expect(grid.store.step()).toBe('report');
        expect(grid.store.reportLines().length).toBeGreaterThan(0);
        expect(
          callsTo(grid.request, '/api/jobs/IMP-001').length,
        ).toBeGreaterThan(0);
      } else {
        expect(grid.store.step()).toBe('import');
        expect(grid.store.uploadError()).toBe(
          'Connect Google Workspace before you import users.',
        );
      }
    }
  });

  it('ignores a held report page after close and reads the current page again (finding F)', async () => {
    const held = deferred<Response>();
    let holdPageOne = false;
    const pageOne = () =>
      importReport({
        view: 'proposed',
        page: 1,
        pageCount: 2,
        total: 2,
        rows: [
          {
            ...importReport().rows[0],
            row: 12,
            userId: 'u-11',
            userName: 'Page Two',
            primaryEmail: 'page.two@example.org',
          },
        ],
        counts: {
          rows: 2,
          unchanged: 0,
          noChangeNeeded: 0,
          proposed: 2,
          rejected: 0,
        },
        summary: {
          ...importReport().summary,
          changes: 2,
          suspensions: 2,
          suspendedNames: ['Ada Example', 'Page Two'],
        },
      });
    const grid = setup({
      actions: IMPORT_ACTIONS,
      respond: (path, body) => {
        const url = new URL(path, 'http://localhost');
        if (url.pathname === '/api/users/imports/IMP-001/report') {
          const view = url.searchParams.get('view') ?? 'proposed';
          const page = Number(url.searchParams.get('page') ?? '0');
          if (view === 'proposed') {
            if (page === 1 && holdPageOne) return held.promise;
            if (page === 1) return Response.json(pageOne());
            return Response.json(
              importReport({
                view: 'proposed',
                page: 0,
                pageCount: 2,
                total: 2,
                counts: {
                  rows: 2,
                  unchanged: 0,
                  noChangeNeeded: 0,
                  proposed: 2,
                  rejected: 0,
                },
                summary: {
                  ...importReport().summary,
                  changes: 2,
                  suspensions: 2,
                  suspendedNames: ['Ada Example', 'Page Two'],
                },
              }),
            );
          }
        }
        return importResponder()(path, body);
      },
    });
    grid.store.openLanding('IMP-001');
    await flush();
    await flush();
    expect(grid.store.reportPage()).toBe(0);
    expect(grid.store.reportPages().proposed).toBe(2);
    holdPageOne = true;
    const paging = grid.store.nextReportPage();
    await flush();
    expect(callsTo(grid.request, 'page=1')).toHaveLength(1);
    expect(grid.store.reportPage()).toBe(0);
    grid.store.close();
    grid.store.openLanding('IMP-001');
    await flush();
    await flush();
    expect(grid.store.open()).toBe(true);
    expect(grid.store.reportPage()).toBe(0);
    expect(JSON.stringify(grid.store.reportLines())).toContain('Ada Example');
    held.resolve(Response.json(pageOne()));
    await paging;
    await flush();
    expect(grid.store.open()).toBe(true);
    expect(grid.store.reportPage()).toBe(0);
    expect(JSON.stringify(grid.store.reportLines())).toContain('Ada Example');
    expect(JSON.stringify(grid.store.reportLines())).not.toContain('Page Two');
    holdPageOne = false;
    await grid.store.nextReportPage();
    await flush();
    expect(grid.store.reportPage()).toBe(1);
    expect(JSON.stringify(grid.store.reportLines())).toContain('Page Two');
  });

  it('reconciles the plan returned by Cancel import refusals (finding D)', async () => {
    for (const kind of ['expired', 'cancelled', 'executed', 'open'] as const) {
      const held = deferred<Response>();
      let holdRead = false;
      let plan: {
        planId: string;
        revision: number;
        state: 'open' | 'executed' | 'cancelled' | 'expired';
        expiresAt: string;
        changedBy: { id: string; displayName: string } | null;
        changedAt: string | null;
      } = { ...IMPORT_PLAN() };
      let detailPlan: typeof plan = { ...IMPORT_PLAN() };
      let reads = 0;
      const grid = setup({
        actions: IMPORT_ACTIONS,
        respond: (path, body) => {
          if (path === '/api/jobs/IMP-001') {
            reads += 1;
            if (holdRead) return held.promise;
            if (kind === 'executed' && plan.state === 'executed')
              return Response.json(executedImportDetail({ plan }));
            return Response.json(importDetail({ plan: detailPlan }));
          }
          if (path.startsWith('/api/users/imports/IMP-001/report')) {
            const base = reportFor(path);
            return Response.json({ ...base, plan });
          }
          if (path.endsWith('/cancel')) {
            if (kind === 'expired') {
              plan = { ...IMPORT_PLAN(), revision: 2, state: 'expired' };
              return Response.json(
                { reason: 'plan-expired', plan },
                { status: 410 },
              );
            }
            if (kind === 'cancelled') {
              plan = {
                ...IMPORT_PLAN(),
                revision: 2,
                state: 'cancelled',
                changedBy: { id: PERSON, displayName: 'Ada Admin' },
                changedAt: new Date().toISOString(),
              };
              return Response.json(
                { reason: 'plan-conflict', plan },
                { status: 409 },
              );
            }
            if (kind === 'executed') {
              plan = { ...IMPORT_PLAN(), revision: 2, state: 'executed' };
              return Response.json(
                { reason: 'plan-conflict', plan },
                { status: 409 },
              );
            }
            plan = { ...IMPORT_PLAN(), revision: 2 };
            detailPlan = plan;
            return Response.json(
              { reason: 'plan-conflict', plan },
              { status: 409 },
            );
          }
          return importResponder()(path, body);
        },
      });
      grid.store.openLanding('IMP-001');
      await flush();
      await flush();
      const before = reads;
      holdRead = kind === 'open';
      expect(await grid.store.cancelImport()).toBe(false);
      await flush();
      await flush();
      if (kind === 'executed') {
        expect(grid.store.plan()?.state).toBe('executed');
        expect(reads).toBeGreaterThan(before);
        expect(grid.store.step()).toBe('results');
        expect(
          callsTo(grid.request, 'user-import-rows').length,
        ).toBeGreaterThan(0);
        expect(grid.store.actionError()).toBe('');
        await flush();
        await flush();
        expect(grid.store.detailFresh()).toBe(true);
      } else if (kind === 'expired') {
        expect(grid.store.plan()?.state).toBe('expired');
        expect(grid.store.actionError()).toBe(
          'The plan expired. Validate again.',
        );
      } else if (kind === 'cancelled') {
        expect(grid.store.plan()?.state).toBe('cancelled');
        expect(grid.store.actionError()).not.toBe('');
      } else {
        expect(grid.store.plan()?.revision).toBe(2);
        expect(reads).toBeGreaterThan(before);
        expect(grid.store.detailFresh()).toBe(false);
        expect(grid.store.detailRefreshing()).toBe(true);
        grid.store.typedPhrase.set('SUSPEND');
        expect(await grid.store.cancelImport()).toBe(false);
        expect(await grid.store.execute()).toBe(false);
        held.resolve(Response.json(importDetail({ plan: detailPlan })));
        await flush();
        await flush();
        expect(grid.store.detailFresh()).toBe(true);
        expect(grid.store.detailRefreshing()).toBe(false);
      }
    }
  });

  it('holds plan actions during a held job-changed refresh (finding C)', async () => {
    const fake = new FakeSource();
    const held = deferred<Response>();
    let hold = false;
    let reads = 0;
    const grid = setup({
      actions: IMPORT_ACTIONS,
      respond: (path, body) => {
        if (path === '/api/jobs/IMP-001') {
          reads += 1;
          if (hold) return held.promise;
          return Response.json(importDetail());
        }
        return importResponder()(path, body);
      },
    });
    grid.store.eventSource = () => fake as never;
    grid.store.openLanding('IMP-001');
    await flush();
    await flush();
    expect(reads).toBe(1);
    hold = true;
    vi.useFakeTimers();
    fake.emit('job-changed', importPlanEvent());
    expect(reads, 'debounce holds the read').toBe(1);
    await vi.advanceTimersByTimeAsync(250);
    vi.useRealTimers();
    expect(reads).toBe(2);
    expect(grid.store.detailRefreshing()).toBe(true);
    grid.store.typedPhrase.set('SUSPEND');
    expect(await grid.store.cancelImport()).toBe(false);
    expect(await grid.store.execute()).toBe(false);
    expect(callsTo(grid.request, '/cancel')).toHaveLength(0);
    expect(callsTo(grid.request, '/execute')).toHaveLength(0);
    held.resolve(Response.json(importDetail({ revision: 5 })));
    await flush();
    await flush();
    expect(grid.store.detailRefreshing()).toBe(false);
    expect(grid.store.detailFresh()).toBe(true);
  });

  it('accepts whole-domain coverage just like scoped coverage, with the grants unchanged', async () => {
    const all = setup({
      actions: IMPORT_ACTIONS,
      coverageKind: 'all',
      respond: importResponder(),
    });
    all.store.openLanding('IMP-001');
    await flush();
    await flush();
    expect(await all.store.cancelImport()).toBe(true);
  });

  it('reconciles Cancel import outcomes after Back/Forward and re-import before the reply (finding 1)', async () => {
    for (const path of ['history', 'reopen'] as const) {
      for (const kind of ['cancelled', 'expired', 'executed'] as const) {
        const held = deferred<Response>();
        let reads = 0;
        let plan:
          | ReturnType<typeof IMPORT_PLAN>
          | ReturnType<typeof cancelledPlan>
          | ReturnType<typeof expiredPlan>
          | ReturnType<typeof executedPlan> = { ...IMPORT_PLAN() };
        let after = importDetail();
        const grid = setup({
          actions: IMPORT_ACTIONS,
          respond: (pathName, body) => {
            if (pathName === '/api/jobs/IMP-001') {
              reads += 1;
              return Response.json(after);
            }
            if (pathName.startsWith('/api/users/imports/IMP-001/report')) {
              return Response.json({ ...reportFor(pathName), plan });
            }
            if (pathName.endsWith('/cancel')) return held.promise;
            return importResponder()(pathName, body);
          },
        });
        grid.store.openLanding('IMP-001');
        await flush();
        await flush();
        expect(grid.store.step()).toBe('report');
        const pending = grid.store.cancelImport();
        await flush();
        expect(callsTo(grid.request, '/cancel')).toHaveLength(1);
        if (path === 'history') {
          grid.store.abandonLanding();
          grid.store.openLanding('IMP-001');
        } else {
          grid.store.close();
          grid.store.openImport();
        }
        await flush();
        await flush();
        expect(reads, `${path} ${kind} pre-reply reads`).toBe(2);
        expect(grid.store.step(), `${path} ${kind}`).toBe('report');
        expect(grid.store.detailFresh(), `${path} ${kind}`).toBe(true);
        const updated =
          kind === 'cancelled'
            ? cancelledPlan(2)
            : kind === 'expired'
              ? expiredPlan(2)
              : executedPlan(2);
        plan = updated;
        after =
          kind === 'executed'
            ? executedImportDetail({ plan: updated })
            : importDetail({ plan: updated });
        if (kind === 'cancelled')
          held.resolve(Response.json({ plan: updated }));
        else if (kind === 'expired')
          held.resolve(
            Response.json(
              { reason: 'plan-expired', plan: updated },
              { status: 410 },
            ),
          );
        else
          held.resolve(
            Response.json(
              { reason: 'plan-conflict', plan: updated },
              { status: 409 },
            ),
          );
        expect(await pending, `${path} ${kind}`).toBe(kind === 'cancelled');
        for (let i = 0; i < 8; i += 1) await flush();
        expect(
          reads,
          `${path} ${kind} post-outcome read`,
        ).toBeGreaterThanOrEqual(3);
        expect(grid.store.plan()?.state, `${path} ${kind}`).toBe(
          kind === 'cancelled'
            ? 'cancelled'
            : kind === 'expired'
              ? 'expired'
              : 'executed',
        );
        expect(grid.store.detailFresh(), `${path} ${kind}`).toBe(true);
        if (kind === 'executed') {
          expect(grid.store.step(), `${path} ${kind}`).toBe('results');
          expect(grid.store.detailFresh(), `${path} ${kind}`).toBe(true);
        } else {
          expect(grid.store.step(), `${path} ${kind}`).toBe('report');
        }
        if (kind === 'expired')
          expect(grid.store.actionError(), `${path} ${kind}`).toBe(
            'The plan expired. Validate again.',
          );
      }
    }
  });

  it('reconciles Execute outcomes after Back/Forward and re-import before the reply (finding 1)', async () => {
    for (const path of ['history', 'reopen'] as const) {
      for (const kind of [
        'plan-expired',
        'conflict-executed',
        'scope',
        'category',
        'executed-ok',
      ] as const) {
        const held = deferred<Response>();
        let reads = 0;
        let after = importDetail();
        const grid = setup({
          actions: IMPORT_ACTIONS,
          respond: (pathName, body) => {
            if (pathName === '/api/jobs/IMP-001') {
              reads += 1;
              return Response.json(after);
            }
            if (pathName.startsWith('/api/users/imports/IMP-001/report')) {
              return Response.json(reportFor(pathName));
            }
            if (pathName.endsWith('/execute')) return held.promise;
            return importResponder()(pathName, body);
          },
        });
        grid.store.openLanding('IMP-001');
        await flush();
        await flush();
        grid.store.openConfirm();
        expect(grid.store.step()).toBe('confirm');
        grid.store.typedPhrase.set('SUSPEND');
        const pending = grid.store.execute();
        await flush();
        expect(callsTo(grid.request, '/execute')).toHaveLength(1);
        if (path === 'history') {
          grid.store.abandonLanding();
          grid.store.openLanding('IMP-001');
        } else {
          grid.store.close();
          grid.store.openImport();
        }
        await flush();
        await flush();
        expect(reads, `${path} ${kind} pre-reply reads`).toBe(2);
        expect(grid.store.step(), `${path} ${kind}`).toBe('confirm');
        expect(grid.store.detailFresh(), `${path} ${kind}`).toBe(true);
        if (kind === 'plan-expired') {
          const updated = expiredPlan(2);
          after = importDetail({ plan: updated });
          held.resolve(
            Response.json(
              { reason: 'plan-expired', plan: updated },
              { status: 410 },
            ),
          );
        } else if (kind === 'conflict-executed') {
          const updated = executedPlan(2);
          after = executedImportDetail({ plan: updated });
          held.resolve(
            Response.json(
              { reason: 'plan-conflict', plan: updated },
              { status: 409 },
            ),
          );
        } else if (kind === 'scope' || kind === 'category') {
          after = importDetail();
          held.resolve(
            Response.json(
              {
                reason: kind === 'scope' ? 'scope-changed' : 'category-changed',
              },
              { status: 409 },
            ),
          );
        } else {
          const updated = { ...IMPORT_PLAN(), state: 'executed' as const };
          after = executedImportDetail({ plan: updated });
          held.resolve(executedAnswer());
        }
        expect(await pending, `${path} ${kind}`).toBe(kind === 'executed-ok');
        for (let i = 0; i < 10; i += 1) await flush();
        expect(
          reads,
          `${path} ${kind} post-outcome read`,
        ).toBeGreaterThanOrEqual(3);
        expect(grid.store.detailFresh(), `${path} ${kind}`).toBe(true);
        expect(grid.store.executeOutcomePending(), `${path} ${kind}`).toBe(
          false,
        );
        if (kind === 'executed-ok' || kind === 'conflict-executed') {
          expect(grid.store.step(), `${path} ${kind}`).toBe('results');
          expect(grid.store.plan()?.state, `${path} ${kind}`).toBe('executed');
          expect(grid.store.actionError(), `${path} ${kind}`).toBe('');
        } else if (kind === 'plan-expired') {
          expect(grid.store.step(), `${path} ${kind}`).toBe('report');
          expect(grid.store.plan()?.state, `${path} ${kind}`).toBe('expired');
          expect(grid.store.actionError(), `${path} ${kind}`).not.toBe('');
        } else {
          expect(grid.store.step(), `${path} ${kind}`).toBe('report');
          expect(grid.store.executeScopeChanged(), `${path} ${kind}`).toBe(
            true,
          );
          expect(grid.store.actionError(), `${path} ${kind}`).not.toBe('');
          expect(grid.store.executeError(), `${path} ${kind}`).toBe('');
        }
      }
    }
  });

  it('reconciles a source-expired Validate again after Back/Forward and re-import before the reply (finding 1)', async () => {
    for (const path of ['history', 'reopen'] as const) {
      const held = deferred<Response>();
      let reads = 0;
      const expired = expiredPlan(1);
      const grid = setup({
        actions: IMPORT_ACTIONS,
        respond: (pathName, body) => {
          if (pathName === '/api/jobs/IMP-001') {
            reads += 1;
            return Response.json(importDetail({ plan: expired }));
          }
          if (pathName.startsWith('/api/users/imports/IMP-001/report')) {
            return Response.json({ ...reportFor(pathName), plan: expired });
          }
          if (pathName.endsWith('/revalidate')) return held.promise;
          return importResponder()(pathName, body);
        },
      });
      grid.store.openLanding('IMP-001');
      await flush();
      await flush();
      expect(grid.store.plan()?.state).toBe('expired');
      const pending = grid.store.revalidate();
      await flush();
      expect(callsTo(grid.request, '/revalidate')).toHaveLength(1);
      if (path === 'history') {
        grid.store.abandonLanding();
        grid.store.openLanding('IMP-001');
      } else {
        grid.store.close();
        grid.store.openImport();
      }
      await flush();
      await flush();
      expect(reads, `${path} pre-reply reads`).toBe(2);
      expect(grid.store.step(), path).toBe('report');
      held.resolve(
        Response.json({ reason: 'source-expired' }, { status: 410 }),
      );
      expect(await pending, path).toBe(false);
      for (let i = 0; i < 8; i += 1) await flush();
      expect(reads, `${path} post-outcome read`).toBeGreaterThanOrEqual(3);
      expect(grid.store.sourceExpired(), path).toBe(true);
      expect(grid.store.step(), path).toBe('report');
      expect(grid.store.detailFresh(), path).toBe(true);
      expect(grid.store.actionError(), path).not.toBe('');
    }
  });

  it('clears every cached or pending row when a background report tab refuses, in both orders (finding 2)', async () => {
    const refusalAnswer = (code: '403' | '404' | 'scope') =>
      code === '403'
        ? Response.json({ reason: 'forbidden' }, { status: 403 })
        : code === '404'
          ? Response.json({ reason: 'not-found' }, { status: 404 })
          : Response.json({ reason: 'scope-changed' }, { status: 409 });
    const until = async (check: () => boolean) => {
      for (let i = 0; i < 40; i += 1) {
        if (check()) return;
        await flush();
      }
    };
    for (const refusalView of ['proposed', 'rejected', 'warnings'] as const) {
      for (const code of ['403', '404', 'scope'] as const) {
        for (const order of ['refusal-held', 'sibling-held'] as const) {
          const heldRefusal = deferred<Response>();
          const heldSibling = deferred<Response>();
          let refreshing = false;
          const fake = new FakeSource();
          const grid = setup({
            actions: IMPORT_ACTIONS,
            respond: (pathName, body) => {
              if (pathName === '/api/jobs/IMP-001')
                return Response.json(
                  importDetail({ revision: refreshing ? 5 : 4 }),
                );
              if (pathName.startsWith('/api/users/imports/IMP-001/report')) {
                const url = new URL(pathName, 'http://x');
                const view = url.searchParams.get('view') ?? 'proposed';
                if (!refreshing) return Response.json(reportFor(pathName));
                if (order === 'refusal-held' && view === refusalView)
                  return heldRefusal.promise;
                if (order === 'sibling-held') {
                  if (view === refusalView) return refusalAnswer(code);
                  const holdView =
                    refusalView !== 'proposed' ? 'proposed' : 'rejected';
                  if (view === holdView) return heldSibling.promise;
                }
                return Response.json(
                  importReport(
                    view === 'proposed'
                      ? { plan: IMPORT_PLAN() }
                      : { view, total: 0, rows: [], plan: IMPORT_PLAN() },
                  ),
                );
              }
              return importResponder()(pathName, body);
            },
          });
          grid.store.eventSource = () => fake as never;
          grid.store.openLanding('IMP-001');
          await flush();
          await flush();
          expect(
            grid.store.reportLines().length,
            'initial rows',
          ).toBeGreaterThan(0);
          refreshing = true;
          vi.useFakeTimers();
          fake.emit('job-changed', importPlanEvent(5));
          await vi.advanceTimersByTimeAsync(250);
          vi.useRealTimers();
          await flush();
          await flush();
          if (order === 'refusal-held') {
            await until(() => {
              if (refusalView === 'proposed')
                return (
                  grid.store.reportTotals().rejected !== null &&
                  grid.store.reportTotals().warnings !== null
                );
              if (refusalView === 'warnings')
                return (
                  grid.store.reportLines().length > 0 &&
                  grid.store.reportTotals().rejected !== null
                );
              return (
                grid.store.reportLines().length > 0 &&
                grid.store.reportTotals().warnings !== null
              );
            });
            heldRefusal.resolve(refusalAnswer(code));
          } else {
            await until(() => {
              if (code === 'scope') return grid.store.executeScopeChanged();
              return grid.store.reportError() !== '';
            });
            expect(
              grid.store.reportLines().length,
              'cleared before held sibling',
            ).toBe(0);
            heldSibling.resolve(
              Response.json(
                refusalView === 'proposed'
                  ? importReport({ view: 'rejected', total: 0, rows: [] })
                  : importReport({ plan: IMPORT_PLAN() }),
              ),
            );
          }
          for (let i = 0; i < 8; i += 1) await flush();
          const label = `${refusalView} ${code} ${order}`;
          expect(grid.store.reportLines(), label).toEqual([]);
          expect(grid.store.reportCounts(), label).toBeNull();
          expect(grid.store.plan(), label).toBeNull();
          if (code === 'scope') {
            expect(grid.store.executeScopeChanged(), label).toBe(true);
            expect(grid.store.actionError(), label).not.toBe('');
            expect(grid.store.reportError(), label).toBe('');
          } else {
            expect(grid.store.actionError(), label).toBe('');
            expect(grid.store.reportError(), label).not.toBe('');
          }
        }
      }
    }
  });

  it('keeps report rows on a network failure alone (finding 2)', async () => {
    let refreshing = false;
    const fake = new FakeSource();
    const grid = setup({
      actions: IMPORT_ACTIONS,
      respond: (pathName, body) => {
        if (pathName === '/api/jobs/IMP-001')
          return Response.json(importDetail({ revision: refreshing ? 5 : 4 }));
        if (pathName.startsWith('/api/users/imports/IMP-001/report')) {
          if (refreshing) throw new Error('network down');
          return Response.json(reportFor(pathName));
        }
        return importResponder()(pathName, body);
      },
    });
    grid.store.eventSource = () => fake as never;
    grid.store.openLanding('IMP-001');
    await flush();
    await flush();
    const rows = grid.store.reportLines().length;
    expect(rows).toBeGreaterThan(0);
    refreshing = true;
    vi.useFakeTimers();
    fake.emit('job-changed', importPlanEvent(5));
    await vi.advanceTimersByTimeAsync(250);
    vi.useRealTimers();
    for (let i = 0; i < 6; i += 1) await flush();
    expect(grid.store.reportLines().length).toBe(rows);
    expect(grid.store.reportError()).not.toBe('');
    expect(grid.store.actionError()).toBe('');
  });

  it('ignores duplicate and older job events at each step and during a held read (finding 4)', async () => {
    const control = async (
      step: 'review' | 'confirm' | 'expired',
    ): Promise<void> => {
      const fake = new FakeSource();
      let reads = 0;
      let hold = false;
      const held = deferred<Response>();
      let plan = step === 'expired' ? expiredPlan(1) : { ...IMPORT_PLAN() };
      let revision = 4;
      const grid = setup({
        actions: IMPORT_ACTIONS,
        respond: (pathName, body) => {
          if (pathName === '/api/jobs/IMP-001') {
            reads += 1;
            if (hold) return held.promise;
            return Response.json(importDetail({ revision, plan }));
          }
          if (pathName.startsWith('/api/users/imports/IMP-001/report')) {
            return Response.json({ ...reportFor(pathName), plan });
          }
          return importResponder()(pathName, body);
        },
      });
      grid.store.eventSource = () => fake as never;
      grid.store.openLanding('IMP-001');
      await flush();
      await flush();
      if (step === 'confirm') {
        grid.store.openConfirm();
        expect(grid.store.step()).toBe('confirm');
      }
      expect(reads).toBe(1);
      vi.useFakeTimers();
      fake.emit('job-changed', importPlanEvent(4));
      fake.emit('job-changed', importPlanEvent(3));
      await vi.advanceTimersByTimeAsync(300);
      vi.useRealTimers();
      expect(reads, `${step} equal/older`).toBe(1);
      expect(grid.store.detailFresh(), `${step} fresh`).toBe(true);
      expect(grid.store.detailRefreshing(), `${step} refreshing`).toBe(false);
      expect(grid.store.actionError(), `${step} error`).toBe('');
      // A redundant event that arrives while a newer read is held leaves one pending read.
      hold = true;
      vi.useFakeTimers();
      fake.emit('job-changed', importPlanEvent(5));
      await vi.advanceTimersByTimeAsync(250);
      vi.useRealTimers();
      expect(reads, `${step} newer`).toBe(2);
      expect(grid.store.detailRefreshing(), `${step} held`).toBe(true);
      vi.useFakeTimers();
      fake.emit('job-changed', importPlanEvent(4));
      await vi.advanceTimersByTimeAsync(300);
      vi.useRealTimers();
      expect(reads, `${step} redundant during held`).toBe(2);
      revision = 5;
      if (step === 'expired') plan = expiredPlan(2);
      hold = false;
      held.resolve(Response.json(importDetail({ revision, plan })));
      for (let i = 0; i < 6; i += 1) await flush();
      expect(grid.store.detailRefreshing(), `${step} settled`).toBe(false);
      expect(grid.store.detailFresh(), `${step} settled fresh`).toBe(true);
      if (step === 'review') {
        expect(await grid.store.cancelImport()).toBe(true);
        expect(callsTo(grid.request, '/cancel')).toHaveLength(1);
      } else if (step === 'confirm') {
        grid.store.typedPhrase.set('SUSPEND');
        expect(await grid.store.execute()).toBe(true);
        expect(callsTo(grid.request, '/execute')).toHaveLength(1);
      } else {
        expect(await grid.store.revalidate()).toBe(true);
        expect(callsTo(grid.request, '/revalidate')).toHaveLength(1);
      }
    };
    await control('review');
    await control('confirm');
    await control('expired');
  });

  it('holds Execute and shows one uncertainty notice during each uncertain post-outcome read (finding 5)', async () => {
    for (const kind of ['503', 'invalid', 'lost'] as const) {
      const held = deferred<Response>();
      let holdRead = false;
      const grid = setup({
        actions: IMPORT_ACTIONS,
        respond: (pathName, body) => {
          if (pathName === '/api/jobs/IMP-001' && holdRead) return held.promise;
          if (pathName.endsWith('/execute')) {
            if (kind === '503')
              return Response.json({ reason: 'unavailable' }, { status: 503 });
            if (kind === 'invalid') return Response.json({ wrong: true });
            throw new Error('network lost');
          }
          return importResponder()(pathName, body);
        },
      });
      grid.store.openLanding('IMP-001');
      await flush();
      await flush();
      grid.store.typedPhrase.set('SUSPEND');
      holdRead = true;
      expect(await grid.store.execute(), kind).toBe(false);
      await flush();
      expect(callsTo(grid.request, '/execute'), kind).toHaveLength(1);
      expect(
        callsTo(grid.request, '/api/jobs/IMP-001'),
        `${kind} held read`,
      ).toHaveLength(2);
      expect(grid.store.detailFresh(), kind).toBe(false);
      expect(grid.store.executeUncertain(), kind).toBe(true);
      expect(grid.store.executeOutcomePending(), kind).toBe(true);
      expect(grid.store.executeError(), kind).not.toBe('');
      expect(grid.store.actionError(), kind).toBe('');
      expect(await grid.store.execute(), kind).toBe(false);
      expect(callsTo(grid.request, '/execute'), kind).toHaveLength(1);
      held.resolve(Response.json(executedImportDetail()));
      for (let i = 0; i < 10; i += 1) await flush();
      expect(grid.store.step(), kind).toBe('results');
      expect(grid.store.executeUncertain(), kind).toBe(false);
      expect(grid.store.executeOutcomePending(), kind).toBe(false);
      expect(grid.store.detailFresh(), kind).toBe(true);
    }
    // A held 503 reread that returns the same open plan restores the open plan view.
    const heldOpen = deferred<Response>();
    let reads = 0;
    let holdOpen = false;
    const grid = setup({
      actions: IMPORT_ACTIONS,
      respond: (pathName, body) => {
        if (pathName === '/api/jobs/IMP-001') {
          reads += 1;
          if (holdOpen && reads > 1) return heldOpen.promise;
          return Response.json(importDetail());
        }
        if (pathName.endsWith('/execute'))
          return Response.json({ reason: 'unavailable' }, { status: 503 });
        return importResponder()(pathName, body);
      },
    });
    grid.store.openLanding('IMP-001');
    await flush();
    await flush();
    grid.store.typedPhrase.set('SUSPEND');
    holdOpen = true;
    expect(await grid.store.execute()).toBe(false);
    await flush();
    expect(grid.store.executeUncertain()).toBe(true);
    expect(grid.store.detailFresh()).toBe(false);
    heldOpen.resolve(Response.json(importDetail()));
    for (let i = 0; i < 8; i += 1) await flush();
    expect(grid.store.step()).toBe('report');
    expect(grid.store.plan()?.state).toBe('open');
    expect(grid.store.executeUncertain()).toBe(false);
    expect(grid.store.executeOutcomePending()).toBe(false);
    expect(grid.store.detailFresh()).toBe(true);
    expect(grid.store.executeError()).not.toBe('');
  });

  it('gives the second person their own import for every held request kind (finding F)', async () => {
    const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const pageOne = () =>
      importReport({
        view: 'proposed',
        page: 1,
        pageCount: 2,
        total: 2,
        counts: {
          rows: 2,
          unchanged: 0,
          noChangeNeeded: 0,
          proposed: 2,
          rejected: 0,
        },
        rows: [
          {
            ...importReport().rows[0],
            row: 12,
            userId: 'u-11',
            userName: 'Page Two',
            primaryEmail: 'page.two@example.org',
          },
        ],
      });
    for (const kind of [
      'upload',
      'detail',
      'page',
      'cancel',
      'revalidate',
      'execute',
    ] as const) {
      const held = deferred<Response>();
      const heldDetail = deferred<Response>();
      const grid = setup({
        actions: IMPORT_ACTIONS,
        respond: (pathName, body) => {
          if (pathName === '/api/jobs/IMP-001') {
            if (kind === 'detail') return heldDetail.promise;
            return Response.json(importDetail());
          }
          if (pathName.startsWith('/api/users/imports/IMP-001/report')) {
            const url = new URL(pathName, 'http://x');
            const view = url.searchParams.get('view') ?? 'proposed';
            const page = Number(url.searchParams.get('page') ?? '0');
            if (kind === 'page' && view === 'proposed') {
              if (page === 1) return held.promise;
              return Response.json(
                importReport({
                  view: 'proposed',
                  page: 0,
                  pageCount: 2,
                  total: 2,
                  counts: {
                    rows: 2,
                    unchanged: 0,
                    noChangeNeeded: 0,
                    proposed: 2,
                    rejected: 0,
                  },
                }),
              );
            }
            return Response.json(reportFor(pathName));
          }
          if (pathName.startsWith('/api/users/imports/IMP-002/report')) {
            const base = reportFor(pathName.replace('IMP-002', 'IMP-001'));
            return Response.json({ ...base, displayId: 'IMP-002' });
          }
          if (pathName === '/api/jobs/IMP-002')
            return Response.json(
              importDetail({
                displayId: 'IMP-002',
                requestedBy: { id: other, displayName: 'Other Admin' },
              }),
            );
          if (
            (pathName.startsWith('/api/users/imports?') ||
              pathName === '/api/users/imports') &&
            kind === 'upload'
          )
            return held.promise;
          if (pathName.endsWith('/cancel') && kind === 'cancel')
            return held.promise;
          if (pathName.endsWith('/revalidate') && kind === 'revalidate')
            return held.promise;
          if (pathName.endsWith('/execute') && kind === 'execute')
            return held.promise;
          return importResponder()(pathName, body);
        },
      });
      let pending: Promise<unknown> | null = null;
      if (kind === 'upload') {
        grid.store.openImport();
        await grid.store.chooseImportFile(importFile());
        await flush();
        pending = grid.store.startValidation();
        await flush();
        expect(callsTo(grid.request, '/api/users/imports'), kind).toHaveLength(
          1,
        );
      } else if (kind === 'detail') {
        grid.store.openLanding('IMP-001');
        await flush();
        expect(callsTo(grid.request, '/api/jobs/IMP-001'), kind).toHaveLength(
          1,
        );
      } else {
        grid.store.openLanding('IMP-001');
        await flush();
        await flush();
        if (kind === 'page') {
          pending = grid.store.nextReportPage();
          await flush();
          expect(callsTo(grid.request, 'page=1'), kind).toHaveLength(1);
        } else if (kind === 'cancel') {
          pending = grid.store.cancelImport();
          await flush();
          expect(callsTo(grid.request, '/cancel'), kind).toHaveLength(1);
        } else if (kind === 'revalidate') {
          pending = grid.store.revalidate();
          await flush();
          expect(callsTo(grid.request, '/revalidate'), kind).toHaveLength(1);
        } else {
          grid.store.openConfirm();
          grid.store.typedPhrase.set('SUSPEND');
          pending = grid.store.execute();
          await flush();
          expect(callsTo(grid.request, '/execute'), kind).toHaveLength(1);
        }
      }
      grid.session.update((session) => ({
        ...session,
        identity: {
          ...session.identity,
          id: other,
          displayName: 'Other Admin',
        },
      }));
      TestBed.flushEffects();
      if (kind === 'execute') {
        // The original ordering (3327): open the second person's import before the first
        // person's held Execute receipt returns.
        grid.store.openLanding('IMP-001');
        await flush();
        expect(grid.store.open(), kind).toBe(false);
        grid.store.openLanding('IMP-002');
        await flush();
        await flush();
        expect(grid.store.open(), kind).toBe(true);
        expect(grid.store.displayId(), kind).toBe('IMP-002');
        expect(grid.store.activeImport(), kind).toBe('IMP-002');
        expect(grid.store.step(), kind).toBe('report');
        expect(grid.store.plan()?.state, kind).toBe('open');
      }
      if (kind === 'upload')
        held.resolve(
          Response.json(
            {
              jobId: '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
              displayId: 'IMP-001',
              status: 'accepted',
              mode: 'sync-changes',
              name: 'users.csv',
              sizeBytes: 120,
            },
            { status: 201 },
          ),
        );
      else if (kind === 'detail')
        heldDetail.resolve(Response.json(importDetail()));
      else if (kind === 'page') held.resolve(Response.json(pageOne()));
      else if (kind === 'cancel')
        held.resolve(Response.json({ plan: cancelledPlan(2) }));
      else if (kind === 'revalidate')
        held.resolve(
          Response.json(
            {
              jobId: '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
              displayId: 'IMP-002',
              status: 'accepted',
              mode: 'sync-changes',
              name: 'users.csv',
              sizeBytes: 120,
            },
            { status: 201 },
          ),
        );
      else held.resolve(executedAnswer());
      if (pending) await pending;
      for (let i = 0; i < 4; i += 1) await flush();
      if (kind !== 'execute') {
        expect(grid.store.open(), kind).toBe(false);
        expect(grid.store.activeImport(), `${kind} reset`).toBeNull();
        grid.store.openLanding('IMP-002');
        await flush();
        await flush();
      }
      expect(grid.store.open(), kind).toBe(true);
      expect(grid.store.displayId(), kind).toBe('IMP-002');
      expect(grid.store.activeImport(), kind).toBe('IMP-002');
      expect(grid.store.step(), kind).toBe('report');
      expect(grid.store.plan()?.state, kind).toBe('open');
    }
  });

  it('ignores held import requests after a replacement import (finding F)', async () => {
    const pageOne = () =>
      importReport({
        view: 'proposed',
        page: 1,
        pageCount: 2,
        total: 2,
        counts: {
          rows: 2,
          unchanged: 0,
          noChangeNeeded: 0,
          proposed: 2,
          rejected: 0,
        },
        rows: [
          {
            ...importReport().rows[0],
            row: 12,
            userId: 'u-11',
            userName: 'Page Two',
            primaryEmail: 'page.two@example.org',
          },
        ],
      });
    for (const kind of [
      'upload',
      'detail',
      'page',
      'cancel',
      'revalidate',
      'execute',
    ] as const) {
      const held = deferred<Response>();
      const heldDetail = deferred<Response>();
      const grid = setup({
        actions: IMPORT_ACTIONS,
        respond: (pathName, body) => {
          if (pathName === '/api/jobs/IMP-001') {
            if (kind === 'detail') return heldDetail.promise;
            return Response.json(importDetail());
          }
          if (pathName.startsWith('/api/users/imports/IMP-001/report')) {
            const url = new URL(pathName, 'http://x');
            const view = url.searchParams.get('view') ?? 'proposed';
            const page = Number(url.searchParams.get('page') ?? '0');
            if (kind === 'page' && view === 'proposed') {
              if (page === 1) return held.promise;
              return Response.json(
                importReport({
                  view: 'proposed',
                  page: 0,
                  pageCount: 2,
                  total: 2,
                  counts: {
                    rows: 2,
                    unchanged: 0,
                    noChangeNeeded: 0,
                    proposed: 2,
                    rejected: 0,
                  },
                }),
              );
            }
            return Response.json(reportFor(pathName));
          }
          if (
            (pathName.startsWith('/api/users/imports?') ||
              pathName === '/api/users/imports') &&
            kind === 'upload'
          )
            return held.promise;
          if (pathName.endsWith('/cancel') && kind === 'cancel')
            return held.promise;
          if (pathName.endsWith('/revalidate') && kind === 'revalidate')
            return held.promise;
          if (pathName.endsWith('/execute') && kind === 'execute')
            return held.promise;
          return importResponder()(pathName, body);
        },
      });
      let pending: Promise<unknown> | null = null;
      if (kind === 'upload') {
        grid.store.openImport();
        await grid.store.chooseImportFile(importFile());
        await flush();
        pending = grid.store.startValidation();
        await flush();
        expect(callsTo(grid.request, '/api/users/imports'), kind).toHaveLength(
          1,
        );
      } else if (kind === 'detail') {
        grid.store.openLanding('IMP-001');
        await flush();
        expect(callsTo(grid.request, '/api/jobs/IMP-001'), kind).toHaveLength(
          1,
        );
      } else {
        grid.store.openLanding('IMP-001');
        await flush();
        await flush();
        if (kind === 'page') {
          pending = grid.store.nextReportPage();
          await flush();
          expect(callsTo(grid.request, 'page=1'), kind).toHaveLength(1);
        } else if (kind === 'cancel') {
          pending = grid.store.cancelImport();
          await flush();
          expect(callsTo(grid.request, '/cancel'), kind).toHaveLength(1);
        } else if (kind === 'revalidate') {
          pending = grid.store.revalidate();
          await flush();
          expect(callsTo(grid.request, '/revalidate'), kind).toHaveLength(1);
        } else {
          grid.store.openConfirm();
          grid.store.typedPhrase.set('SUSPEND');
          pending = grid.store.execute();
          await flush();
          expect(callsTo(grid.request, '/execute'), kind).toHaveLength(1);
        }
      }
      grid.store.importAgain();
      expect(grid.store.step(), kind).toBe('import');
      expect(grid.store.activeImport(), kind).toBeNull();
      if (kind === 'upload')
        held.resolve(
          Response.json(
            {
              jobId: '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
              displayId: 'IMP-002',
              status: 'accepted',
              mode: 'sync-changes',
              name: 'users.csv',
              sizeBytes: 120,
            },
            { status: 201 },
          ),
        );
      else if (kind === 'detail')
        heldDetail.resolve(Response.json(importDetail()));
      else if (kind === 'page') held.resolve(Response.json(pageOne()));
      else if (kind === 'cancel')
        held.resolve(Response.json({ plan: cancelledPlan(2) }));
      else if (kind === 'revalidate')
        held.resolve(
          Response.json(
            {
              jobId: '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
              displayId: 'IMP-002',
              status: 'accepted',
              mode: 'sync-changes',
              name: 'users.csv',
              sizeBytes: 120,
            },
            { status: 201 },
          ),
        );
      else held.resolve(executedAnswer());
      if (pending) {
        const settled = await pending;
        if (kind !== 'page') expect(settled, kind).toBe(false);
      }
      for (let i = 0; i < 4; i += 1) await flush();
      expect(grid.store.step(), kind).toBe('import');
      expect(grid.store.activeImport(), kind).toBeNull();
      expect(grid.store.displayId(), kind).toBeNull();
      expect(grid.store.plan(), kind).toBeNull();
      expect(grid.store.reportLines(), kind).toEqual([]);
      expect(grid.store.actionError(), kind).toBe('');
      expect(grid.store.uploading(), kind).toBe(false);
    }
  });

  it('keeps exited held import responses out of the closed view (finding F)', async () => {
    for (const kind of [
      'detail',
      'page',
      'cancel',
      'revalidate',
      'execute',
    ] as const) {
      const held = deferred<Response>();
      const pageOne = () =>
        importReport({
          view: 'proposed',
          page: 1,
          pageCount: 2,
          total: 2,
          counts: {
            rows: 2,
            unchanged: 0,
            noChangeNeeded: 0,
            proposed: 2,
            rejected: 0,
          },
          rows: [
            {
              ...importReport().rows[0],
              row: 12,
              userId: 'u-11',
              userName: 'Page Two',
              primaryEmail: 'page.two@example.org',
            },
          ],
        });
      const grid = setup({
        actions: IMPORT_ACTIONS,
        respond: (pathName, body) => {
          if (pathName === '/api/jobs/IMP-001') {
            if (kind === 'detail') return held.promise;
            return Response.json(importDetail());
          }
          if (pathName.startsWith('/api/users/imports/IMP-001/report')) {
            const url = new URL(pathName, 'http://x');
            const view = url.searchParams.get('view') ?? 'proposed';
            const page = Number(url.searchParams.get('page') ?? '0');
            if (kind === 'page' && view === 'proposed') {
              if (page === 1) return held.promise;
              return Response.json(
                importReport({
                  view: 'proposed',
                  page: 0,
                  pageCount: 2,
                  total: 2,
                  counts: {
                    rows: 2,
                    unchanged: 0,
                    noChangeNeeded: 0,
                    proposed: 2,
                    rejected: 0,
                  },
                }),
              );
            }
            return Response.json(reportFor(pathName));
          }
          if (pathName.endsWith('/cancel') && kind === 'cancel')
            return held.promise;
          if (pathName.endsWith('/revalidate') && kind === 'revalidate')
            return held.promise;
          if (pathName.endsWith('/execute') && kind === 'execute')
            return held.promise;
          return importResponder()(pathName, body);
        },
      });
      let pending: Promise<unknown> | null = null;
      if (kind === 'detail') {
        grid.store.openLanding('IMP-001');
        await flush();
        expect(callsTo(grid.request, '/api/jobs/IMP-001'), kind).toHaveLength(
          1,
        );
      } else {
        grid.store.openLanding('IMP-001');
        await flush();
        await flush();
        if (kind === 'page') {
          pending = grid.store.nextReportPage();
          await flush();
          expect(callsTo(grid.request, 'page=1'), kind).toHaveLength(1);
        } else if (kind === 'cancel') {
          pending = grid.store.cancelImport();
          await flush();
          expect(callsTo(grid.request, '/cancel'), kind).toHaveLength(1);
        } else if (kind === 'revalidate') {
          pending = grid.store.revalidate();
          await flush();
          expect(callsTo(grid.request, '/revalidate'), kind).toHaveLength(1);
        } else {
          grid.store.openConfirm();
          grid.store.typedPhrase.set('SUSPEND');
          pending = grid.store.execute();
          await flush();
          expect(callsTo(grid.request, '/execute'), kind).toHaveLength(1);
        }
      }
      grid.store.leaveView();
      expect(grid.store.open(), kind).toBe(false);
      expect(grid.store.displayId(), kind).toBeNull();
      if (kind === 'detail') held.resolve(Response.json(importDetail()));
      else if (kind === 'page') held.resolve(Response.json(pageOne()));
      else if (kind === 'cancel')
        held.resolve(Response.json({ plan: cancelledPlan(2) }));
      else if (kind === 'revalidate')
        held.resolve(
          Response.json(
            {
              jobId: '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
              displayId: 'IMP-002',
              status: 'accepted',
              mode: 'sync-changes',
              name: 'users.csv',
              sizeBytes: 120,
            },
            { status: 201 },
          ),
        );
      else held.resolve(executedAnswer());
      if (pending) await pending;
      for (let i = 0; i < 4; i += 1) await flush();
      expect(grid.store.open(), kind).toBe(false);
      expect(grid.store.displayId(), kind).toBeNull();
      expect(grid.store.step(), kind).not.toBe('results');
      expect(grid.store.actionBusy(), kind).toBe(false);
    }
  });

  it('keeps a newer report refusal over an earlier Cancel or Execute outcome (finding 1)', async () => {
    const refusalAnswer = (code: '403' | '404' | 'scope') =>
      code === '403'
        ? Response.json({ reason: 'forbidden' }, { status: 403 })
        : code === '404'
          ? Response.json({ reason: 'not-found' }, { status: 404 })
          : Response.json({ reason: 'scope-changed' }, { status: 409 });
    const until = async (check: () => boolean) => {
      for (let i = 0; i < 40; i += 1) {
        if (check()) return;
        await flush();
      }
    };
    for (const action of ['cancel', 'execute'] as const) {
      for (const reply of ['conflict', 'expired'] as const) {
        for (const refusalView of [
          'proposed',
          'rejected',
          'warnings',
        ] as const) {
          for (const code of ['403', '404', 'scope'] as const) {
            let afterReply = false;
            let detailReads = 0;
            const returnedPlan =
              reply === 'expired'
                ? expiredPlan(2)
                : { ...IMPORT_PLAN(), revision: 2 };
            const grid = setup({
              actions: IMPORT_ACTIONS,
              respond: (pathName, body) => {
                if (pathName === '/api/jobs/IMP-001') {
                  detailReads += 1;
                  return Response.json(
                    afterReply
                      ? importDetail({
                          revision: 5,
                          plan: returnedPlan,
                          importSummary: {
                            mode: 'sync-changes',
                            planState: returnedPlan.state,
                            proposed: 1,
                            rejected: 0,
                            refusal: null,
                          },
                        })
                      : importDetail(),
                  );
                }
                if (pathName.startsWith('/api/users/imports/IMP-001/report')) {
                  if (!afterReply) return Response.json(reportFor(pathName));
                  const view =
                    new URL(pathName, 'http://x').searchParams.get('view') ??
                    'proposed';
                  if (view === refusalView) return refusalAnswer(code);
                  return Response.json(reportFor(pathName));
                }
                if (
                  pathName.endsWith('/cancel') ||
                  pathName.endsWith('/execute')
                ) {
                  afterReply = true;
                  return reply === 'expired'
                    ? Response.json(
                        { reason: 'plan-expired', plan: returnedPlan },
                        { status: 410 },
                      )
                    : Response.json(
                        { reason: 'plan-conflict', plan: returnedPlan },
                        { status: 409 },
                      );
                }
                return importResponder()(pathName, body);
              },
            });
            grid.store.openLanding('IMP-001');
            await flush();
            await flush();
            expect(grid.store.step(), `${action} ${reply}`).toBe('report');
            let pending: Promise<boolean>;
            if (action === 'cancel') {
              pending = grid.store.cancelImport();
            } else {
              grid.store.openConfirm();
              grid.store.typedPhrase.set('SUSPEND');
              pending = grid.store.execute();
            }
            await pending;
            await until(
              () =>
                detailReads >= 2 &&
                grid.store.detailFresh() &&
                (grid.store.reportUnavailable() ||
                  grid.store.executeScopeChanged()),
            );
            for (let i = 0; i < 8; i += 1) await flush();
            const label = `${action} ${reply} ${refusalView} ${code}`;
            expect(
              callsTo(
                grid.request,
                action === 'cancel' ? '/cancel' : '/execute',
              ),
              label,
            ).toHaveLength(1);
            expect(detailReads, label).toBeGreaterThanOrEqual(2);
            expect(grid.store.step(), label).toBe('report');
            expect(grid.store.reportUnavailable(), label).toBe(true);
            expect(grid.store.reportLines(), label).toEqual([]);
            expect(grid.store.reportCounts(), label).toBeNull();
            expect(grid.store.plan(), label).toBeNull();
            const notices = [
              grid.store.actionError(),
              grid.store.reportError(),
            ].filter((text) => text !== '');
            expect(notices, label).toHaveLength(1);
            if (code === 'scope') {
              expect(grid.store.executeScopeChanged(), label).toBe(true);
              expect(grid.store.actionError(), label).toBe(
                'Your access changed after this check. Check the file again.',
              );
              expect(grid.store.reportError(), label).toBe('');
            } else {
              expect(grid.store.executeScopeChanged(), label).toBe(false);
              expect(grid.store.actionError(), label).toBe('');
              expect(grid.store.reportError(), label).toBe(
                code === '403'
                  ? 'You do not have permission to read this import.'
                  : 'The import state is unavailable.',
              );
              expect(grid.store.executeError(), label).toBe('');
            }
          }
        }
      }
    }
  });

  it('starts Results from current plan-job pages after an Execute refusal in both orders (finding 2)', async () => {
    const until = async (check: () => boolean) => {
      for (let i = 0; i < 40; i += 1) {
        if (check()) return;
        await flush();
      }
    };
    for (const reason of ['category-changed', 'scope-changed'] as const) {
      for (const order of ['post-outcome', 'open-then-event'] as const) {
        const fake = new FakeSource();
        const heldAll = deferred<Response>();
        let state: 'review' | 'open' | 'executed' = 'review';
        let holdAll = true;
        let detailReads = 0;
        const grid = setup({
          actions: IMPORT_ACTIONS,
          respond: (pathName, body) => {
            if (pathName === '/api/jobs/IMP-001') {
              detailReads += 1;
              if (state === 'executed')
                return Response.json(executedResultsDetail(9, 1));
              if (state === 'open' && detailReads > 1)
                return Response.json(importDetail({ revision: 7 }));
              return Response.json(importDetail({ revision: 4 }));
            }
            if (pathName.startsWith('/api/jobs/CHG-001/user-import-rows')) {
              const view =
                new URL(pathName, 'http://x').searchParams.get('view') ===
                'failed'
                  ? 'failed'
                  : 'all';
              if (view === 'all' && holdAll) {
                holdAll = false;
                return heldAll.promise;
              }
              return Response.json(userResultsPage(view));
            }
            if (pathName.startsWith('/api/users/imports/IMP-001/report')) {
              const view =
                new URL(pathName, 'http://x').searchParams.get('view') ??
                'proposed';
              if (state === 'executed' && view === 'not-run')
                return Response.json(userNotRunReport());
              return Response.json(reportFor(pathName));
            }
            if (pathName.endsWith('/execute')) {
              state = order === 'post-outcome' ? 'executed' : 'open';
              return Response.json({ reason }, { status: 409 });
            }
            return importResponder()(pathName, body);
          },
        });
        grid.store.eventSource = () => fake as never;
        grid.store.openLanding('IMP-001');
        await flush();
        await flush();
        expect(grid.store.reportLines().length, reason).toBeGreaterThan(0);
        grid.store.openConfirm();
        grid.store.typedPhrase.set('SUSPEND');
        expect(await grid.store.execute(), `${reason} ${order}`).toBe(false);
        if (order === 'open-then-event') {
          await until(() => detailReads >= 2 && grid.store.detailFresh());
          for (let i = 0; i < 6; i += 1) await flush();
          expect(grid.store.step(), `${reason} ${order}`).toBe('report');
          expect(grid.store.executeScopeChanged(), reason).toBe(true);
          state = 'executed';
          vi.useFakeTimers();
          fake.emit('job-changed', importPlanEvent(8));
          await vi.advanceTimersByTimeAsync(250);
          vi.useRealTimers();
        }
        await until(
          () =>
            grid.store.step() === 'results' &&
            grid.store.reportLoading() &&
            callsTo(grid.request, 'user-import-rows').length > 0,
        );
        // The results step never shows the review lines while its own page loads.
        expect(grid.store.step(), `${reason} ${order}`).toBe('results');
        expect(grid.store.reportLines(), `${reason} ${order}`).toEqual([]);
        expect(grid.store.reportUnavailable(), reason).toBe(false);
        expect(grid.store.actionError(), reason).toBe('');
        heldAll.resolve(Response.json(userResultsPage('all')));
        await until(
          () =>
            grid.store.reportLines().length === 10 &&
            grid.store.reportTotals().failed !== null &&
            grid.store.reportTotals()['not-run'] !== null,
        );
        const label = `${reason} ${order}`;
        expect(grid.store.step(), label).toBe('results');
        expect(grid.store.reportError(), label).toBe('');
        expect(grid.store.reportUnavailable(), label).toBe(false);
        expect(grid.store.scopeRefused(), label).toBe(false);
        expect(grid.store.executeScopeChanged(), label).toBe(false);
        expect(grid.store.reportTotals().failed, label).toBe(3);
        expect(grid.store.reportTotals()['not-run'], label).toBe(2);
        const paths = callsTo(grid.request, 'user-import-rows').map(([path]) =>
          String(path),
        );
        expect(paths, label).toEqual(
          expect.arrayContaining([
            expect.stringContaining('view=all&page=0'),
            expect.stringContaining('view=failed&page=0'),
          ]),
        );
        expect(
          callsTo(grid.request, '/report?view=not-run').length,
          label,
        ).toBeGreaterThan(0);
        const labels = grid.store
          .reportLines()
          .map((line) => line.result?.outcomeLabel ?? '');
        expect(
          labels.filter((text) => text === 'Failed'),
          label,
        ).toHaveLength(2);
        expect(
          labels.filter((text) => text === 'Unknown'),
          label,
        ).toHaveLength(1);
        await grid.store.setReportView('failed');
        await flush();
        expect(grid.store.reportView(), label).toBe('failed');
        expect(
          grid.store
            .reportLines()
            .map((line) => line.result?.outcomeLabel ?? '')
            .sort(),
          label,
        ).toEqual(['Failed', 'Failed', 'Unknown']);
        await grid.store.setReportView('not-run');
        await flush();
        expect(grid.store.reportView(), label).toBe('not-run');
        expect(
          grid.store.reportLines().map((line) => line.reason),
          label,
        ).toEqual(['Value changed after validation', 'Value already matches']);
      }
    }
  });

  it('starts Results after a review report refusal once the job is executed (finding 2)', async () => {
    const until = async (check: () => boolean) => {
      for (let i = 0; i < 40; i += 1) {
        if (check()) return;
        await flush();
      }
    };
    const fake = new FakeSource();
    let executed = false;
    let refuseWarnings = false;
    const grid = setup({
      actions: IMPORT_ACTIONS,
      respond: (pathName, body) => {
        if (pathName === '/api/jobs/IMP-001')
          return Response.json(
            executed
              ? executedResultsDetail(9, 1)
              : importDetail({ revision: refuseWarnings ? 5 : 4 }),
          );
        if (pathName.startsWith('/api/jobs/CHG-001/user-import-rows')) {
          const view =
            new URL(pathName, 'http://x').searchParams.get('view') === 'failed'
              ? 'failed'
              : 'all';
          return Response.json(userResultsPage(view));
        }
        if (pathName.startsWith('/api/users/imports/IMP-001/report')) {
          const view =
            new URL(pathName, 'http://x').searchParams.get('view') ??
            'proposed';
          if (executed && view === 'not-run')
            return Response.json(userNotRunReport());
          if (refuseWarnings && view === 'warnings')
            return Response.json({ reason: 'not-found' }, { status: 404 });
          return Response.json(reportFor(pathName));
        }
        return importResponder()(pathName, body);
      },
    });
    grid.store.eventSource = () => fake as never;
    grid.store.openLanding('IMP-001');
    await flush();
    await flush();
    expect(grid.store.reportLines().length).toBeGreaterThan(0);
    refuseWarnings = true;
    vi.useFakeTimers();
    fake.emit('job-changed', importPlanEvent(5));
    await vi.advanceTimersByTimeAsync(250);
    vi.useRealTimers();
    await until(() => grid.store.reportUnavailable());
    expect(grid.store.reportLines()).toEqual([]);
    expect(grid.store.reportError()).toBe('The import state is unavailable.');
    const before = callsTo(grid.request, 'user-import-rows').length;
    executed = true;
    vi.useFakeTimers();
    fake.emit('job-changed', importPlanEvent(6));
    await vi.advanceTimersByTimeAsync(250);
    vi.useRealTimers();
    await until(
      () =>
        grid.store.step() === 'results' &&
        grid.store.reportLines().length === 10,
    );
    expect(callsTo(grid.request, 'user-import-rows').length).toBeGreaterThan(
      before,
    );
    expect(grid.store.step()).toBe('results');
    expect(grid.store.reportLines()).toHaveLength(10);
    expect(grid.store.reportError()).toBe('');
    expect(grid.store.reportUnavailable()).toBe(false);
    expect(grid.store.actionError()).toBe('');
    expect(grid.store.reportTotals().failed).toBe(3);
    expect(grid.store.reportTotals()['not-run']).toBe(2);
  });

  it('recovers a refused results page on a fresh current read, keeps the selected tab and user band, and restores the All changes count (finding 3, R97 repairs 3 and 4)', async () => {
    const until = async (check: () => boolean) => {
      for (let i = 0; i < 40; i += 1) {
        if (check()) return;
        await flush();
      }
    };
    type Refused = 'all' | 'failed' | 'not-run' | null;
    const cases: readonly {
      selected: 'all' | 'failed' | 'not-run';
      refuse: Refused;
      code: 403 | 404;
    }[] = [
      { selected: 'all', refuse: 'all', code: 404 },
      { selected: 'all', refuse: 'failed', code: 404 },
      { selected: 'failed', refuse: 'failed', code: 403 },
      { selected: 'not-run', refuse: 'failed', code: 403 },
      { selected: 'not-run', refuse: 'not-run', code: 404 },
    ];
    const userTotals = outcomeCount(14, {
      succeeded: 11,
      failed: 2,
      unknown: 1,
    });
    const viewOf = (selected: 'all' | 'failed' | 'not-run') =>
      selected === 'not-run'
        ? 'not-run'
        : selected === 'failed'
          ? 'failed'
          : 'proposed';
    for (const item of cases) {
      const fake = new FakeSource();
      let refuse: Refused = null;
      let detailRevision = 4;
      let chgRevision = 1;
      const grid = setup({
        actions: IMPORT_ACTIONS,
        respond: (pathName, body) => {
          if (pathName === '/api/jobs/IMP-001')
            return Response.json(
              executedResultsDetail(detailRevision, chgRevision),
            );
          if (pathName.startsWith('/api/jobs/CHG-001/user-import-rows')) {
            const view =
              new URL(pathName, 'http://x').searchParams.get('view') ===
              'failed'
                ? 'failed'
                : 'all';
            if (refuse === 'all' && view === 'all') {
              refuse = null;
              return Response.json(
                { reason: 'not-found' },
                { status: item.code },
              );
            }
            if (refuse === 'failed' && view === 'failed') {
              refuse = null;
              return Response.json(
                { reason: item.code === 403 ? 'forbidden' : 'not-found' },
                { status: item.code },
              );
            }
            return Response.json(userResultsPage(view));
          }
          if (pathName.startsWith('/api/users/imports/IMP-001/report')) {
            const view =
              new URL(pathName, 'http://x').searchParams.get('view') ??
              'proposed';
            if (view === 'not-run') {
              if (refuse === 'not-run') {
                refuse = null;
                return Response.json(
                  { reason: 'not-found' },
                  { status: item.code },
                );
              }
              return Response.json(userNotRunReport());
            }
            return Response.json(reportFor(pathName));
          }
          return importResponder()(pathName, body);
        },
      });
      grid.store.eventSource = () => fake as never;
      grid.store.openLanding('IMP-001');
      await until(
        () =>
          grid.store.step() === 'results' &&
          grid.store.reportLines().length === 10 &&
          grid.store.reportTotals()['not-run'] !== null,
      );
      if (item.selected === 'not-run') {
        await grid.store.setReportView('not-run');
        await flush();
        expect(grid.store.reportView(), item.selected).toBe('not-run');
        expect(grid.store.reportLines(), item.selected).toHaveLength(2);
      }
      if (item.selected === 'failed') {
        await grid.store.setReportView('failed');
        await flush();
        expect(grid.store.reportView(), item.selected).toBe('failed');
        expect(grid.store.reportLines(), item.selected).toHaveLength(3);
      }
      refuse = item.refuse;
      detailRevision = 5;
      chgRevision = 2;
      vi.useFakeTimers();
      fake.emit('job-changed', chgPlanEvent(2));
      await vi.advanceTimersByTimeAsync(250);
      vi.useRealTimers();
      await until(
        () => grid.store.reportUnavailable() && !grid.store.reportLoading(),
      );
      const label = `${item.selected} ${item.refuse} ${item.code}`;
      expect(grid.store.step(), label).toBe('results');
      expect(grid.store.reportLines(), label).toEqual([]);
      expect(grid.store.reportTotals().proposed, label).toBeNull();
      expect(grid.store.reportTotals().failed, label).toBeNull();
      expect(grid.store.reportTotals()['not-run'], label).toBeNull();
      // The running band counts users in each state, not the job's change counts.
      expect(grid.store.resultUsers(), label).toEqual(userTotals);
      expect(grid.store.reportError(), label).toBe(
        item.code === 403
          ? 'You do not have permission to read this import.'
          : 'The import state is unavailable.',
      );
      expect(grid.store.plan()?.state, label).toBe('executed');
      expect(grid.store.reportView(), label).toBe(viewOf(item.selected));
      // A fresh current job read recovers the refused page; the chosen tab and page stay.
      const rowsBefore = callsTo(grid.request, 'user-import-rows').length;
      const notRunBefore = callsTo(grid.request, '/report?view=not-run').length;
      detailRevision = 7;
      chgRevision = 3;
      vi.useFakeTimers();
      fake.emit('job-changed', chgPlanEvent(3));
      await vi.advanceTimersByTimeAsync(250);
      vi.useRealTimers();
      await until(
        () =>
          !grid.store.reportUnavailable() &&
          grid.store.reportLines().length > 0 &&
          grid.store.reportTotals().proposed !== null &&
          grid.store.reportTotals().failed !== null &&
          grid.store.reportTotals()['not-run'] !== null &&
          grid.store.resultUsers() !== null,
      );
      expect(grid.store.reportError(), label).toBe('');
      expect(grid.store.reportLines(), label).toHaveLength(
        item.selected === 'not-run' ? 2 : item.selected === 'failed' ? 3 : 10,
      );
      // The All changes count returns without opening that tab.
      expect(grid.store.reportTotals().proposed, label).toBe(14);
      expect(grid.store.reportTotals().failed, label).toBe(3);
      expect(grid.store.reportTotals()['not-run'], label).toBe(2);
      expect(grid.store.resultUsers(), label).toEqual(userTotals);
      expect(grid.store.reportView(), label).toBe(viewOf(item.selected));
      expect(
        callsTo(grid.request, 'user-import-rows').length,
        label,
      ).toBeGreaterThan(rowsBefore);
      expect(
        callsTo(grid.request, '/report?view=not-run').length,
        label,
      ).toBeGreaterThan(notRunBefore);
      // A newer IMP event reads the shown page again, and Failed stays usable.
      const impBefore =
        callsTo(grid.request, 'user-import-rows').length +
        callsTo(grid.request, '/report?view=not-run').length;
      detailRevision = 8;
      vi.useFakeTimers();
      fake.emit('job-changed', importPlanEvent(8));
      await vi.advanceTimersByTimeAsync(250);
      vi.useRealTimers();
      await until(
        () =>
          callsTo(grid.request, 'user-import-rows').length +
            callsTo(grid.request, '/report?view=not-run').length >
            impBefore && !grid.store.reportLoading(),
      );
      await grid.store.setReportView('failed');
      await flush();
      expect(grid.store.reportView(), label).toBe('failed');
      expect(
        grid.store
          .reportLines()
          .map((line) => line.result?.outcomeLabel ?? '')
          .sort(),
        label,
      ).toEqual(['Failed', 'Failed', 'Unknown']);
    }
    // A failed recovery read is never a successful empty page, and only a ready page
    // shows rows or a zero total (R93, finding 3315).
    const emptyPage = (view: 'all' | 'failed') => ({
      view,
      page: 0,
      pageCount: 1,
      total: 0,
      rows: [],
      totals: {
        users: outcomeCount(0, { succeeded: 0 }),
        changes: outcomeCount(0, { succeeded: 0 }),
      },
    });
    const emptyNotRun = () =>
      importReport({ view: 'not-run', total: 0, rows: [], pageCount: 1 });
    for (const item of [
      { view: 'proposed' as const, select: null, expected: 10, total: 14 },
      {
        view: 'failed' as const,
        select: 'failed' as const,
        expected: 3,
        total: 3,
      },
      {
        view: 'not-run' as const,
        select: 'not-run' as const,
        expected: 2,
        total: 2,
      },
    ]) {
      const fake = new FakeSource();
      let phase: 'rows' | 'refuse' | 'fail' | 'empty' = 'rows';
      let detailRevision = 4;
      let chgRevision = 1;
      const target =
        item.view === 'proposed'
          ? 'all'
          : item.view === 'failed'
            ? 'failed'
            : 'not-run';
      const grid = setup({
        actions: IMPORT_ACTIONS,
        respond: (pathName, body) => {
          if (pathName === '/api/jobs/IMP-001')
            return Response.json(
              executedResultsDetail(detailRevision, chgRevision),
            );
          if (pathName.startsWith('/api/jobs/CHG-001/user-import-rows')) {
            const view =
              new URL(pathName, 'http://x').searchParams.get('view') ===
              'failed'
                ? 'failed'
                : 'all';
            if (target !== 'not-run' && view === target) {
              if (phase === 'refuse')
                return Response.json({ reason: 'not-found' }, { status: 404 });
              if (phase === 'fail')
                return Response.json(
                  { reason: 'unavailable' },
                  { status: 503 },
                );
              if (phase === 'empty') return Response.json(emptyPage(view));
            }
            return Response.json(userResultsPage(view));
          }
          if (pathName.startsWith('/api/users/imports/IMP-001/report')) {
            const view =
              new URL(pathName, 'http://x').searchParams.get('view') ??
              'proposed';
            if (view === 'not-run' && target === 'not-run') {
              if (phase === 'refuse')
                return Response.json({ reason: 'not-found' }, { status: 404 });
              if (phase === 'fail')
                return Response.json(
                  { reason: 'unavailable' },
                  { status: 503 },
                );
              if (phase === 'empty') return Response.json(emptyNotRun());
            }
            if (view === 'not-run') return Response.json(userNotRunReport());
            return Response.json(reportFor(pathName));
          }
          return importResponder()(pathName, body);
        },
      });
      grid.store.eventSource = () => fake as never;
      grid.store.openLanding('IMP-001');
      await until(
        () =>
          grid.store.step() === 'results' &&
          grid.store.reportLines().length === 10 &&
          grid.store.reportTotals().failed === 3 &&
          grid.store.reportTotals()['not-run'] === 2,
      );
      if (item.select) {
        await grid.store.setReportView(item.select);
        await flush();
        expect(grid.store.reportView(), item.view).toBe(
          item.view === 'failed' ? 'failed' : 'not-run',
        );
        expect(grid.store.reportLines(), item.view).toHaveLength(item.expected);
      }
      const bump = async (next: typeof phase) => {
        phase = next;
        detailRevision += 1;
        chgRevision += 1;
        vi.useFakeTimers();
        fake.emit('job-changed', chgPlanEvent(chgRevision));
        await vi.advanceTimersByTimeAsync(250);
        vi.useRealTimers();
        await until(
          () =>
            grid.store.reportState() !== 'reading' &&
            !grid.store.reportLoading(),
        );
        for (let i = 0; i < 8; i += 1) await flush();
      };
      await bump('refuse');
      let label = `${item.view} refuse`;
      expect(grid.store.reportState(), label).toBe('refused');
      expect(grid.store.reportUnavailable(), label).toBe(true);
      expect(grid.store.reportLines(), label).toEqual([]);
      expect(grid.store.reportTotals()[item.view], label).toBeNull();
      expect(grid.store.reportView(), label).toBe(item.view);
      expect(grid.store.reportError(), label).toBe(
        'The import state is unavailable.',
      );
      await grid.store.setReportView('failed');
      expect(grid.store.reportView(), label).toBe(item.view);
      await bump('fail');
      label = `${item.view} fail`;
      expect(grid.store.reportState(), label).toBe('failed');
      expect(grid.store.reportUnavailable(), label).toBe(false);
      expect(grid.store.reportLines(), label).toEqual([]);
      expect(grid.store.reportEntries(), label).toBe(0);
      expect(grid.store.reportTotals()[item.view], label).toBeNull();
      expect(grid.store.reportError(), label).toBe(
        'The report is unavailable. Try again.',
      );
      expect(grid.store.reportView(), label).toBe(item.view);
      await bump('empty');
      label = `${item.view} empty`;
      expect(grid.store.reportState(), label).toBe('ready');
      expect(grid.store.reportLines(), label).toEqual([]);
      expect(grid.store.reportEntries(), label).toBe(0);
      expect(grid.store.reportTotals()[item.view], label).toBe(0);
      expect(grid.store.reportError(), label).toBe('');
      await bump('rows');
      label = `${item.view} rows`;
      expect(grid.store.reportState(), label).toBe('ready');
      expect(grid.store.reportLines(), label).toHaveLength(item.expected);
      expect(grid.store.reportTotals()[item.view], label).toBe(item.total);
    }

    // Finding 3324: a cached empty Failed page of a running job gains the finished outcomes
    // on the Failed tab click, without another job event.
    {
      const fake = new FakeSource();
      let finished = false;
      const pending = outcomeCount(14, { succeeded: 0, pending: 14 });
      const emptyFailed = {
        view: 'failed',
        page: 0,
        pageCount: 1,
        total: 0,
        rows: [],
        totals: { users: pending, changes: pending },
      };
      const pendingAll = {
        view: 'all',
        page: 0,
        pageCount: 2,
        total: 14,
        rows: USER_RESULT_ROWS.map((row) => ({
          ...row,
          outcome: 'pending',
          failureText: null,
        })),
        totals: { users: pending, changes: pending },
      };
      const grid = setup({
        actions: IMPORT_ACTIONS,
        respond: (pathName, body) => {
          if (pathName === '/api/jobs/IMP-001')
            return Response.json(
              finished
                ? executedResultsDetail(4, 1)
                : runningResultsDetail(4, 1),
            );
          if (pathName.startsWith('/api/jobs/CHG-001/user-import-rows')) {
            const view =
              new URL(pathName, 'http://x').searchParams.get('view') ===
              'failed'
                ? 'failed'
                : 'all';
            if (view === 'failed')
              return Response.json(
                finished ? userResultsPage('failed') : emptyFailed,
              );
            return Response.json(
              finished ? userResultsPage('all') : pendingAll,
            );
          }
          return importResponder()(pathName, body);
        },
      });
      grid.store.eventSource = () => fake as never;
      grid.store.openLanding('IMP-001');
      await until(
        () =>
          grid.store.step() === 'results' &&
          grid.store.reportLines().length === 10 &&
          grid.store.reportTotals().failed === 0,
      );
      const before = callsTo(grid.request, 'user-import-rows').length;
      finished = true;
      await grid.store.setReportView('failed');
      await until(() => grid.store.reportLines().length === 3);
      await flush();
      expect(callsTo(grid.request, 'user-import-rows').length - before).toBe(1);
      expect(grid.store.reportView()).toBe('failed');
      expect(grid.store.reportState()).toBe('ready');
      expect(grid.store.reportError()).toBe('');
      expect(grid.store.reportTotalsError()).toBe('');
      expect(grid.store.reportTotals().failed).toBe(3);
      expect(grid.store.reportEntries()).toBe(3);
      expect(
        grid.store
          .reportLines()
          .map((line) => line.result?.outcomeLabel)
          .sort(),
      ).toEqual(['Failed', 'Failed', 'Unknown']);
      expect(grid.store.resultUsers()).toEqual(
        outcomeCount(14, { succeeded: 11, failed: 2, unknown: 1 }),
      );
      // Finding 3333: returning to the cached All changes page after the Failed read showed
      // the finished job reads it again. It restores no pending rows and no older totals.
      const beforeAll = callsTo(grid.request, 'user-import-rows').length;
      await grid.store.setReportView('proposed');
      await until(
        () =>
          grid.store.reportView() === 'proposed' &&
          grid.store.reportState() === 'ready' &&
          grid.store.reportLines().length === 10,
      );
      for (let i = 0; i < 6; i += 1) await flush();
      expect(callsTo(grid.request, 'user-import-rows').length).toBeGreaterThan(
        beforeAll,
      );
      expect(
        grid.store.reportLines().map((line) => line.result?.outcomeLabel ?? ''),
      ).not.toContain('Pending');
      expect(
        grid.store
          .reportLines()
          .filter((line) => line.result?.outcomeLabel === 'Failed'),
      ).toHaveLength(2);
      expect(
        grid.store
          .reportLines()
          .filter((line) => line.result?.outcomeLabel === 'Unknown'),
      ).toHaveLength(1);
      expect(grid.store.reportTotals().proposed).toBe(14);
      expect(grid.store.resultUsers()).toEqual(
        outcomeCount(14, { succeeded: 11, failed: 2, unknown: 1 }),
      );
    }
    // Finding 3325: a failed Failed count read never leaves an earlier zero beside new
    // outcomes; the shown page keeps readable rows and the next read recovers.
    {
      const fake = new FakeSource();
      let finished = false;
      let failedMode: 'rows' | 'fail' = 'rows';
      let detailRevision = 4;
      let chgRevision = 1;
      const pending = outcomeCount(14, { succeeded: 0, pending: 14 });
      const emptyFailed = {
        view: 'failed',
        page: 0,
        pageCount: 1,
        total: 0,
        rows: [],
        totals: { users: pending, changes: pending },
      };
      const pendingAll = {
        view: 'all',
        page: 0,
        pageCount: 2,
        total: 14,
        rows: USER_RESULT_ROWS.map((row) => ({
          ...row,
          outcome: 'pending',
          failureText: null,
        })),
        totals: { users: pending, changes: pending },
      };
      const grid = setup({
        actions: IMPORT_ACTIONS,
        respond: (pathName, body) => {
          if (pathName === '/api/jobs/IMP-001')
            return Response.json(
              finished
                ? executedResultsDetail(detailRevision, chgRevision)
                : runningResultsDetail(detailRevision, chgRevision),
            );
          if (pathName.startsWith('/api/jobs/CHG-001/user-import-rows')) {
            const view =
              new URL(pathName, 'http://x').searchParams.get('view') ===
              'failed'
                ? 'failed'
                : 'all';
            if (view === 'failed') {
              if (failedMode === 'fail')
                return Response.json(
                  { reason: 'unavailable' },
                  { status: 503 },
                );
              return Response.json(
                finished ? userResultsPage('failed') : emptyFailed,
              );
            }
            return Response.json(
              finished ? userResultsPage('all') : pendingAll,
            );
          }
          return importResponder()(pathName, body);
        },
      });
      const bump = async () => {
        detailRevision += 1;
        chgRevision += 1;
        vi.useFakeTimers();
        fake.emit('job-changed', chgPlanEvent(chgRevision));
        await vi.advanceTimersByTimeAsync(250);
        vi.useRealTimers();
        await until(
          () =>
            grid.store.reportState() !== 'reading' &&
            !grid.store.reportLoading(),
        );
        for (let i = 0; i < 8; i += 1) await flush();
      };
      grid.store.eventSource = () => fake as never;
      grid.store.openLanding('IMP-001');
      await until(
        () =>
          grid.store.step() === 'results' &&
          grid.store.reportLines().length === 10 &&
          grid.store.reportTotals().failed === 0,
      );
      // All changes is current with the finished outcomes while the Failed count read fails.
      finished = true;
      failedMode = 'fail';
      await bump();
      expect(grid.store.reportState()).toBe('ready');
      expect(grid.store.reportView()).toBe('proposed');
      expect(grid.store.reportError()).toBe('');
      expect(grid.store.reportTotalsError()).toBe(
        'The report is unavailable. Try again.',
      );
      expect(grid.store.reportTotals().proposed).toBe(14);
      expect(grid.store.reportTotals().failed).toBeNull();
      expect(
        grid.store.reportLines().map((line) => line.result?.outcomeLabel ?? ''),
      ).toContain('Failed');
      expect(
        grid.store.reportLines().map((line) => line.result?.outcomeLabel ?? ''),
      ).toContain('Unknown');
      expect(grid.store.resultUsers()).toEqual(
        outcomeCount(14, { succeeded: 11, failed: 2, unknown: 1 }),
      );
      // Failed selected: its own failed read keeps the readable rows and drops the count
      // and user band of the finished answer before it.
      failedMode = 'rows';
      await grid.store.setReportView('failed');
      await until(
        () =>
          grid.store.reportView() === 'failed' &&
          grid.store.reportLines().length === 3 &&
          grid.store.reportTotals().failed === 3,
      );
      failedMode = 'fail';
      await bump();
      expect(grid.store.reportState()).toBe('failed');
      expect(grid.store.reportLines()).toHaveLength(3);
      expect(grid.store.reportTotals().failed).toBeNull();
      expect(grid.store.resultUsers()).toBeNull();
      expect(grid.store.reportError()).toBe(
        'The report is unavailable. Try again.',
      );
      expect(grid.store.reportTotalsError()).toBe('');
      // A later successful read restores the count, the user band and the ready state.
      failedMode = 'rows';
      await bump();
      expect(grid.store.reportState()).toBe('ready');
      expect(grid.store.reportTotals().failed).toBe(3);
      expect(grid.store.reportError()).toBe('');
      expect(grid.store.reportTotalsError()).toBe('');
      expect(grid.store.resultUsers()).toEqual(
        outcomeCount(14, { succeeded: 11, failed: 2, unknown: 1 }),
      );
    }
  });

  it('keeps readable review tabs after an Execute refusal and clears them when the report refuses (finding 4)', async () => {
    const until = async (check: () => boolean) => {
      for (let i = 0; i < 40; i += 1) {
        if (check()) return;
        await flush();
      }
    };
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
    const reportOf = (pathName: string) => {
      const view =
        new URL(pathName, 'http://x').searchParams.get('view') ?? 'proposed';
      return importReport({
        view,
        total:
          view === 'proposed'
            ? 1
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
          rows: 2,
          unchanged: 0,
          noChangeNeeded: 0,
          proposed: 1,
          rejected: 1,
        },
        summary: {
          changes: 2,
          attributeChanges: 0,
          attributeUsers: 0,
          moves: 0,
          reactivations: 0,
          suspensions: 2,
          googleAdministrators: 1,
          suspendedAdministrators: 1,
          suspendedNames: ['Aaron Whitfield', 'Avery Patel'],
        },
        plan: IMPORT_PLAN(),
      });
    };
    for (const reason of ['category-changed', 'scope-changed'] as const) {
      for (const readable of [true, false] as const) {
        let detailReads = 0;
        const grid = setup({
          actions: IMPORT_ACTIONS,
          respond: (pathName, body) => {
            if (pathName === '/api/jobs/IMP-001') {
              detailReads += 1;
              return Response.json(
                importDetail({ revision: detailReads > 1 ? 5 : 4 }),
              );
            }
            if (pathName.startsWith('/api/users/imports/IMP-001/report')) {
              if (detailReads > 1 && !readable)
                return Response.json(
                  { reason: 'scope-changed' },
                  { status: 409 },
                );
              return Response.json(reportOf(pathName));
            }
            if (pathName.endsWith('/execute'))
              return Response.json({ reason }, { status: 409 });
            return importResponder()(pathName, body);
          },
        });
        grid.store.openLanding('IMP-001');
        await flush();
        await flush();
        grid.store.openConfirm();
        grid.store.typedPhrase.set('SUSPEND');
        expect(await grid.store.execute()).toBe(false);
        await until(() => detailReads >= 2 && grid.store.detailFresh());
        for (let i = 0; i < 8; i += 1) await flush();
        const label = `${reason} readable=${readable}`;
        expect(grid.store.step(), label).toBe('report');
        expect(grid.store.executeError(), label).toBe('');
        if (readable) {
          expect(grid.store.reportUnavailable(), label).toBe(false);
          expect(grid.store.executeScopeChanged(), label).toBe(true);
          expect(grid.store.scopeRefused(), label).toBe(
            reason === 'scope-changed',
          );
          expect(grid.store.reportError(), label).toBe('');
          expect(grid.store.actionError(), label).toBe(
            reason === 'category-changed'
              ? 'The attributes changed after this check. Check the file again.'
              : 'Your access changed after this check. Check the file again.',
          );
          expect(grid.store.reportLines().length, label).toBeGreaterThan(0);
          expect(grid.store.reportCounts(), label).not.toBeNull();
          expect(grid.store.reportTotals().rejected, label).toBe(1);
          expect(grid.store.reportTotals().warnings, label).toBe(1);
          await grid.store.setReportView('rejected');
          await flush();
          expect(grid.store.reportView(), label).toBe('rejected');
          expect(grid.store.reportLines()[0]?.reason, label).toBe(
            'Another row uses this User ID.',
          );
          await grid.store.setReportView('warnings');
          await flush();
          expect(grid.store.reportView(), label).toBe('warnings');
          expect(grid.store.reportLines()[0]?.reason, label).toBe(
            'This user is a Google administrator. Review the change before you execute.',
          );
        } else {
          expect(grid.store.reportUnavailable(), label).toBe(true);
          expect(grid.store.reportLines(), label).toEqual([]);
          expect(grid.store.reportCounts(), label).toBeNull();
          expect(grid.store.reportTotals().rejected, label).toBeNull();
          expect(grid.store.plan(), label).toBeNull();
          expect(grid.store.actionError(), label).toBe(
            'Your access changed after this check. Check the file again.',
          );
          expect(grid.store.reportError(), label).toBe('');
        }
      }
    }
    // Findings 3316 and 3317: a page refusal keeps the requirement to validate the same
    // plan again after a readable reopen; a failed page turn keeps the readable rows,
    // shows its read error and hides the requirement notice but not the requirement.
    const makeRows = (start: number, count: number) =>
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
    const page0Rows = makeRows(0, 10);
    const page1Rows = makeRows(10, 4);
    const bigSummary = {
      changes: 14,
      attributeChanges: 0,
      attributeUsers: 0,
      moves: 0,
      reactivations: 0,
      suspensions: 14,
      googleAdministrators: 0,
      suspendedAdministrators: 0,
      suspendedNames: [...page0Rows, ...page1Rows]
        .slice(0, 10)
        .map((row) => row.userName),
    };
    const bigPage = (page: number, rows: unknown[]) =>
      importReport({
        view: 'proposed',
        page,
        pageCount: 2,
        total: 14,
        rows,
        counts: {
          rows: 14,
          unchanged: 0,
          noChangeNeeded: 0,
          proposed: 14,
          rejected: 0,
        },
        summary: bigSummary,
        plan: IMPORT_PLAN(),
      });
    const emptyReport = (view: string) =>
      importReport({
        view,
        total: 0,
        pageCount: 1,
        rows: [],
        summary: bigSummary,
        plan: IMPORT_PLAN(),
      });
    for (const item of [
      { reason: 'scope-changed' as const, code: 403 as const },
      { reason: 'category-changed' as const, code: 404 as const },
    ]) {
      const label = item.reason;
      const until = async (check: () => boolean) => {
        for (let i = 0; i < 40; i += 1) {
          if (check()) return;
          await flush();
        }
      };
      const fake = new FakeSource();
      let phase: 'rows' | 'failPage' | 'refusePage' | 'refuseWarnings' = 'rows';
      let detailRevision = 4;
      let detailReads = 0;
      const grid = setup({
        actions: IMPORT_ACTIONS,
        respond: (pathName, body) => {
          if (pathName === '/api/jobs/IMP-001') {
            detailReads += 1;
            return Response.json(importDetail({ revision: detailRevision }));
          }
          if (pathName === '/api/jobs/EXP-001') return Response.json(userJob());
          if (pathName === '/api/users/imports/IMP-001/execute') {
            detailRevision += 1;
            return Response.json({ reason: item.reason }, { status: 409 });
          }
          if (pathName.startsWith('/api/users/imports/IMP-001/report')) {
            const url = new URL(pathName, 'http://x');
            const view = url.searchParams.get('view') ?? 'proposed';
            const page = Number(url.searchParams.get('page') ?? '0');
            if (view === 'warnings' && phase === 'refuseWarnings')
              return Response.json({ reason: 'forbidden' }, { status: 403 });
            if (view === 'rejected' || view === 'warnings')
              return Response.json(emptyReport(view));
            if (page === 1) {
              if (phase === 'refusePage')
                return Response.json(
                  { reason: 'not-found' },
                  { status: item.code },
                );
              if (phase === 'failPage')
                return Promise.reject(new Error('offline')) as never;
              return Response.json(bigPage(1, page1Rows));
            }
            return Response.json(bigPage(0, page0Rows));
          }
          return importResponder()(pathName, body);
        },
      });
      grid.store.eventSource = () => fake as never;
      grid.store.openLanding('IMP-001');
      await until(
        () =>
          grid.store.step() === 'report' &&
          grid.store.reportState() === 'ready' &&
          grid.store.reportLines().length === 10 &&
          grid.store.reportTotals().proposed === 14,
      );
      grid.store.openConfirm();
      grid.store.typedPhrase.set('SUSPEND');
      expect(await grid.store.execute(), label).toBe(false);
      await until(
        () =>
          detailReads >= 2 &&
          grid.store.detailFresh() &&
          grid.store.reportState() === 'ready' &&
          grid.store.reportLines().length === 10,
      );
      for (let i = 0; i < 6; i += 1) await flush();
      const notice =
        item.reason === 'scope-changed'
          ? 'Your access changed after this check. Check the file again.'
          : 'The attributes changed after this check. Check the file again.';
      expect(grid.store.step(), label).toBe('report');
      expect(
        grid.store.reportState(),
        `${label} ${grid.store.reportError()} ${grid.store.actionError()}`,
      ).toBe('ready');
      expect(grid.store.executeScopeChanged(), label).toBe(true);
      expect(grid.store.scopeRefused(), label).toBe(
        item.reason === 'scope-changed',
      );
      expect(grid.store.actionError(), label).toBe(notice);
      // 3317: an interrupted page turn keeps the readable rows and the requirement,
      // shows the read error, and hides the requirement notice while not ready.
      phase = 'failPage';
      await grid.store.nextReportPage();
      for (let i = 0; i < 6; i += 1) await flush();
      expect(grid.store.reportState(), label).toBe('failed');
      expect(grid.store.reportLines(), label).toHaveLength(10);
      expect(grid.store.reportError(), label).toBe(
        'Cannot reach Campus Commander. The import state may be out of date.',
      );
      expect(grid.store.actionError(), label).toBe('');
      expect(grid.store.executeScopeChanged(), label).toBe(true);
      expect(grid.store.scopeRefused(), label).toBe(
        item.reason === 'scope-changed',
      );
      // A successful page turn reads page 2 and restores the requirement notice.
      phase = 'rows';
      await grid.store.nextReportPage();
      for (let i = 0; i < 6; i += 1) await flush();
      expect(grid.store.reportState(), label).toBe('ready');
      expect(grid.store.reportPage(), label).toBe(1);
      expect(grid.store.reportLines(), label).toHaveLength(4);
      expect(grid.store.actionError(), label).toBe(notice);
      expect(grid.store.executeScopeChanged(), label).toBe(true);
      await grid.store.previousReportPage();
      for (let i = 0; i < 6; i += 1) await flush();
      expect(grid.store.reportPage(), label).toBe(0);
      expect(grid.store.reportLines(), label).toHaveLength(10);
      // A newer job revision drops the cached page 2, so the next turn reads it again.
      detailRevision += 1;
      vi.useFakeTimers();
      fake.emit('job-changed', importPlanEvent(detailRevision));
      await vi.advanceTimersByTimeAsync(250);
      vi.useRealTimers();
      await until(
        () =>
          grid.store.reportState() === 'ready' &&
          grid.store.reportLines().length === 10 &&
          !grid.store.reportLoading(),
      );
      for (let i = 0; i < 4; i += 1) await flush();
      expect(grid.store.reportState(), label).toBe('ready');
      // 3316: a refused page clears the rows; reopening the unchanged plan restores
      // the readable report, the notice, the controls and the download policy.
      phase = 'refusePage';
      await grid.store.nextReportPage();
      for (let i = 0; i < 6; i += 1) await flush();
      expect(grid.store.reportState(), label).toBe('refused');
      expect(grid.store.reportUnavailable(), label).toBe(true);
      expect(grid.store.reportLines(), label).toEqual([]);
      expect(grid.store.executeScopeChanged(), label).toBe(true);
      expect(grid.store.scopeRefused(), label).toBe(
        item.reason === 'scope-changed',
      );
      await grid.store.setReportView('rejected');
      expect(grid.store.reportView(), label).toBe('proposed');
      grid.store.close();
      // Finding 3326: an unrelated export view of the same person is not a new validation.
      grid.store.openJob('EXP-001');
      await until(() => grid.store.step() === 'file' && !grid.store.loading());
      for (let i = 0; i < 4; i += 1) await flush();
      expect(grid.store.displayId(), label).toBe('EXP-001');
      expect(grid.store.step(), label).toBe('file');
      grid.store.close();
      phase = 'rows';
      const readsBefore = detailReads;
      grid.store.openImport();
      await until(
        () =>
          detailReads > readsBefore &&
          grid.store.reportState() === 'ready' &&
          grid.store.reportLines().length === 10,
      );
      for (let i = 0; i < 6; i += 1) await flush();
      expect(grid.store.step(), label).toBe('report');
      expect(grid.store.plan()?.state, label).toBe('open');
      expect(grid.store.actionError(), label).toBe(notice);
      expect(grid.store.executeScopeChanged(), label).toBe(true);
      expect(grid.store.scopeRefused(), label).toBe(
        item.reason === 'scope-changed',
      );
      expect(grid.store.reportLines(), label).toHaveLength(10);
      // A refused Warnings refresh then a readable refresh keeps the requirement too.
      phase = 'refuseWarnings';
      detailRevision += 1;
      vi.useFakeTimers();
      fake.emit('job-changed', importPlanEvent(detailRevision));
      await vi.advanceTimersByTimeAsync(250);
      vi.useRealTimers();
      await until(() => grid.store.reportState() === 'refused');
      for (let i = 0; i < 4; i += 1) await flush();
      expect(grid.store.executeScopeChanged(), label).toBe(true);
      expect(grid.store.reportLines(), label).toEqual([]);
      phase = 'rows';
      detailRevision += 1;
      vi.useFakeTimers();
      fake.emit('job-changed', importPlanEvent(detailRevision));
      await vi.advanceTimersByTimeAsync(250);
      vi.useRealTimers();
      await until(
        () =>
          grid.store.reportState() === 'ready' &&
          grid.store.reportLines().length === 10,
      );
      for (let i = 0; i < 4; i += 1) await flush();
      expect(grid.store.actionError(), label).toBe(notice);
      expect(grid.store.executeScopeChanged(), label).toBe(true);
      expect(grid.store.scopeRefused(), label).toBe(
        item.reason === 'scope-changed',
      );
    }
  });
});
