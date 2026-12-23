import { computed, signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import type {
  JobExecution,
  JobSchedule,
  JobScheduleBody,
  JobTarget,
} from '@campus/application-contracts';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuthStore } from '../auth.store';
import { ScheduleDetailPage } from './schedule-detail';
import { ScheduleDetailStore } from './schedule-detail.store';
import { ScheduleForm } from './schedule-form';
import { TimeZoneStore } from './time-zone.store';

const dana = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  displayName: 'Dana Whitfield',
};
const priya = {
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  displayName: 'Priya Nair',
};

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
  canManage: true,
  lastRun: {
    number: 2,
    status: 'completed-with-errors',
    createdAt: '2026-12-11T11:00:00.000Z',
    startedAt: '2026-12-11T11:00:00.000Z',
    finishedAt: '2026-12-11T11:09:00.000Z',
  },
  ...overrides,
});

const execution = (number: number): JobExecution => ({
  number,
  trigger: 'schedule',
  status: number === 2 ? 'completed-with-errors' : 'completed',
  progress: {
    total: 42,
    succeeded: number === 2 ? 40 : 42,
    failed: number === 2 ? 2 : 0,
    unknown: 0,
    skipped: 0,
    expired: 0,
    cancelled: 0,
    pending: 0,
  },
  failure: null,
  createdAt: `2026-12-${number === 2 ? '11' : '01'}T11:00:00.000Z`,
  startedAt: `2026-12-${number === 2 ? '11' : '01'}T11:00:00.000Z`,
  finishedAt: `2026-12-${number === 2 ? '11' : '01'}T11:08:00.000Z`,
});

const target = (index: number): JobTarget => ({
  deviceId: `device-${index}`,
  serialNumber: index === 5 ? null : `FX2A7KQ${index}`,
  orgUnitPath: index === 5 ? null : '/Students/Grade 4/Cart 3',
});

function session(
  id: string,
  grants: { action: string; scope?: { kind: string } }[] = [
    { action: 'jobs:read', scope: { kind: 'district' } },
  ],
) {
  return {
    identity: {
      id,
      displayName: id === dana.id ? 'Dana Whitfield' : 'Priya Nair',
      grants,
      assetCoverage: [],
    },
    csrfToken: 'a'.repeat(64),
  };
}

function setup(
  options: {
    schedule?: JobSchedule | null;
    runs?: JobExecution[];
    runsMatching?: number;
    runsLoading?: boolean;
    runsError?: string;
    targets?: JobTarget[];
    targetsMatching?: number;
    targetsLoading?: boolean;
    targetsError?: string;
    targetsHasPrevious?: boolean;
    targetsHasNext?: boolean;
    loading?: boolean;
    loaded?: boolean;
    reading?: boolean;
    offline?: boolean;
    stale?: boolean;
    error?: string;
    missing?: boolean;
    busy?: boolean;
    viewer?: ReturnType<typeof session>;
  } = {},
) {
  const current =
    options.schedule === undefined ? schedule() : options.schedule;
  const scheduleSignal = signal<JobSchedule | null>(current);
  const observedAt = signal(new Date('2026-12-17T15:00:00.000Z'));
  const runs = signal<readonly JobExecution[]>(
    options.runs ?? [execution(2), execution(1)],
  );
  const targets = signal<readonly JobTarget[]>(
    options.targets ?? [1, 2, 3, 4, 5].map(target),
  );
  const targetShownIndex = signal(0);
  const store = {
    displayId: signal('SCH-004'),
    schedule: scheduleSignal,
    loading: signal(options.loading ?? false),
    loaded: signal(options.loaded ?? current !== null),
    reading: signal(options.reading ?? false),
    refreshing: signal(false),
    offline: signal(options.offline ?? false),
    stale: signal(options.stale ?? false),
    error: signal(options.error ?? ''),
    missing: signal(options.missing ?? false),
    observedAt,
    runs,
    runsMatching: signal(options.runsMatching ?? 2),
    runsLoading: signal(options.runsLoading ?? false),
    runsError: signal(options.runsError ?? ''),
    targets,
    targetsMatching: signal(options.targetsMatching ?? 42),
    targetsLoading: signal(options.targetsLoading ?? false),
    targetsError: signal(options.targetsError ?? ''),
    targetShownIndex,
    targetsHasPrevious: computed(() => options.targetsHasPrevious ?? false),
    targetsHasNext: computed(() => options.targetsHasNext ?? true),
    busy: signal(options.busy ?? false),
    init: vi.fn().mockResolvedValue(undefined),
    leave: vi.fn(),
    refresh: vi.fn().mockResolvedValue(undefined),
    toggle: vi.fn().mockResolvedValue({ status: 'confirmed' }),
    change: vi.fn().mockResolvedValue({ status: 'confirmed' }),
    remove: vi.fn().mockResolvedValue({ status: 'confirmed' }),
    nextTargets: vi.fn(),
    previousTargets: vi.fn(),
    reloadTargets: vi.fn().mockResolvedValue(undefined),
    reloadRuns: vi.fn().mockResolvedValue(undefined),
  };
  const authSession = signal(options.viewer ?? session(dana.id));
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: ScheduleDetailStore, useValue: store },
      {
        provide: TimeZoneStore,
        useValue: {
          defaultZone: signal('America/New_York'),
          browserZone: () => 'America/New_York',
          ensureLoaded: vi.fn(async () => undefined),
        },
      },
      {
        provide: AuthStore,
        useValue: {
          metadata: signal({ phase: 3 }),
          session: authSession,
        },
      },
    ],
  });
  const fixture = TestBed.createComponent(ScheduleDetailPage);
  fixture.componentRef.setInput('scheduleDisplayId', 'SCH-004');
  settle(fixture);
  return {
    fixture,
    store,
    element: () => fixture.nativeElement as HTMLElement,
  };
}

