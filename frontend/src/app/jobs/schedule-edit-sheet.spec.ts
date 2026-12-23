import { signal } from '@angular/core';
import { CdkTrapFocus } from '@angular/cdk/a11y';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import type {
  JobSchedule,
  JobScheduleBody,
} from '@campus/application-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScheduleEditSheet } from './schedule-edit-sheet';
import { TimeZoneStore } from './time-zone.store';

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
  createdBy: {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    displayName: 'Dana Whitfield',
  },
  changedBy: {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    displayName: 'Dana Whitfield',
  },
  pausedBy: null,
  pausedAt: null,
  job: {
    displayId: 'CMD-118',
    action: 'reboot-devices',
    entityType: 'device',
    targetCount: 42,
  },
  canManage: false,
  lastRun: null,
  ...overrides,
});

const syncSchedule = (entityType: 'device' | 'user'): JobSchedule =>
  schedule({
    displayId: 'SCH-001',
    system: true,
    frequency: 'daily',
    weekdays: null,
    weekInterval: null,
    runTime: '02:00',
    startDate: '2026-12-01',
    job: {
      displayId: 'CMD-100',
      action: 'refresh-inventory',
      entityType,
      targetCount: null,
    },
  });

function setup(scheduleValue: JobSchedule, sync = false) {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    imports: [ScheduleEditSheet],
    providers: [
      {
        provide: TimeZoneStore,
        useValue: {
          defaultZone: signal('America/New_York'),
          browserZone: () => 'America/New_York',
          ensureLoaded: vi.fn(async () => undefined),
        },
      },
    ],
  });
  const fixture = TestBed.createComponent(ScheduleEditSheet);
  fixture.componentRef.setInput('open', true);
  fixture.componentRef.setInput('schedule', scheduleValue);
  fixture.componentRef.setInput('sync', sync);
  fixture.componentRef.setInput('now', new Date('2026-12-17T15:00:00.000Z'));
  fixture.detectChanges();
  return { fixture, element: () => fixture.nativeElement as HTMLElement };
}

describe('ScheduleEditSheet', () => {
  const originalWidth = globalThis.innerWidth;
  afterEach(() => {
    globalThis.innerWidth = originalWidth;
    TestBed.resetTestingModule();
  });

  it('shows the timing form, focus on the title, and emits save and close', async () => {
    const { fixture, element } = setup(schedule());
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(element().querySelector('h1')?.textContent?.trim()).toBe(
      'Edit schedule',
    );
    expect(element().querySelector('.subtitle')?.textContent?.trim()).toBe(
      'SCH-004 · Reboot devices · 42 devices',
    );
    expect(element().textContent).toContain(
      'Change when this schedule runs. To change the devices or the command, delete this schedule and create a new one.',
    );
    expect(
      [...element().querySelectorAll('mat-label')].map((label) =>
        label.textContent?.trim(),
      ),
    ).toContain('End date');
    expect(document.activeElement).toBe(
      element().querySelector('#schedule-edit-title'),
    );

    const saved = vi.fn();
    const closed = vi.fn();
    fixture.componentInstance.save.subscribe(saved);
    fixture.componentInstance.closed.subscribe(closed);
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('app-schedule-form'),
    ).not.toBeNull();
    const body: JobScheduleBody = {
      frequency: 'daily',
      runTime: '07:00',
      timeZone: 'America/New_York',
      startDate: '2026-11-27',
    };
    fixture.componentInstance.save.emit(body);
    fixture.detectChanges();
    expect(saved).toHaveBeenCalledWith(body);
    (
      (fixture.nativeElement as HTMLElement).querySelector(
        '.sheet-head button',
      ) as HTMLButtonElement
    ).click();
    expect(closed).toHaveBeenCalled();
  });

  it('uses sync mode for a full device sync schedule without End date', () => {
    const { element } = setup(syncSchedule('device'));
    expect(element().querySelector('.subtitle')?.textContent?.trim()).toBe(
      'SCH-001 · Full device sync · All devices',
    );
    expect(element().textContent).toContain(
      'Change when Campus Commander reads every device from Google.',
    );
    expect(element().textContent).not.toContain('End date');
  });

  it('uses sync intro for a user sync and the forced sync input', () => {
    const { element, fixture } = setup(syncSchedule('user'));
    expect(element().querySelector('.subtitle')?.textContent?.trim()).toBe(
      'SCH-001 · Full user sync · All users',
    );
    expect(element().textContent).toContain(
      'Change when Campus Commander reads every user from Google.',
    );
    fixture.componentRef.setInput('schedule', schedule());
    fixture.componentRef.setInput('sync', true);
    fixture.detectChanges();
    expect(element().textContent).toContain(
      'Change when Campus Commander reads every device from Google.',
    );
    expect(element().textContent).not.toContain('End date');
  });

  it('keeps desktop keyboard access outside the sheet and traps focus below 600 px', () => {
    globalThis.innerWidth = 1440;
    const wide = setup(schedule());
    const wideSection = wide
      .element()
      .querySelector<HTMLElement>('.bulk-sheet');
    const wideScrim = wide.element().querySelector<HTMLElement>('.sheet-scrim');
    expect(wideSection?.getAttribute('aria-modal')).toBeNull();
    expect(wideSection?.classList.contains('is-modal')).toBe(false);
    expect(wideScrim?.classList.contains('is-visible')).toBe(false);
    expect(
      wide.fixture.debugElement
        .query(By.directive(CdkTrapFocus))
        ?.injector.get(CdkTrapFocus).enabled,
    ).toBe(false);
    const closed = vi.fn();
    wide.fixture.componentInstance.closed.subscribe(closed);
    wideScrim?.click();
    expect(closed).not.toHaveBeenCalled();

    globalThis.innerWidth = 420;
    globalThis.dispatchEvent(new Event('resize'));
    wide.fixture.detectChanges();
    expect(wideSection?.getAttribute('aria-modal')).toBe('true');
    expect(wideSection?.classList.contains('is-modal')).toBe(true);
    expect(wideScrim?.classList.contains('is-visible')).toBe(true);
    expect(
      wide.fixture.debugElement
        .query(By.directive(CdkTrapFocus))
        ?.injector.get(CdkTrapFocus).enabled,
    ).toBe(true);
    wideScrim?.click();
    expect(closed).toHaveBeenCalledTimes(1);
    TestBed.resetTestingModule();

    const narrow = setup(schedule());
    expect(
      narrow.element().querySelector('.bulk-sheet')?.getAttribute('aria-modal'),
    ).toBe('true');
    expect(
      narrow
        .element()
        .querySelector('.sheet-scrim')
        ?.classList.contains('is-visible'),
    ).toBe(true);
  });
});
