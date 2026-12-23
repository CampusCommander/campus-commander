import { computed, signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import type {
  JobList,
  JobSchedule,
  JobScheduleList,
  JobSummary,
} from '@campus/application-contracts';
import { describe, expect, it, vi } from 'vitest';
import { AuthStore } from '../auth.store';
import { AccessMeStore } from '../access-scope/access-me.store';
import { JobsPage } from './jobs';
import { JobsStore } from './jobs.store';
import { SchedulesStore } from './schedules.store';

const dana = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  displayName: 'Dana Whitfield',
};

const job = (overrides: Partial<JobSummary> = {}): JobSummary => ({
  jobId: '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
  displayId: 'UPD-014',
  revision: 1,
  action: 'update-device-annotations',
  status: 'running',
  entityType: 'device',
  scope: { kind: 'devices', deviceCount: 48 },
  requestedBy: dana,
  createdAt: '2026-12-11T11:00:00.000Z',
  startedAt: '2026-12-11T11:00:00.000Z',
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

const jobsPage = (jobs: JobSummary[]): JobList => ({
  jobs,
  matching: jobs.length,
  nextCursor: null,
  observedAt: '2026-12-17T12:01:00.000Z',
});

const schedulePage = (
  schedules: JobSchedule[],
  nextCursor: string | null = null,
  matching = schedules.length,
): JobScheduleList => ({
  schedules,
  matching,
  nextCursor,
  observedAt: '2026-12-17T12:00:00.000Z',
});

async function setup(
  options: {
    jobs?: JobList | null;
    schedules?: JobScheduleList | null;
    scheduleLoading?: boolean;
    scheduleLoaded?: boolean;
    scheduleFilters?: {
      field: 'status';
      values: ('active' | 'paused' | 'ended')[];
    }[];
    schedulesOffline?: boolean;
    schedulesStale?: boolean;
    schedulesError?: string;
    schedulesConnectionRequired?: boolean;
    schedulesHasNext?: boolean;
    schedulesHasPrevious?: boolean;
    initialQuery?: Record<string, string>;
    navigationState?: Record<string, unknown>;
    viewerId?: string;
    grants?: { action: string; scope?: { kind: string } }[];
    assetCoverage?: { action: string; coverage: 'all' | 'scoped' }[];
    auditPlatform?: boolean;
    names?: string[];
  } = {},
) {
  const jobList = signal<JobList | null>(
    options.jobs === undefined ? jobsPage([job()]) : options.jobs,
  );
  const jobsStore = {
    filters: signal([]),
    page: jobList,
    loading: signal(false),
    loaded: signal(true),
    reading: signal(false),
    refreshing: signal(false),
    offline: signal(false),
    stale: signal(false),
    error: signal(''),
    pageIndex: signal(0),
    shownIndex: signal(0),
    hasPrevious: computed(() => false),
    hasNext: computed(() => !!jobList()?.nextCursor),
    init: vi.fn().mockResolvedValue(undefined),
    leave: vi.fn(),
    refresh: vi.fn().mockResolvedValue(undefined),
    setFilters: vi.fn(),
    clearFilters: vi.fn(),
    next: vi.fn(),
    previous: vi.fn(),
    requesters: vi.fn().mockResolvedValue([]),
  };
  const scheduleList = signal<JobScheduleList | null>(
    options.schedules === undefined
      ? schedulePage([schedule()])
      : options.schedules,
  );
  const scheduleFilters = signal(
    options.scheduleFilters ??
      ([] as {
        field: 'status';
        values: ('active' | 'paused' | 'ended')[];
      }[]),
  );
  const schedulesStore = {
    filters: scheduleFilters,
    page: scheduleList,
    loading: signal(options.scheduleLoading ?? false),
    loaded: signal(options.scheduleLoaded ?? scheduleList() !== null),
    reading: signal(false),
    refreshing: signal(false),
    offline: signal(options.schedulesOffline ?? false),
    stale: signal(options.schedulesStale ?? false),
    error: signal(options.schedulesError ?? ''),
    connectionRequired: signal(options.schedulesConnectionRequired ?? false),
    pageIndex: signal(0),
    shownIndex: signal(0),
    hasPrevious: computed(() => options.schedulesHasPrevious ?? false),
    hasNext: computed(() => options.schedulesHasNext ?? false),
    init: vi.fn().mockResolvedValue(undefined),
    leave: vi.fn(),
    refresh: vi.fn().mockResolvedValue(undefined),
    setFilters: vi.fn((next: unknown) => scheduleFilters.set(next as never)),
    clearFilters: vi.fn(),
    next: vi.fn(),
    previous: vi.fn(),
    requesters: vi.fn().mockResolvedValue([]),
  };
  const session = signal({
    identity: {
      id: options.viewerId ?? dana.id,
      displayName: 'Dana Whitfield',
      grants: options.grants ?? [
        { action: 'jobs:read', scope: { kind: 'district' } },
      ],
      assetCoverage: options.assetCoverage ?? [
        { action: 'jobs:read', coverage: 'all' as const },
      ],
    },
  });
  const accessMe = {
    names: signal<readonly string[]>(options.names ?? ['Smith Elementary']),
    ensure: vi.fn(),
  };
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      provideRouter([{ path: '', children: [] }]),
      { provide: JobsStore, useValue: jobsStore },
      { provide: SchedulesStore, useValue: schedulesStore },
      { provide: AccessMeStore, useValue: accessMe },
      {
        provide: AuthStore,
        useValue: {
          metadata: signal({ phase: 3 }),
          session,
          can: vi.fn(
            (action: string, scope?: { kind?: string }) =>
              !!options.auditPlatform &&
              action === 'audit:read' &&
              scope?.kind === 'platform',
          ),
        },
      },
    ],
  });
  const router = TestBed.inject(Router);
  const query = options.initialQuery ?? {};
  const navigationState = options.navigationState;
  if (Object.keys(query).length || navigationState) {
    await router.navigateByUrl(
      Object.keys(query).length
        ? `/?${new URLSearchParams(query).toString()}`
        : '/',
      navigationState ? { state: navigationState } : undefined,
    );
  }
  const navigate = vi.spyOn(router, 'navigate');
  const fixture = TestBed.createComponent(JobsPage);
  settle(fixture);
  return {
    fixture,
    router,
    jobsStore,
    schedulesStore,
    scheduleFilters,
    navigate,
    element: () => fixture.nativeElement as HTMLElement,
  };
}