function settle(fixture: ComponentFixture<ScheduleDetailPage>) {
  fixture.detectChanges();
  TestBed.tick();
  fixture.detectChanges();
}

function button(root: HTMLElement, name: string): HTMLButtonElement | null {
  return (
    [...root.querySelectorAll('button')].find((candidate) => {
      const label = candidate.textContent?.replace(/\s+/g, ' ').trim() ?? '';
      return label === name || label.endsWith(` ${name}`);
    }) ?? null
  );
}

beforeAll(() => {
  if (!Element.prototype.scrollIntoView)
    Element.prototype.scrollIntoView = () => undefined;
});

afterEach(() => {
  document.querySelectorAll('.cdk-overlay-container').forEach((node) => {
    node.innerHTML = '';
  });
  TestBed.resetTestingModule();
});

describe('ScheduleDetailPage', () => {
  it('renders the approved schedule page composition', () => {
    const { element, store } = setup();
    const host = element();
    expect(host.querySelector('h1')?.textContent?.trim()).toBe(
      'Schedule SCH-004',
    );
    expect(host.querySelector('.subtitle')?.textContent?.trim()).toBe(
      'Reboot devices · 42 devices',
    );
    expect(host.querySelector('#schedule-back')?.getAttribute('href')).toBe(
      '/jobs?view=schedules',
    );
    expect(button(host, 'Pause schedule')).not.toBeNull();
    expect(button(host, 'Edit schedule')).not.toBeNull();
    expect(button(host, 'Delete schedule')).not.toBeNull();
    expect(
      host.querySelector('#schedule-summary-title')?.textContent?.trim(),
    ).toBe('Every other Friday at 6:00 AM Eastern Time, starting Nov 27, 2026');
    expect(host.querySelector('.identity-meta')?.textContent?.trim()).toBe(
      'Created by Dana Whitfield, Nov 20, 2026 · No end date · Runs as Dana Whitfield',
    );
    expect(host.textContent).toContain('Fri, Dec 25, 2026 · 6:00 AM');
    expect(host.textContent).toContain('Fri, Jan 8, 2027 · 6:00 AM');
    expect(host.textContent).toContain('Fri, Jan 22, 2027 · 6:00 AM');
    expect(host.textContent).toContain(
      'Each run checks these devices and the permissions of Dana Whitfield again before it starts.',
    );
    expect(host.querySelectorAll('.targets-table tbody tr')).toHaveLength(5);
    expect(host.textContent).toContain('FX2A7KQ1');
    expect(host.querySelector('.range')?.textContent?.trim()).toBe('1–5 of 42');
    const runRows = [...host.querySelectorAll('.runs-table tbody tr')];
    expect(runRows).toHaveLength(2);
    expect(runRows[0].textContent?.replace(/\s+/g, ' ')).toContain('Run 2');
    expect(runRows[0].textContent?.replace(/\s+/g, ' ')).toContain(
      'CMD-118 · Reboot devices',
    );
    expect(runRows[0].textContent?.replace(/\s+/g, ' ')).toContain(
      '40 of 42 complete',
    );
    expect(runRows[0].textContent?.replace(/\s+/g, ' ')).toContain(
      'Dec 11, 6:00 AM',
    );
    expect(host.querySelector('.footer-count')?.textContent?.trim()).toBe(
      '2 runs',
    );
    expect(store.init).toHaveBeenCalledWith('SCH-004');
    expect(store.leave).not.toHaveBeenCalled();
  });

  it('shows the manage note and no controls when canManage is false', () => {
    const { element } = setup({
      schedule: schedule({ canManage: false }),
      viewer: session(dana.id),
    });
    const host = element();
    expect(host.textContent).toContain(
      'Only the creator, a platform administrator, or a person with Manage jobs can change this schedule.',
    );
    expect(button(host, 'Pause schedule')).toBeNull();
    expect(button(host, 'Edit schedule')).toBeNull();
    expect(button(host, 'Delete schedule')).toBeNull();
  });

  it('shows every control from canManage true without a grant and hides them from grants when false', () => {
    TestBed.resetTestingModule();
    const allowed = setup({
      viewer: session(priya.id, []),
      schedule: schedule({ canManage: true }),
    });
    for (const name of ['Pause schedule', 'Edit schedule', 'Delete schedule']) {
      expect(button(allowed.element(), name)).not.toBeNull();
    }
    expect(allowed.element().textContent).not.toContain(
      'Only the creator, a platform administrator, or a person with Manage jobs can change this schedule.',
    );
    TestBed.resetTestingModule();

    for (const grants of [
      [{ action: 'platform-users:manage', scope: { kind: 'platform' } }],
      [{ action: 'jobs:manage', scope: { kind: 'district' } }],
    ]) {
      const denied = setup({
        viewer: session(priya.id, grants),
        schedule: schedule({ canManage: false }),
      });
      for (const name of [
        'Pause schedule',
        'Resume schedule',
        'Edit schedule',
        'Delete schedule',
      ]) {
        expect(button(denied.element(), name)).toBeNull();
      }
      expect(denied.element().textContent).toContain(
        'Only the creator, a platform administrator, or a person with Manage jobs can change this schedule.',
      );
      TestBed.resetTestingModule();
    }
  });

  it('shows no Delete control on a system schedule', () => {
    const { element } = setup({
      schedule: schedule({
        system: true,
        job: {
          displayId: 'REF-231',
          action: 'refresh-inventory',
          entityType: 'device',
          targetCount: null,
        },
      }),
      viewer: session(priya.id, []),
      targets: [],
      targetsMatching: 0,
      targetsHasNext: false,
    });
    const host = element();
    expect(button(host, 'Pause schedule')).not.toBeNull();
    expect(button(host, 'Edit schedule')).not.toBeNull();
    expect(button(host, 'Delete schedule')).toBeNull();
    expect(host.textContent).toContain('Every device in Google');
    expect(host.querySelector('.targets-table')).toBeNull();
  });

  it('hides Pause on an ended schedule and shows Resume on a paused one', () => {
    const ended = setup({
      schedule: schedule({
        status: 'ended',
        enabled: false,
        nextRunAt: null,
        endDate: '2026-11-30',
        lastRun: null,
      }),
    });
    expect(button(ended.element(), 'Pause schedule')).toBeNull();
    expect(button(ended.element(), 'Edit schedule')).not.toBeNull();
    expect(button(ended.element(), 'Delete schedule')).not.toBeNull();
    expect(ended.element().textContent).toContain('No more runs.');
    TestBed.resetTestingModule();

    const paused = setup({
      schedule: schedule({ status: 'paused', enabled: false, nextRunAt: null }),
    });
    expect(button(paused.element(), 'Resume schedule')).not.toBeNull();
    expect(button(paused.element(), 'Pause schedule')).toBeNull();
    expect(paused.element().textContent).toContain('No runs while paused.');
    expect(paused.element().querySelector('.next-runs')).toBeNull();
  });

  it('pauses with no confirmation and shows a refusal without dropping the schedule', async () => {
    const { fixture, store, element } = setup();
    button(element(), 'Pause schedule')?.click();
    await fixture.whenStable();
    settle(fixture);
    expect(store.toggle).toHaveBeenCalledWith(true);
    expect(element().querySelector('app-schedule-delete-dialog')).toBeNull();

    store.toggle.mockResolvedValueOnce({
      status: 'error',
      message: 'You can no longer change this schedule.',
    });
    button(element(), 'Pause schedule')?.click();
    await fixture.whenStable();
    settle(fixture);
    expect(element().querySelector('[role="alert"]')?.textContent?.trim()).toBe(
      'You can no longer change this schedule.',
    );
    expect(button(element(), 'Pause schedule')).not.toBeNull();
    expect(element().querySelector('h1')?.textContent?.trim()).toBe(
      'Schedule SCH-004',
    );
  });

  it('resumes a paused schedule without a confirmation', async () => {
    const { fixture, store, element } = setup({
      schedule: schedule({ status: 'paused', enabled: false, nextRunAt: null }),
    });
    button(element(), 'Resume schedule')?.click();
    await fixture.whenStable();
    settle(fixture);
    expect(store.toggle).toHaveBeenCalledWith(false);
    expect(element().querySelector('[role="alertdialog"]')).toBeNull();
  });

  it('returns focus to the toggle after Pause or Resume settles and keeps moved focus (UI-09)', async () => {
    const { fixture, store, element } = setup();
    const toggle = () =>
      element().querySelector<HTMLButtonElement>('#schedule-toggle')!;

    let resolvePause!: (value: { status: 'confirmed' }) => void;
    store.toggle.mockReturnValueOnce(
      new Promise((resolve) => {
        resolvePause = resolve;
      }),
    );
    toggle().focus();
    toggle().click();
    // A focused button that turns disabled loses focus to the document body.
    toggle().blur();
    store.busy.set(true);
    settle(fixture);
    expect(document.activeElement).toBe(document.body);
    store.schedule.set(
      schedule({ status: 'paused', enabled: false, nextRunAt: null }),
    );
    resolvePause({ status: 'confirmed' });
    store.busy.set(false);
    await fixture.whenStable();
    settle(fixture);
    expect(toggle().textContent).toContain('Resume schedule');
    expect(document.activeElement).toBe(toggle());

    let resolveResume!: (value: { status: 'confirmed' }) => void;
    store.toggle.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveResume = resolve;
      }),
    );
    toggle().focus();
    toggle().click();
    toggle().blur();
    store.busy.set(true);
    settle(fixture);
    expect(document.activeElement).toBe(document.body);
    store.schedule.set(schedule());
    resolveResume({ status: 'confirmed' });
    store.busy.set(false);
    await fixture.whenStable();
    settle(fixture);
    expect(toggle().textContent).toContain('Pause schedule');
    expect(document.activeElement).toBe(toggle());

    let resolveAgain!: (value: { status: 'confirmed' }) => void;
    store.toggle.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveAgain = resolve;
      }),
    );
    const nextPage = element().querySelector<HTMLButtonElement>(
      'button[aria-label="Next devices page"]',
    )!;
    nextPage.focus();
    toggle().click();
    store.busy.set(true);
    settle(fixture);
    expect(document.activeElement).toBe(nextPage);
    store.schedule.set(
      schedule({ status: 'paused', enabled: false, nextRunAt: null }),
    );
    resolveAgain({ status: 'confirmed' });
    store.busy.set(false);
    await fixture.whenStable();
    settle(fixture);
    expect(document.activeElement).toBe(nextPage);
  });

  it('opens the delete dialog, cancels back to Delete schedule, and confirms to the Schedules tab', async () => {
    const { fixture, store, element } = setup();
    const router = TestBed.inject(Router);
    const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    button(element(), 'Delete schedule')?.focus();
    button(element(), 'Delete schedule')?.click();
    settle(fixture);
    const dialog = element().querySelector<HTMLElement>('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.querySelector('h2')?.textContent?.trim()).toBe(
      'Delete schedule SCH-004?',
    );
    expect(dialog?.textContent?.replace(/\s+/g, ' ')).toContain(
      'Every other Friday at 6:00 AM Eastern Time · Reboot 42 devices.',
    );
    expect(dialog?.textContent?.replace(/\s+/g, ' ')).toContain(
      'Future runs stop. The job CMD-118 and its 2 runs stay on the Jobs page.',
    );
    const confirm = button(dialog!, 'Delete schedule');
    const cancel = button(dialog!, 'Cancel');
    expect(confirm).not.toBeNull();
    expect(cancel).not.toBeNull();
    expect(confirm?.className).toContain('destructive');

    cancel?.click();
    settle(fixture);
    await fixture.whenStable();
    settle(fixture);
    expect(element().querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.activeElement).toBe(button(element(), 'Delete schedule'));

    button(element(), 'Delete schedule')?.click();
    settle(fixture);
    const reopened = element().querySelector<HTMLElement>(
      '[role="alertdialog"]',
    );
    store.remove.mockResolvedValueOnce({
      status: 'error',
      message: 'This schedule cannot be deleted.',
    });
    button(reopened!, 'Delete schedule')?.click();
    await fixture.whenStable();
    settle(fixture);
    expect(store.remove).toHaveBeenCalledTimes(1);
    expect(
      element()
        .querySelector('[role="alertdialog"] [role="alert"]')
        ?.textContent?.trim(),
    ).toBe('This schedule cannot be deleted.');
    expect(element().querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(navigate).not.toHaveBeenCalled();

    store.remove.mockResolvedValueOnce({ status: 'confirmed' });
    const stillOpen = element().querySelector<HTMLElement>(
      '[role="alertdialog"]',
    );
    button(stillOpen!, 'Delete schedule')?.click();
    await fixture.whenStable();
    settle(fixture);
    expect(navigate).toHaveBeenCalledWith(['/jobs'], {
      queryParams: { view: 'schedules' },
      state: { focus: '#schedules-tab' },
    });
    expect(element().querySelector('[role="alertdialog"]')).toBeNull();
  });

  it('edits timing only through the schedule form and returns focus on cancel', async () => {
    const { fixture, store, element } = setup();
    button(element(), 'Edit schedule')?.click();
    settle(fixture);
    const sheet = element().querySelector<HTMLElement>('.bulk-sheet');
    expect(sheet).not.toBeNull();
    expect(sheet?.querySelector('h1')?.textContent?.trim()).toBe(
      'Edit schedule',
    );
    expect(sheet?.textContent).toContain(
      'Change when this schedule runs. To change the devices or the command, delete this schedule and create a new one.',
    );
    expect(sheet?.textContent?.replace(/\s+/g, ' ')).toContain(
      'SCH-004 · Reboot devices · 42 devices',
    );
    expect(button(sheet!, 'Save schedule')?.disabled).toBe(false);

    const form = fixture.debugElement.query(
      (candidate) => candidate.componentInstance instanceof ScheduleForm,
    );
    expect(form).not.toBeNull();
    const body: JobScheduleBody = {
      frequency: 'weekly',
      weekdays: [5],
      weekInterval: 2,
      runTime: '07:00',
      timeZone: 'America/New_York',
      startDate: '2026-11-27',
    };
    form.componentInstance.bodyChange.emit(body);
    settle(fixture);
    expect(button(element(), 'Save schedule')?.disabled).toBe(false);

    store.change.mockResolvedValueOnce({
      status: 'error',
      message: 'The schedule did not save. Check the dates and times.',
    });
    button(element(), 'Save schedule')?.click();
    await fixture.whenStable();
    settle(fixture);
    expect(store.change).toHaveBeenCalledWith(body);
    expect(sheet?.querySelector('.edit-error')?.textContent?.trim()).toBe(
      'The schedule did not save. Check the dates and times.',
    );
    expect(element().querySelector('.bulk-sheet')).not.toBeNull();

    store.change.mockResolvedValueOnce({ status: 'confirmed' });
    button(element(), 'Save schedule')?.click();
    await fixture.whenStable();
    settle(fixture);
    expect(element().querySelector('.bulk-sheet')).toBeNull();
    expect(document.activeElement).toBe(button(element(), 'Edit schedule'));
  });

  it('cancels the edit sheet with Cancel and returns focus to Edit schedule', async () => {
    const { fixture, store, element } = setup();
    button(element(), 'Edit schedule')?.click();
    settle(fixture);
    button(element(), 'Cancel')?.click();
    settle(fixture);
    await fixture.whenStable();
    settle(fixture);
    expect(element().querySelector('.bulk-sheet')).toBeNull();
    expect(store.change).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(button(element(), 'Edit schedule'));
  });

  it('pages the target devices and disables the first page backward control', () => {
    const { fixture, store, element } = setup();
    const previous = element().querySelector<HTMLButtonElement>(
      'button[aria-label="Previous devices page"]',
    );
    const next = element().querySelector<HTMLButtonElement>(
      'button[aria-label="Next devices page"]',
    );
    expect(previous?.disabled).toBe(true);
    expect(next?.disabled).toBe(false);
    next?.click();
    expect(store.nextTargets).toHaveBeenCalledTimes(1);
    expect(element().textContent).toContain('—');
    settle(fixture);
  });

  it('shows target and run loading, empty, and error states with retries', async () => {
    const targetsError = setup({
      targets: [],
      targetsError: 'Devices are unavailable.',
    });
    expect(targetsError.element().textContent).toContain(
      'Devices are unavailable.',
    );
    button(targetsError.element(), 'Retry')?.click();
    expect(targetsError.store.reloadTargets).toHaveBeenCalledTimes(1);
    expect(targetsError.element().querySelector('.targets-table')).toBeNull();
    TestBed.resetTestingModule();

    const loading = setup({
      runs: [],
      runsLoading: true,
      targets: [],
      targetsLoading: true,
      targetsMatching: 0,
    });
    expect(loading.element().textContent).toContain('Loading devices');
    expect(loading.element().textContent).toContain('Loading runs');
    expect(
      loading.element().querySelector('.footer-count')?.textContent?.trim(),
    ).toBe('Loading runs');
    TestBed.resetTestingModule();

    const empty = setup({
      runs: [],
      runsMatching: 0,
      targets: [],
      targetsMatching: 0,
      targetsHasNext: false,
    });
    expect(empty.element().textContent).toContain('No runs yet');
    expect(empty.element().textContent).toContain('No devices in this run.');
    expect(empty.element().querySelector('.range')?.textContent?.trim()).toBe(
      '0 of 0',
    );
    expect(
      empty.element().querySelector('.footer-count')?.textContent?.trim(),
    ).toBe('0 runs');
    TestBed.resetTestingModule();

    const runsError = setup({
      runs: [],
      runsMatching: 0,
      runsError: 'Runs are unavailable.',
    });
    expect(runsError.element().textContent).toContain('Runs are unavailable.');
    const retry = [...runsError.element().querySelectorAll('button')].find(
      (candidate) => candidate.textContent?.trim() === 'Retry',
    );
    retry?.click();
    expect(runsError.store.reloadRuns).toHaveBeenCalledTimes(1);
  });

  it('shows stale and offline banners with the last schedule state', () => {
    const stale = setup({ stale: true });
    expect(stale.element().textContent).toContain('Schedule state is stale');
    const refresh = button(stale.element(), 'Refresh');
    expect(refresh).not.toBeNull();
    refresh?.click();
    expect(stale.store.refresh).toHaveBeenCalledTimes(1);
    expect(stale.element().querySelector('h1')?.textContent?.trim()).toBe(
      'Schedule SCH-004',
    );
    TestBed.resetTestingModule();

    const offline = setup({ offline: true });
    expect(offline.element().textContent).toContain('Offline');
    expect(offline.element().querySelector('h1')?.textContent?.trim()).toBe(
      'Schedule SCH-004',
    );
  });

  it('shows missing, offline, error, and loading states without a schedule', async () => {
    const missing = setup({
      schedule: null,
      missing: true,
      loading: false,
    });
    expect(missing.element().textContent).toContain('Schedule not found');
    expect(missing.element().textContent).toContain(
      'This schedule does not exist or was removed.',
    );
    expect(
      missing
        .element()
        .querySelector('#schedule-missing-back')
        ?.getAttribute('href'),
    ).toBe('/jobs?view=schedules');
    TestBed.resetTestingModule();

    const offline = setup({
      schedule: null,
      offline: true,
      loading: false,
    });
    expect(offline.element().textContent).toContain(
      'Cannot reach Campus Commander',
    );
    button(offline.element(), 'Retry')?.click();
    expect(offline.store.refresh).toHaveBeenCalledTimes(1);
    TestBed.resetTestingModule();

    const error = setup({
      schedule: null,
      error: 'Schedule details are unavailable.',
      loading: false,
    });
    expect(error.element().textContent).toContain(
      'Schedule details are unavailable',
    );
    expect(error.element().textContent).toContain(
      'The schedule read did not complete. Check the connection and retry.',
    );
    TestBed.resetTestingModule();

    const loading = setup({
      schedule: null,
      loading: true,
      loaded: false,
    });
    expect(loading.element().textContent).toContain('Loading schedule');
    expect(
      loading.element().querySelector('[role="status"]')?.textContent?.trim(),
    ).toBe('Loading schedule');
  });

  it('keeps the edit sheet open and the draft on an unconfirmed save, then retries', async () => {
    const { fixture, store, element } = setup();
    button(element(), 'Edit schedule')?.click();
    settle(fixture);
    const form = fixture.debugElement.query(
      (candidate) => candidate.componentInstance instanceof ScheduleForm,
    );
    const body: JobScheduleBody = {
      frequency: 'weekly',
      weekdays: [5],
      weekInterval: 2,
      runTime: '07:00',
      timeZone: 'America/New_York',
      startDate: '2026-11-27',
    };
    form.componentInstance.bodyChange.emit(body);
    settle(fixture);
    const message =
      'We have not received a save confirmation. The save may have finished. Your draft is still here. Refresh the schedule to check it.';
    store.change.mockResolvedValueOnce({
      status: 'unconfirmed',
      message,
    });
    button(element(), 'Save schedule')?.click();
    await fixture.whenStable();
    settle(fixture);
    expect(element().querySelector('.bulk-sheet')).not.toBeNull();
    expect(
      element().querySelector('.bulk-sheet .edit-error')?.textContent?.trim(),
    ).toBe(message);
    expect(button(element(), 'Save schedule')?.disabled).toBe(false);

    store.change.mockResolvedValueOnce({ status: 'confirmed' });
    button(element(), 'Save schedule')?.click();
    await fixture.whenStable();
    settle(fixture);
    expect(element().querySelector('.bulk-sheet')).toBeNull();
  });

  it('fences a late save answer from an editor that closed and reopened', async () => {
    const { fixture, store, element } = setup();
    button(element(), 'Edit schedule')?.click();
    settle(fixture);
    let resolveChange!: (value: { status: 'confirmed' }) => void;
    store.change.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveChange = resolve;
      }),
    );
    const form = fixture.debugElement.query(
      (candidate) => candidate.componentInstance instanceof ScheduleForm,
    );
    form.componentInstance.bodyChange.emit({
      frequency: 'weekly',
      weekdays: [5],
      weekInterval: 2,
      runTime: '07:00',
      timeZone: 'America/New_York',
      startDate: '2026-11-27',
    });
    settle(fixture);
    button(element(), 'Save schedule')?.click();
    await fixture.whenStable();
    button(element(), 'Cancel')?.click();
    settle(fixture);
    expect(element().querySelector('.bulk-sheet')).toBeNull();
    button(element(), 'Edit schedule')?.click();
    settle(fixture);
    expect(element().querySelector('.bulk-sheet')).not.toBeNull();
    resolveChange({ status: 'confirmed' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    settle(fixture);
    expect(element().querySelector('.bulk-sheet')).not.toBeNull();
  });

  it('ignores a delete answer for a destroyed page and does not navigate', async () => {
    const { fixture, store, element } = setup();
    const router = TestBed.inject(Router);
    const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    button(element(), 'Delete schedule')?.click();
    settle(fixture);
    let resolveRemove!: (value: { status: 'confirmed' }) => void;
    store.remove.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveRemove = resolve;
      }),
    );
    const dialog = element().querySelector<HTMLElement>('[role="alertdialog"]');
    button(dialog!, 'Delete schedule')?.click();
    await fixture.whenStable();
    fixture.destroy();
    resolveRemove({ status: 'confirmed' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(navigate).not.toHaveBeenCalled();
  });

  it('keeps the delete dialog when the answer is ignored', async () => {
    const { fixture, store, element } = setup();
    const router = TestBed.inject(Router);
    const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    button(element(), 'Delete schedule')?.click();
    settle(fixture);
    store.remove.mockResolvedValueOnce({ status: 'ignored' });
    const dialog = element().querySelector<HTMLElement>('[role="alertdialog"]');
    button(dialog!, 'Delete schedule')?.click();
    await fixture.whenStable();
    settle(fixture);
    expect(navigate).not.toHaveBeenCalled();
    expect(element().querySelector('[role="alertdialog"]')).not.toBeNull();
  });

  it('keeps the controls and focus on the toggle when a 403 read still answers canManage true', async () => {
    const { fixture, store, element } = setup();
    store.toggle.mockImplementationOnce(async () => {
      store.schedule.set(schedule({ canManage: true }));
      return {
        status: 'error',
        message: 'You can no longer change this schedule.',
      };
    });
    const toggle =
      element().querySelector<HTMLButtonElement>('#schedule-toggle')!;
    toggle.focus();
    toggle.click();
    await fixture.whenStable();
    settle(fixture);
    await fixture.whenStable();
    settle(fixture);
    expect(
      element().querySelector('#schedule-action-error')?.textContent?.trim(),
    ).toBe('You can no longer change this schedule.');
    expect(element().querySelector('#schedule-toggle')).not.toBeNull();
    expect(document.activeElement).toBe(
      element().querySelector('#schedule-toggle'),
    );
  });

  it('removes the controls and focuses the error line when a 403 toggle read answers canManage false', async () => {
    const { fixture, store, element } = setup();
    store.toggle.mockImplementationOnce(async () => {
      store.schedule.set(schedule({ canManage: false }));
      return {
        status: 'error',
        message: 'You can no longer change this schedule.',
      };
    });
    const toggle =
      element().querySelector<HTMLButtonElement>('#schedule-toggle')!;
    toggle.focus();
    toggle.click();
    await fixture.whenStable();
    settle(fixture);
    await fixture.whenStable();
    settle(fixture);
    expect(element().querySelector('#schedule-toggle')).toBeNull();
    expect(element().querySelector('#schedule-edit')).toBeNull();
    expect(element().querySelector('#schedule-delete')).toBeNull();
    const error = element().querySelector('#schedule-action-error');
    expect(error?.textContent?.trim()).toBe(
      'You can no longer change this schedule.',
    );
    expect(document.activeElement).toBe(error);
  });

  it('closes the edit sheet with the sentence when a 403 change read answers canManage false', async () => {
    const { fixture, store, element } = setup();
    button(element(), 'Edit schedule')?.click();
    settle(fixture);
    store.change.mockImplementationOnce(async () => {
      store.schedule.set(schedule({ canManage: false }));
      return {
        status: 'error',
        message: 'You can no longer change this schedule.',
      };
    });
    button(element(), 'Save schedule')?.click();
    await fixture.whenStable();
    settle(fixture);
    await fixture.whenStable();
    settle(fixture);
    expect(element().querySelector('.bulk-sheet')).toBeNull();
    expect(
      element().querySelector('#schedule-action-error')?.textContent?.trim(),
    ).toBe('You can no longer change this schedule.');
    expect(document.activeElement).toBe(
      element().querySelector('#schedule-back'),
    );
    expect(element().querySelector('#schedule-edit')).toBeNull();
  });

  it('keeps the edit sheet and the sentence when a 403 change read answers canManage true', async () => {
    const { fixture, store, element } = setup();
    button(element(), 'Edit schedule')?.click();
    settle(fixture);
    store.change.mockImplementationOnce(async () => {
      store.schedule.set(schedule({ canManage: true }));
      return {
        status: 'error',
        message: 'You can no longer change this schedule.',
      };
    });
    button(element(), 'Save schedule')?.click();
    await fixture.whenStable();
    settle(fixture);
    await fixture.whenStable();
    settle(fixture);
    const sheet = element().querySelector('.bulk-sheet');
    expect(sheet).not.toBeNull();
    expect(sheet?.querySelector('.edit-error')?.textContent?.trim()).toBe(
      'You can no longer change this schedule.',
    );
    expect(element().querySelector('#schedule-edit')).not.toBeNull();
  });

  it('closes the delete dialog with the sentence when a 403 delete read answers canManage false', async () => {
    const { fixture, store, element } = setup();
    button(element(), 'Delete schedule')?.click();
    settle(fixture);
    store.remove.mockImplementationOnce(async () => {
      store.schedule.set(schedule({ canManage: false }));
      return {
        status: 'error',
        message: 'You can no longer change this schedule.',
      };
    });
    const dialog = element().querySelector<HTMLElement>(
      '[role="alertdialog"]',
    )!;
    button(dialog, 'Delete schedule')?.click();
    await fixture.whenStable();
    settle(fixture);
    await fixture.whenStable();
    settle(fixture);
    expect(element().querySelector('[role="alertdialog"]')).toBeNull();
    expect(
      element().querySelector('#schedule-action-error')?.textContent?.trim(),
    ).toBe('You can no longer change this schedule.');
    expect(document.activeElement).toBe(
      element().querySelector('#schedule-back'),
    );
    expect(element().querySelector('#schedule-delete')).toBeNull();
  });

  it('keeps the delete dialog and the sentence when a 403 delete read answers canManage true', async () => {
    const { fixture, store, element } = setup();
    button(element(), 'Delete schedule')?.click();
    settle(fixture);
    store.remove.mockImplementationOnce(async () => {
      store.schedule.set(schedule({ canManage: true }));
      return {
        status: 'error',
        message: 'You can no longer change this schedule.',
      };
    });
    const dialog = element().querySelector<HTMLElement>(
      '[role="alertdialog"]',
    )!;
    button(dialog, 'Delete schedule')?.click();
    await fixture.whenStable();
    settle(fixture);
    await fixture.whenStable();
    settle(fixture);
    const stillOpen = element().querySelector('[role="alertdialog"]');
    expect(stillOpen).not.toBeNull();
    expect(stillOpen?.textContent).toContain(
      'You can no longer change this schedule.',
    );
    expect(element().querySelector('#schedule-delete')).not.toBeNull();
  });

  it('replaces the page with Schedule not found and focuses Back when a 404 write reread is missing', async () => {
    const { fixture, store, element } = setup();
    button(element(), 'Edit schedule')?.click();
    settle(fixture);
    store.change.mockImplementationOnce(async () => {
      store.schedule.set(null);
      store.missing.set(true);
      return {
        status: 'error',
        message: 'This schedule no longer exists.',
      };
    });
    button(element(), 'Save schedule')?.click();
    await fixture.whenStable();
    settle(fixture);
    await fixture.whenStable();
    settle(fixture);
    expect(element().querySelector('.bulk-sheet')).toBeNull();
    expect(
      element().querySelector('#schedule-missing-title')?.textContent?.trim(),
    ).toBe('Schedule not found');
    expect(element().textContent).not.toContain('Reboot devices · 42 devices');
    expect(element().textContent).not.toContain('FX2A7KQ1');
    expect(element().querySelector('.toolbar')).toBeNull();
    expect(document.activeElement).toBe(
      element().querySelector('#schedule-missing-back'),
    );
  });

  it('closes the edit sheet and delete dialog and clears old data when the schedule becomes missing', async () => {
    const edit = setup();
    button(edit.element(), 'Edit schedule')?.click();
    settle(edit.fixture);
    edit.store.schedule.set(null);
    edit.store.missing.set(true);
    settle(edit.fixture);
    await edit.fixture.whenStable();
    settle(edit.fixture);
    expect(edit.element().querySelector('.bulk-sheet')).toBeNull();
    expect(edit.element().querySelector('#schedule-action-error')).toBeNull();
    expect(
      edit.element().querySelector('#schedule-missing-title'),
    ).not.toBeNull();
    expect(document.activeElement).toBe(
      edit.element().querySelector('#schedule-missing-back'),
    );
    TestBed.resetTestingModule();

    const remove = setup();
    button(remove.element(), 'Delete schedule')?.click();
    settle(remove.fixture);
    remove.store.schedule.set(null);
    remove.store.missing.set(true);
    settle(remove.fixture);
    await remove.fixture.whenStable();
    settle(remove.fixture);
    expect(remove.element().querySelector('[role="alertdialog"]')).toBeNull();
    expect(remove.element().querySelector('#schedule-action-error')).toBeNull();
    expect(document.activeElement).toBe(
      remove.element().querySelector('#schedule-missing-back'),
    );
  });

  it('recomputes next runs from a newer observation and opens editors with the current time', () => {
    const { fixture, store, element } = setup();
    expect(element().textContent).toContain('Fri, Dec 25, 2026 · 6:00 AM');
    store.observedAt.set(new Date('2026-12-26T12:00:00.000Z'));
    store.schedule.set(schedule({ nextRunAt: '2027-01-08T11:00:00.000Z' }));
    settle(fixture);
    const lines = [
      ...element().querySelectorAll('.next-runs li > span:last-child'),
    ].map((item) => item.textContent?.trim());
    expect(lines[0]).toBe('Fri, Jan 8, 2027 · 6:00 AM');
    expect(element().textContent).not.toContain('Fri, Dec 25, 2026');

    store.schedule.set(
      schedule({
        timeZone: 'America/Chicago',
        nextRunAt: '2027-01-08T12:00:00.000Z',
      }),
    );
    settle(fixture);
    expect(
      element()
        .querySelector('.next-runs li > span:last-child')
        ?.textContent?.trim(),
    ).toBe('Fri, Jan 8, 2027 · 6:00 AM');

    store.observedAt.set(new Date('2000-01-01T00:00:00.000Z'));
    settle(fixture);
    button(element(), 'Edit schedule')?.click();
    settle(fixture);
    const form = fixture.debugElement.query(
      (candidate) => candidate.componentInstance instanceof ScheduleForm,
    );
    expect(form.componentInstance.now()).not.toBeNull();
    expect(form.componentInstance.now().getTime()).toBeGreaterThan(
      Date.parse('2000-01-01T00:00:00.000Z'),
    );
  });

  it('leaves the store when the page is destroyed', () => {
    const { fixture, store } = setup();
    fixture.destroy();
    expect(store.leave).toHaveBeenCalled();
  });
});
