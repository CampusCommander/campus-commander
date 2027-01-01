import { Component, computed, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type { JobActivity, JobSummary } from '@campus/application-contracts';
import { afterEach, vi } from 'vitest';
import { AuthStore } from '../auth.store';
import { JobActivity as JobActivityPanel } from './job-activity';
import { JobActivityStore } from './job-activity.store';
import type { JobEventSource } from './job-stream';

const maya = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

@Component({ selector: 'app-test-route', template: '' })
class TestRoute {}

const job = (overrides: Partial<JobSummary> = {}): JobSummary => ({
  jobId: '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
  displayId: 'UPD-014',
  revision: 1,
  action: 'update-device-annotations',
  status: 'running',
  entityType: 'device',
  scope: { kind: 'devices', deviceCount: 48 },
  requestedBy: { id: maya, displayName: 'Maya Chen' },
  createdAt: '2026-10-19T12:00:00.000Z',
  startedAt: '2026-10-19T12:00:00.000Z',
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

const activity = (overrides: Partial<JobActivity> = {}): JobActivity => ({
  running: { count: 0, jobs: [] },
  waiting: { count: 0, jobs: [] },
  recent: { count: 0, jobs: [], nextExpiryAt: null },
  attention: false,
  seenAt: null,
  observedAt: '2026-10-19T12:00:00.000Z',
  ...overrides,
});

interface Options {
  grants?: string[];
  summary?: JobActivity | null;
  live?: boolean;
  error?: string;
}

function configure(options: Options = {}) {
  const summary = signal<JobActivity | null>(options.summary ?? null);
  const grants = options.grants ?? ['jobs:read'];
  const store = {
    summary,
    loading: computed(() => summary() === null && !options.error),
    loaded: computed(() => summary() !== null),
    error: signal(options.error ?? ''),
    live: signal(options.live ?? false),
    runningCount: computed(() => summary()?.running.count ?? 0),
    attention: computed(() => summary()?.attention ?? false),
    seen: vi.fn().mockResolvedValue(undefined),
  };
  TestBed.configureTestingModule({
    imports: [JobActivityPanel],
    providers: [
      provideRouter([{ path: '**', component: TestRoute }]),
      {
        provide: AuthStore,
        useValue: {
          session: signal({
            identity: {
              id: maya,
              displayName: 'Maya Chen',
              permissionVersion: 1,
              permissions: [],
              grants: grants.map((action) => ({
                action,
                scope: { kind: 'platform' },
              })),
              assetCoverage: grants.map((action) => ({
                action,
                coverage: 'all' as const,
              })),
              preferences: { theme: 'light', navigationCollapsed: false },
            },
            csrfToken: 'a'.repeat(64),
            expiresAt: '2026-10-20T12:00:00.000Z',
          }),
          metadata: signal({ phase: 3 }),
        },
      },
      { provide: JobActivityStore, useValue: store },
    ],
  });
  return { store, summary };
}

async function render() {
  const fixture = TestBed.createComponent(JobActivityPanel);
  fixture.detectChanges();
  await fixture.whenStable();
  return fixture;
}

type Fixture = Awaited<ReturnType<typeof render>>;

const button = (fixture: Fixture) =>
  (fixture.nativeElement as HTMLElement).querySelector(
    'button[aria-haspopup="dialog"]',
  ) as HTMLButtonElement | null;

const dialog = (fixture: Fixture) =>
  (fixture.nativeElement as HTMLElement).querySelector('[role="dialog"]');

async function open(fixture: Fixture) {
  button(fixture)?.click();
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
}

it('shows no button without jobs:read or devices:read', async () => {
  configure({ grants: ['schools:read'] });
  const fixture = await render();
  expect(button(fixture)).toBeNull();
});

it('shows the bell alone when no job runs', async () => {
  configure({ summary: activity() });
  const fixture = await render();
  expect(button(fixture)?.getAttribute('aria-label')).toBe(
    'Activity: no jobs running',
  );
  expect(
    (fixture.nativeElement as HTMLElement).querySelector('.ring'),
  ).toBeNull();
  expect(
    (fixture.nativeElement as HTMLElement).querySelector('.badge'),
  ).toBeNull();
  expect(
    (fixture.nativeElement as HTMLElement).querySelector('.attention-dot'),
  ).toBeNull();
});

it('shows the ring and the running count from running.count', async () => {
  configure({
    summary: activity({ running: { count: 2, jobs: [job()] } }),
  });
  const fixture = await render();
  expect(button(fixture)?.getAttribute('aria-label')).toBe(
    'Activity: 2 jobs running',
  );
  expect(
    (fixture.nativeElement as HTMLElement).querySelector('.ring'),
  ).not.toBeNull();
  expect(
    (fixture.nativeElement as HTMLElement).querySelector('.badge')?.textContent,
  ).toBe('2');
});

it('shows the amber dot when activity needs attention', async () => {
  configure({
    summary: activity({
      recent: {
        count: 1,
        jobs: [job({ displayId: 'UPD-006', status: 'failed' })],
        nextExpiryAt: null,
      },
      attention: true,
    }),
  });
  const fixture = await render();
  expect(button(fixture)?.getAttribute('aria-label')).toBe(
    'Activity: no jobs running, needs attention',
  );
  expect(
    (fixture.nativeElement as HTMLElement).querySelector('.attention-dot'),
  ).not.toBeNull();
});

it('shows the ring, the badge, and the dot together', async () => {
  configure({
    summary: activity({
      running: { count: 1, jobs: [job()] },
      attention: true,
    }),
  });
  const fixture = await render();
  expect(button(fixture)?.getAttribute('aria-label')).toBe(
    'Activity: 1 job running, needs attention',
  );
  const element = fixture.nativeElement as HTMLElement;
  expect(element.querySelector('.ring')).not.toBeNull();
  expect(element.querySelector('.badge')?.textContent).toBe('1');
  expect(element.querySelector('.attention-dot')).not.toBeNull();
});

it('opens the dialog, marks the activity seen, and lists the sections', async () => {
  const { store } = configure({
    live: true,
    summary: activity({
      running: { count: 2, jobs: [job()] },
      waiting: {
        count: 1,
        jobs: [
          job({
            jobId: '1f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
            displayId: 'UPD-013',
            status: 'queued',
            scope: { kind: 'devices', deviceCount: 24 },
            startedAt: null,
            progress: {
              total: 24,
              succeeded: 0,
              failed: 0,
              unknown: 0,
              skipped: 0,
              expired: 0,
              cancelled: 0,
              pending: 24,
            },
            cancelRequest: null,
          }),
        ],
      },
      recent: {
        count: 1,
        jobs: [
          job({
            jobId: '2f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
            displayId: 'UPD-003',
            status: 'completed-with-errors',
            finishedAt: '2026-10-19T11:58:00.000Z',
            startedAt: '2026-10-19T11:50:00.000Z',
            progress: {
              total: 6,
              succeeded: 5,
              failed: 1,
              unknown: 0,
              skipped: 0,
              expired: 0,
              cancelled: 0,
              pending: 0,
            },
            cancelRequest: null,
          }),
        ],
        nextExpiryAt: null,
      },
    }),
  });
  const fixture = await render();
  await open(fixture);

  const panel = dialog(fixture);
  expect(panel?.getAttribute('aria-labelledby')).toBe('activity-title');
  expect(panel?.textContent).toContain('District activity');
  expect(panel?.textContent).toContain('Running · 2');
  expect(panel?.textContent).toContain('Waiting · 1');
  expect(panel?.textContent).toContain('Recent · 1 · last 24 hours');
  expect(panel?.textContent).toContain('UPD-014 · Update device annotations');
  expect(panel?.textContent).toContain('36 of 48 complete · Maya Chen');
  expect(panel?.textContent).toContain(
    'Queued — Will start automatically as soon as resources free up.',
  );
  expect(panel?.textContent).toContain(
    'Completed with errors · 5 succeeded · 1 failed',
  );
  expect(panel?.textContent).not.toContain('Starts at');
  expect(panel?.querySelector('.bar.indeterminate')).toBeNull();
  expect(panel?.textContent).toContain('Updated live');
  expect(store.seen).toHaveBeenCalledTimes(1);
  expect(panel).toBe(document.activeElement);
});

it('names a command job and a status job', async () => {
  configure({
    summary: activity({
      running: {
        count: 1,
        jobs: [
          job({
            displayId: 'CMD-001',
            action: 'reboot-devices',
            status: 'awaiting-devices',
            scope: { kind: 'devices', deviceCount: 6 },
            progress: {
              total: 6,
              succeeded: 1,
              failed: 1,
              unknown: 1,
              skipped: 0,
              expired: 1,
              cancelled: 0,
              pending: 2,
            },
            cancelRequest: null,
          }),
        ],
      },
      recent: {
        count: 1,
        jobs: [
          job({
            jobId: '1f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
            displayId: 'STS-002',
            action: 'disable-devices',
            status: 'completed',
            scope: { kind: 'devices', deviceCount: 6 },
            finishedAt: '2026-10-19T11:58:00.000Z',
            progress: {
              total: 6,
              succeeded: 6,
              failed: 0,
              unknown: 0,
              skipped: 0,
              expired: 0,
              cancelled: 0,
              pending: 0,
            },
            cancelRequest: null,
          }),
        ],
        nextExpiryAt: null,
      },
    }),
  });
  const fixture = await render();
  await open(fixture);

  const panel = dialog(fixture);
  expect(panel?.textContent).toContain('CMD-001 · Reboot devices');
  expect(panel?.textContent).toContain('STS-002 · Disable devices');
  expect(panel?.textContent).toContain('1 of 6 complete · Maya Chen');
});

it('opens the running job and the Jobs page from the panel', async () => {
  configure({ summary: activity({ running: { count: 1, jobs: [job()] } }) });
  const fixture = await render();
  await open(fixture);

  const row = dialog(fixture)?.querySelector('a.row');
  expect(row?.getAttribute('href')).toBe('/jobs/UPD-014');
  expect(
    dialog(fixture)?.querySelector('.panel-foot a')?.getAttribute('href'),
  ).toBe('/jobs');
  expect(dialog(fixture)?.querySelector('a[href="/account"]')).toBeNull();
});

it('sends only the requester own export and import rows to the dialog', async () => {
  const other = {
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    displayName: 'Other Admin',
  };
  const finished = {
    status: 'completed' as const,
    finishedAt: '2026-10-19T11:58:00.000Z',
  };
  configure({
    summary: activity({
      recent: {
        count: 4,
        jobs: [
          job({
            displayId: 'EXP-001',
            action: 'export-devices',
            ...finished,
            exportSummary: { purpose: 'edit' },
          }),
          job({
            displayId: 'EXP-002',
            action: 'export-devices',
            requestedBy: other,
            ...finished,
            exportSummary: { purpose: 'edit' },
          }),
          job({
            displayId: 'IMP-001',
            action: 'validate-device-import',
            ...finished,
            scope: { kind: 'rows', deviceCount: 12 },
          }),
          job({
            displayId: 'IMP-002',
            action: 'validate-device-import',
            requestedBy: other,
            ...finished,
            scope: { kind: 'rows', deviceCount: 12 },
          }),
        ],
        nextExpiryAt: null,
      },
    }),
  });
  const fixture = await render();
  await open(fixture);

  const hrefs = [...(dialog(fixture)?.querySelectorAll('a.row') ?? [])].map(
    (row) => row.getAttribute('href'),
  );
  expect(hrefs).toEqual([
    '/devices?job=EXP-001',
    '/jobs/EXP-002',
    '/devices?job=IMP-001',
    '/jobs/IMP-002',
  ]);
});

it('sends the requester user export to Users only with User Read and keeps device and other rows on Jobs', async () => {
  const other = {
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    displayName: 'Other Admin',
  };
  const finished = {
    status: 'completed' as const,
    finishedAt: '2026-10-19T11:58:00.000Z',
  };
  configure({
    grants: ['jobs:read', 'users:read'],
    summary: activity({
      recent: {
        count: 5,
        jobs: [
          job({
            displayId: 'EXP-001',
            action: 'export-devices',
            ...finished,
            exportSummary: { purpose: 'edit' },
          }),
          // The requester pair holds the purpose fixed; the other person's row stays on Jobs.
          job({
            displayId: 'EXP-003',
            action: 'export-users',
            entityType: 'user',
            scope: { kind: 'rows', deviceCount: 48 },
            ...finished,
            exportSummary: { purpose: 'edit' },
          }),
          job({
            displayId: 'EXP-004',
            action: 'export-users',
            entityType: 'user',
            scope: { kind: 'rows', deviceCount: 48 },
            requestedBy: other,
            ...finished,
            exportSummary: { purpose: 'edit' },
          }),
          job({
            displayId: 'EXP-005',
            action: 'export-users',
            entityType: 'user',
            scope: { kind: 'rows', deviceCount: 48 },
            ...finished,
            exportSummary: { purpose: 'report' },
          }),
          job({
            displayId: 'EXP-006',
            action: 'export-users',
            entityType: 'user',
            scope: { kind: 'rows', deviceCount: 48 },
            requestedBy: other,
            ...finished,
            exportSummary: { purpose: 'report' },
          }),
        ],
        nextExpiryAt: null,
      },
    }),
  });
  const fixture = await render();
  await open(fixture);
  const hrefs = [...(dialog(fixture)?.querySelectorAll('a.row') ?? [])].map(
    (row) => row.getAttribute('href'),
  );
  expect(hrefs).toEqual([
    '/devices?job=EXP-001',
    '/users?job=EXP-003',
    '/jobs/EXP-004',
    '/users?job=EXP-005',
    '/jobs/EXP-006',
  ]);
});

it('keeps the requester user export on Jobs without User Read coverage', async () => {
  configure({
    grants: ['jobs:read'],
    summary: activity({
      recent: {
        count: 1,
        jobs: [
          job({
            displayId: 'EXP-005',
            action: 'export-users',
            entityType: 'user',
            scope: { kind: 'rows', deviceCount: 4 },
            status: 'completed',
            finishedAt: '2026-10-19T11:58:00.000Z',
            exportSummary: { purpose: 'report' },
          }),
        ],
        nextExpiryAt: null,
      },
    }),
  });
  const fixture = await render();
  await open(fixture);
  const href = dialog(fixture)?.querySelector('a.row')?.getAttribute('href');
  expect(href).toBe('/jobs/EXP-005');
});

it('sends the requester user import validation to Users with User Read and keeps apply and other rows on Jobs (guard 23)', async () => {
  const other = {
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    displayName: 'Other Admin',
  };
  const finished = {
    status: 'completed' as const,
    finishedAt: '2026-10-19T11:58:00.000Z',
  };
  const row = (
    displayId: string,
    action: JobSummary['action'],
    requestedBy = { id: maya, displayName: 'Maya Chen' },
  ) =>
    job({
      displayId,
      action,
      entityType: 'user',
      scope: { kind: 'rows', deviceCount: 3 },
      requestedBy,
      ...finished,
      exportSummary: null,
      importSummary: {
        mode: 'sync-changes',
        planState: 'open',
        proposed: 1,
        rejected: 0,
        refusal: null,
      },
    });
  configure({
    grants: ['jobs:read', 'users:read'],
    summary: activity({
      recent: {
        count: 4,
        jobs: [
          row('IMP-001', 'validate-user-import'),
          row('IMP-002', 'validate-user-import', other),
          row('CHG-001', 'apply-user-import'),
          row('IMP-003', 'validate-user-import', other),
        ],
        nextExpiryAt: null,
      },
    }),
  });
  const fixture = await render();
  await open(fixture);
  const hrefs = [...(dialog(fixture)?.querySelectorAll('a.row') ?? [])].map(
    (entry) => entry.getAttribute('href'),
  );
  expect(hrefs).toEqual([
    '/users?job=IMP-001',
    '/jobs/IMP-002',
    '/jobs/CHG-001',
    '/jobs/IMP-003',
  ]);
});

it('keeps the requester user import validation on Jobs without User Read coverage (guard 23)', async () => {
  configure({
    grants: ['jobs:read'],
    summary: activity({
      recent: {
        count: 1,
        jobs: [
          job({
            displayId: 'IMP-001',
            action: 'validate-user-import',
            entityType: 'user',
            scope: { kind: 'rows', deviceCount: 3 },
            status: 'completed',
            finishedAt: '2026-10-19T11:58:00.000Z',
          }),
        ],
        nextExpiryAt: null,
      },
    }),
  });
  const fixture = await render();
  await open(fixture);
  expect(dialog(fixture)?.querySelector('a.row')?.getAttribute('href')).toBe(
    '/jobs/IMP-001',
  );
});

it('shows a job that only skipped its items as a neutral row, beside a failed job', async () => {
  const none = {
    total: 3,
    succeeded: 0,
    failed: 0,
    unknown: 0,
    skipped: 0,
    expired: 0,
    cancelled: 0,
    pending: 0,
  };
  const finishedAt = '2026-10-19T11:58:00.000Z';
  configure({
    summary: activity({
      recent: {
        count: 2,
        jobs: [
          job({
            jobId: '1f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
            displayId: 'UPD-015',
            status: 'failed',
            finishedAt,
            progress: { ...none, skipped: 3 },
          }),
          job({
            jobId: '2f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
            displayId: 'UPD-016',
            status: 'failed',
            finishedAt,
            progress: { ...none, failed: 1, skipped: 2 },
          }),
        ],
        nextExpiryAt: null,
      },
    }),
  });
  const fixture = await render();
  await open(fixture);

  const tones = (element: Element | null) =>
    [...(element?.classList ?? [])].filter((name) => name.startsWith('tone-'));
  const rows = [...(dialog(fixture)?.querySelectorAll('a.row') ?? [])].map(
    (row) => {
      const icon = row.querySelector('mat-icon');
      const line = row.querySelector('.row-sub');
      return {
        icon: icon?.textContent?.trim(),
        line: line?.textContent?.trim(),
        tones: [...tones(icon), ...tones(line)],
        namesFailed: row.textContent?.includes('Failed'),
      };
    },
  );
  expect(rows).toEqual([
    {
      icon: 'info',
      line: '0 succeeded · 3 skipped',
      tones: ['tone-neutral', 'tone-neutral'],
      namesFailed: false,
    },
    {
      icon: 'error',
      line: 'Failed · 0 succeeded · 1 failed · 2 skipped',
      tones: ['tone-error', 'tone-error'],
      namesFailed: true,
    },
  ]);
});

it('shows the read count and an indeterminate bar for a job without a total', async () => {
  configure({
    summary: activity({
      running: {
        count: 1,
        jobs: [
          job({
            action: 'refresh-inventory',
            displayId: 'REF-031',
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
            cancelRequest: null,
          }),
        ],
      },
    }),
  });
  const fixture = await render();
  await open(fixture);
  expect(dialog(fixture)?.textContent).toContain('3,200 devices read');
  expect(dialog(fixture)?.querySelector('.bar.indeterminate')).not.toBeNull();
});

it('shows one sentence when all three sections are empty', async () => {
  configure({ summary: activity() });
  const fixture = await render();
  await open(fixture);
  expect(dialog(fixture)?.textContent).toContain(
    'No jobs are running or waiting. No job finished in the last 24 hours.',
  );
  expect(dialog(fixture)?.querySelector('.section')).toBeNull();
});

it('shows the paused sentence when the stream is closed', async () => {
  configure({ summary: activity(), live: false });
  const fixture = await render();
  await open(fixture);
  expect(dialog(fixture)?.textContent).toContain(
    'Updates pause while the connection is down',
  );
  expect(dialog(fixture)?.textContent).not.toContain('Updated live');
});

it('shows the true section counts with capped rows and keeps View all jobs', async () => {
  const rows = (prefix: string, count: number, status: JobSummary['status']) =>
    Array.from({ length: count }, (_, index) =>
      job({
        jobId: `00000000-0000-4000-8000-${prefix === 'RUN' ? '1' : prefix === 'WAI' ? '2' : '3'}${String(index).padStart(11, '0')}`,
        displayId: `${prefix}-${String(100 + index)}`,
        status,
      }),
    );
  configure({
    summary: activity({
      running: { count: 60, jobs: rows('RUN', 50, 'running') },
      waiting: { count: 70, jobs: rows('WAI', 50, 'queued') },
      recent: {
        count: 12,
        jobs: rows('REC', 10, 'completed'),
        nextExpiryAt: null,
      },
    }),
  });
  const fixture = await render();
  await open(fixture);

  const panel = dialog(fixture) as HTMLElement;
  expect(panel.textContent).toContain('Running · 60');
  expect(panel.textContent).toContain('Waiting · 70');
  expect(panel.textContent).toContain('Recent · 12 · last 24 hours');
  const sections = Array.from(panel.querySelectorAll('section.section'));
  expect(
    sections.map((section) => section.querySelectorAll('a.row').length),
  ).toEqual([50, 50, 10]);
  expect(panel.textContent).toContain('View all jobs');
  expect(panel.querySelector('.panel-foot a')?.getAttribute('href')).toBe(
    '/jobs',
  );
});

it('closes on Escape and returns focus to the button', async () => {
  configure({ summary: activity() });
  const fixture = await render();
  await open(fixture);
  expect(dialog(fixture)).not.toBeNull();

  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  fixture.detectChanges();
  expect(dialog(fixture)).toBeNull();
  expect(document.activeElement).toBe(button(fixture));
});

it('toggles closed with the button', async () => {
  configure({ summary: activity() });
  const fixture = await render();
  await open(fixture);
  button(fixture)?.click();
  fixture.detectChanges();
  expect(dialog(fixture)).toBeNull();
});

it('shifts the panel left when the button leaves less room than its width', async () => {
  configure({ summary: activity() });
  const fixture = await render();
  await open(fixture);
  const panel = dialog(fixture) as HTMLElement;
  const trigger = button(fixture) as HTMLButtonElement;
  // The reviewer measured this right edge at a 600 px viewport.
  vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
    right: 344.5,
  } as DOMRect);
  vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue({
    width: 420,
  } as DOMRect);

  window.dispatchEvent(new Event('resize'));
  // 344.5 + 84 - 420 = 8.5, so the left edge stays past the 8 px margin.
  expect(panel.style.getPropertyValue('--shift')).toBe('-84px');

  vi.mocked(trigger.getBoundingClientRect).mockReturnValue({
    right: 1184,
  } as DOMRect);
  window.dispatchEvent(new Event('resize'));
  expect(panel.style.getPropertyValue('--shift')).toBe('0px');
});

it('removes the Recent section when its count reaches zero', async () => {
  const { summary } = configure({
    summary: activity({
      recent: {
        count: 1,
        jobs: [
          job({
            status: 'completed',
            finishedAt: '2026-10-19T11:58:00.000Z',
          }),
        ],
        nextExpiryAt: null,
      },
    }),
  });
  const fixture = await render();
  await open(fixture);
  expect(dialog(fixture)?.textContent).toContain('Recent · 1 · last 24 hours');

  summary.set(activity());
  fixture.detectChanges();
  expect(dialog(fixture)?.textContent).not.toContain('Recent ·');
  expect(dialog(fixture)?.querySelector('a.row')).toBeNull();
});

it('closes on an outside click without returning focus', async () => {
  configure({ summary: activity() });
  const fixture = await render();
  await open(fixture);
  const outside = document.createElement('button');
  document.body.append(outside);
  outside.focus();
  outside.click();
  fixture.detectChanges();
  expect(dialog(fixture)).toBeNull();
  expect(document.activeElement).toBe(outside);
  outside.remove();
});

it('shows the loading sentence until the first read answers', async () => {
  configure();
  const fixture = await render();
  await open(fixture);
  expect(dialog(fixture)?.textContent).toContain('Loading job activity');
});

it('shows the error sentence when the summary is unavailable', async () => {
  configure({ error: 'Activity is unavailable.' });
  const fixture = await render();
  expect(button(fixture)?.getAttribute('aria-label')).toBe(
    'Activity: unavailable',
  );
  await open(fixture);
  const alert = dialog(fixture)?.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain('Activity is unavailable.');
});

/** One event stream of the real activity store. */
class FakeSource {
  readyState = 0;
  readonly listeners = new Map<string, ((event: Event) => void)[]>();

  addEventListener(name: string, listener: (event: Event) => void): void {
    const listeners = this.listeners.get(name) ?? [];
    listeners.push(listener);
    this.listeners.set(name, listeners);
  }

  close(): void {
    this.readyState = 2;
  }

  emit(name: string, event: Event = new Event(name)): void {
    for (const listener of this.listeners.get(name) ?? []) listener(event);
  }
}

const flushPromises = async () => {
  for (let index = 0; index < 10; index++) await Promise.resolve();
};

afterEach(() => {
  vi.useRealTimers();
});

it('removes a Recent row from the open panel at its 24-hour expiry', async () => {
  vi.useFakeTimers();
  const observedAt = '2026-10-19T12:00:00.000Z';
  const nextExpiryAt = '2026-10-20T11:30:30.000Z';
  let expired = false;
  const request = vi.fn(async (path: string) => {
    // A failed seen request changes no summary, so only the expiry timer rereads.
    if (path === '/api/jobs/activity/seen')
      return new Response(null, { status: 500 });
    return Response.json(
      expired
        ? activity({ observedAt: nextExpiryAt })
        : activity({
            observedAt,
            recent: {
              count: 1,
              jobs: [
                job({
                  displayId: 'UPD-012',
                  status: 'completed',
                  finishedAt: '2026-10-19T11:30:30.000Z',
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
                }),
              ],
              nextExpiryAt,
            },
          }),
    );
  });
  TestBed.configureTestingModule({
    imports: [JobActivityPanel],
    providers: [
      provideRouter([{ path: '**', component: TestRoute }]),
      {
        provide: AuthStore,
        useValue: {
          session: signal({
            identity: {
              id: maya,
              displayName: 'Maya Chen',
              permissionVersion: 1,
              permissions: [],
              grants: [{ action: 'jobs:read', scope: { kind: 'platform' } }],
              assetCoverage: [
                { action: 'jobs:read', coverage: 'all' as const },
              ],
              preferences: { theme: 'light', navigationCollapsed: false },
            },
            csrfToken: 'a'.repeat(64),
            expiresAt: '2026-10-20T12:00:00.000Z',
          }),
          metadata: signal({ phase: 3 }),
          request,
        },
      },
    ],
  });
  const store = TestBed.inject(JobActivityStore);
  store.eventSource = () => new FakeSource() as unknown as JobEventSource;
  const fixture = TestBed.createComponent(JobActivityPanel);
  TestBed.tick();
  fixture.detectChanges();
  await flushPromises();
  expect(store.summary()?.recent.count).toBe(1);

  button(fixture)?.click();
  fixture.detectChanges();
  expect(dialog(fixture)?.textContent).toContain('Recent · 1 · last 24 hours');
  expect(
    dialog(fixture)?.querySelector('a.row[href="/jobs/UPD-012"]'),
  ).not.toBeNull();

  const delay = Date.parse(nextExpiryAt) - Date.parse(observedAt);
  await vi.advanceTimersByTimeAsync(delay - 1);
  await flushPromises();
  fixture.detectChanges();
  expect(
    dialog(fixture)?.querySelector('a.row[href="/jobs/UPD-012"]'),
  ).not.toBeNull();

  expired = true;
  await vi.advanceTimersByTimeAsync(1);
  await flushPromises();
  fixture.detectChanges();
  expect(store.summary()?.recent.count).toBe(0);
  expect(dialog(fixture)?.textContent).not.toContain('Recent ·');
  expect(dialog(fixture)?.querySelector('a.row')).toBeNull();
});