function settle(fixture: ComponentFixture<JobsPage>) {
  fixture.detectChanges();
  TestBed.tick();
  fixture.detectChanges();
}

async function switchToSchedules(
  fixture: ComponentFixture<JobsPage>,
  element: () => HTMLElement,
) {
  element().querySelector<HTMLButtonElement>('#schedules-tab')?.click();
  await fixture.whenStable();
  settle(fixture);
}

describe('JobsPage tabs', () => {
  it('shows the Jobs and Schedules tabs under the header in the full view', async () => {
    const { element, jobsStore } = await setup();
    const host = element();
    expect(host.querySelector('h1')?.textContent?.trim()).toBe('Jobs');
    expect(host.querySelector('.subtitle')?.textContent?.trim()).toBe(
      'District activity · Updates, commands, imports and exports',
    );
    const tabs = [...host.querySelectorAll('button[mat-tab-link]')];
    expect(tabs.map((tab) => tab.textContent?.trim())).toEqual([
      'Jobs',
      'Schedules',
    ]);
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
    expect(host.querySelector('.jobs-table')).not.toBeNull();
    expect(jobsStore.init).toHaveBeenCalledTimes(1);
  });

  it('reads the own-view subtitle from the viewer scope', async () => {
    const { element } = await setup({
      grants: [{ action: 'jobs:read', scope: { kind: 'school' } }],
      assetCoverage: [],
    });
    expect(element().querySelector('.subtitle')?.textContent?.trim()).toBe(
      'Your activity · Jobs and schedules that you started',
    );
  });

  it.each(['jobs:read', 'jobs:manage'] as const)(
    'shows the caption under the subtitle on both tabs for scoped %s',
    async (action) => {
      const { fixture, element } = await setup({
        assetCoverage: [{ action, coverage: 'scoped' }],
        names: ['North Cluster'],
      });
      const host = element();
      const header = host.querySelector('.page-header') as HTMLElement;
      expect([...header.children].map((child) => child.tagName)).toEqual([
        'H1',
        'P',
        'APP-SCOPE-CAPTION',
      ]);
      expect(
        host
          .querySelector('.page-header .scope-line strong')
          ?.textContent?.trim(),
      ).toBe('North Cluster');
      expect(host.querySelector('.scope-line')?.textContent).toContain(
        'Your access:',
      );
      expect(header.querySelector('.subtitle')?.textContent?.trim()).toBe(
        'District activity · Updates, commands, imports and exports',
      );
      const tabs = host.querySelector('nav.tabs') as HTMLElement;
      expect(header.compareDocumentPosition(tabs)).toBeTruthy();
      await switchToSchedules(fixture, element);
      expect(
        element().querySelector('.scope-line strong')?.textContent?.trim(),
      ).toBe('North Cluster');
    },
  );

  it('hides the caption for a person who sees every job', async () => {
    const cases: Parameters<typeof setup>[0][] = [
      {
        assetCoverage: [
          { action: 'jobs:read', coverage: 'all' },
          { action: 'jobs:manage', coverage: 'scoped' },
        ],
      },
      {
        assetCoverage: [
          { action: 'jobs:manage', coverage: 'all' },
          { action: 'jobs:read', coverage: 'scoped' },
        ],
      },
      {
        assetCoverage: [{ action: 'jobs:read', coverage: 'scoped' }],
        auditPlatform: true,
      },
      { assetCoverage: [] },
    ];
    for (const options of cases) {
      const { element } = await setup(options);
      expect(element().querySelector('app-scope-caption')).toBeNull();
      expect(element().querySelector('.scope-line')).toBeNull();
    }
  });

  it('adds the Schedule link line in Requested by only on scheduled rows', async () => {
    const { element } = await setup({
      jobs: jobsPage([
        job({
          displayId: 'CMD-118',
          schedule: { displayId: 'SCH-004' },
        }),
        job({
          jobId: '1f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
          displayId: 'UPD-014',
        }),
      ]),
    });
    const rows = [...element().querySelectorAll('.jobs-table tbody tr')];
    expect(rows).toHaveLength(2);
    const scheduledLink =
      rows[0].querySelector<HTMLAnchorElement>('.schedule-line a');
    expect(scheduledLink?.textContent?.trim()).toBe('Schedule SCH-004');
    expect(scheduledLink?.getAttribute('href')).toBe('/jobs/schedules/SCH-004');
    expect(
      rows[0]
        .querySelector('.schedule-line .material-symbols-outlined')
        ?.textContent?.trim(),
    ).toBe('event_repeat');
    expect(rows[1].querySelector('.schedule-line')).toBeNull();
  });

  it('navigates to the view query parameter and activates the Schedules tab', async () => {
    const { fixture, element, navigate, schedulesStore } = await setup();
    await switchToSchedules(fixture, element);
    expect(navigate).toHaveBeenCalledWith([], {
      relativeTo: expect.anything(),
      queryParams: { view: 'schedules' },
      queryParamsHandling: 'merge',
    });
    expect(schedulesStore.init).toHaveBeenCalledTimes(1);
    expect(
      element().querySelector('#schedules-tab')?.getAttribute('aria-selected'),
    ).toBe('true');
    expect(element().textContent).toContain('SCH-004');
    expect(element().textContent).not.toContain('UPD-014');
  });

  it('opens the Schedules tab directly from view=schedules and leaves it on the way back', async () => {
    const { fixture, element, navigate, schedulesStore } = await setup({
      initialQuery: { view: 'schedules' },
    });
    expect(schedulesStore.init).toHaveBeenCalledTimes(1);
    expect(
      element().querySelector('#schedules-tab')?.getAttribute('aria-selected'),
    ).toBe('true');
    element().querySelector<HTMLButtonElement>('#jobs-tab')?.click();
    await fixture.whenStable();
    settle(fixture);
    expect(navigate).toHaveBeenCalledWith([], {
      relativeTo: expect.anything(),
      queryParams: { view: null },
      queryParamsHandling: 'merge',
    });
    expect(schedulesStore.leave).toHaveBeenCalledTimes(1);
    expect(
      element().querySelector('#jobs-tab')?.getAttribute('aria-selected'),
    ).toBe('true');
    expect(element().querySelector('.jobs-table')).not.toBeNull();
  });

  it('renders the Schedules grid columns, rows, links, and footer', async () => {
    const { fixture, element } = await setup({
      initialQuery: { view: 'schedules' },
      schedules: schedulePage(
        [
          schedule(),
          schedule({
            scheduleId: '22222222-2222-4222-8222-222222222222',
            displayId: 'SCH-001',
            system: true,
            frequency: 'daily',
            weekdays: null,
            weekInterval: null,
            runTime: '02:00',
            startDate: '2026-12-01',
            nextRunAt: '2026-12-25T07:00:00.000Z',
            createdBy: {
              id: '6b1e7c10-3f5a-4a2e-9d8c-1a2b3c4d5e6f',
              displayName: 'Campus Commander',
            },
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
        ],
        null,
        8,
      ),
    });
    void fixture;
    const host = element();
    const headers = [...host.querySelectorAll('.schedules-table thead th')].map(
      (th) => th.textContent?.replace(/\s+/g, ' ').trim(),
    );
    expect(headers[0]).toBe('Schedule');
    expect(headers[1]).toBe('Repeats');
    expect(headers[2]).toContain('Next run');
    expect(headers[3]).toBe('Last run');
    expect(headers[4]).toBe('Status');
    expect(headers[5]).toBe('Created by');
    expect(
      host
        .querySelector('.schedules-table thead th:nth-child(3)')
        ?.getAttribute('aria-sort'),
    ).toBe('ascending');
    const rows = [...host.querySelectorAll('.schedules-table tbody tr')];
    expect(rows).toHaveLength(2);
    const first = rows[0].textContent?.replace(/\s+/g, ' ');
    expect(first).toContain('SCH-004');
    expect(first).toContain('Reboot devices · 42 devices');
    expect(first).toContain('Every other Friday at 6:00 AM Eastern');
    expect(first).toContain('Starting Nov 27, 2026');
    expect(first).toContain('Fri, Dec 25');
    expect(first).toContain('6:00 AM');
    expect(first).toContain('Completed with errors');
    expect(first).toContain('CMD-118 · Dec 11');
    expect(first).toContain('Active');
    expect(first).toContain('Dana Whitfield');
    expect(rows[0].querySelector('.details')?.getAttribute('href')).toBe(
      '/jobs/schedules/SCH-004',
    );
    expect(
      rows[0].querySelector('.last-run-line a')?.getAttribute('href'),
    ).toBe('/jobs/CMD-118');
    const second = rows[1].textContent?.replace(/\s+/g, ' ');
    expect(second).toContain('Refresh inventory · All devices');
    expect(second).toContain('Campus Commander');
    expect(second).toContain('Job settings');
    expect(
      host.querySelector('.grid-footer .footer-count')?.textContent?.trim(),
    ).toBe('8 schedules');
    expect(
      host.querySelector('.grid-footer .footer-rows')?.textContent?.trim(),
    ).toBe('1–2 of 8');
  });

  it('shows the loading, empty, and no-match states on the Schedules tab', async () => {
    const loading = await setup({
      initialQuery: { view: 'schedules' },
      schedules: null,
      scheduleLoading: true,
      scheduleLoaded: false,
    });
    expect(loading.element().textContent).toContain('Loading schedules');
    expect(loading.element().textContent).toContain(
      'Retrieving schedules and their next runs.',
    );
    expect(
      loading
        .element()
        .querySelector('.grid-footer .footer-count')
        ?.textContent?.trim(),
    ).toBe('Loading schedules');
    TestBed.resetTestingModule();

    const empty = await setup({
      initialQuery: { view: 'schedules' },
      schedules: schedulePage([], null, 0),
    });
    expect(empty.element().textContent).toContain('No schedules yet');
    expect(empty.element().textContent).toContain(
      'Choose Repeat on a schedule when you start a job.',
    );
    expect(
      empty
        .element()
        .querySelector('.grid-footer .footer-rows')
        ?.textContent?.trim(),
    ).toBe('0 of 0');
    expect(
      empty
        .element()
        .querySelector('.grid-footer .footer-count')
        ?.textContent?.trim(),
    ).toBe('0 schedules');
    TestBed.resetTestingModule();

    const filtered = await setup({
      initialQuery: { view: 'schedules' },
      schedules: schedulePage([], null, 0),
      scheduleFilters: [{ field: 'status', values: ['active'] }],
    });
    expect(filtered.element().textContent).toContain(
      'No schedules match these filters',
    );
    expect(filtered.element().textContent).toContain('Status: Active');
    const clear = [...filtered.element().querySelectorAll('button')].find(
      (candidate) => candidate.textContent?.trim() === 'Clear filters',
    );
    clear?.click();
    expect(filtered.schedulesStore.clearFilters).toHaveBeenCalled();
  });

  it('rereads with Refresh, pages the grid, and removes a filter chip', async () => {
    const { element, schedulesStore } = await setup({
      initialQuery: { view: 'schedules' },
      schedulesHasNext: true,
      schedulesHasPrevious: true,
      scheduleFilters: [{ field: 'status', values: ['active'] }],
    });
    const host = element();
    const buttons = [...host.querySelectorAll('button')];
    const refresh = buttons.find(
      (candidate) => candidate.textContent?.trim() === 'Refresh',
    );
    refresh?.click();
    expect(schedulesStore.refresh).toHaveBeenCalledTimes(1);
    host
      .querySelector<HTMLButtonElement>(
        'button[aria-label="Next schedules page"]',
      )
      ?.click();
    expect(schedulesStore.next).toHaveBeenCalledTimes(1);
    host
      .querySelector<HTMLButtonElement>(
        'button[aria-label="Previous schedules page"]',
      )
      ?.click();
    expect(schedulesStore.previous).toHaveBeenCalledTimes(1);
    const remove = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove filter Status: Active"]',
    );
    expect(remove).not.toBeNull();
    remove?.click();
    expect(schedulesStore.setFilters).toHaveBeenCalledWith([]);
  });

  it('shows the Schedules offline, stale, and error states', async () => {
    const offline = await setup({
      initialQuery: { view: 'schedules' },
      schedulesOffline: true,
    });
    expect(offline.element().textContent).toContain('Offline');
    expect(offline.element().textContent).toContain(
      'Existing schedules continue on the server.',
    );
    TestBed.resetTestingModule();

    const stale = await setup({
      initialQuery: { view: 'schedules' },
      schedulesStale: true,
    });
    expect(stale.element().textContent).toContain('Schedule state is stale');
    TestBed.resetTestingModule();

    const error = await setup({
      initialQuery: { view: 'schedules' },
      schedules: null,
      schedulesError: 'Schedule state is unavailable.',
      scheduleLoaded: false,
    });
    expect(
      error.element().querySelector('[role="alert"]')?.textContent?.trim(),
    ).toBe('Schedule state is unavailable.');
  });

  it('focuses the Schedules tab once after a delete navigation asks for it by state', async () => {
    const { fixture, element, router } = await setup({
      initialQuery: { view: 'schedules' },
      navigationState: { focus: '#schedules-tab' },
    });
    settle(fixture);
    const schedulesTab =
      element().querySelector<HTMLButtonElement>('#schedules-tab');
    expect(document.activeElement).toBe(schedulesTab);
    expect(router.url).toBe('/?view=schedules');
    const jobsTab = element().querySelector<HTMLButtonElement>('#jobs-tab');
    jobsTab?.focus();
    settle(fixture);
    expect(document.activeElement).toBe(jobsTab);
  });

  it('keeps the unavailable message on the Schedules tab before the connection (OWNER-1)', async () => {
    const { element } = await setup({
      initialQuery: { view: 'schedules' },
      schedules: null,
      scheduleLoaded: false,
      schedulesConnectionRequired: true,
    });
    expect(
      element().querySelector('[role="alert"]')?.textContent?.trim() ?? '',
    ).toBe('Schedule state is unavailable.');
  });
});
