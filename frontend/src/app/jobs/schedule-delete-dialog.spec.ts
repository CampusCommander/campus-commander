import { TestBed } from '@angular/core/testing';
import type { JobSchedule } from '@campus/application-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScheduleDeleteDialog } from './schedule-delete-dialog';

const schedule = (): JobSchedule => ({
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
  lastRun: {
    number: 2,
    status: 'completed',
    createdAt: '2026-12-11T11:00:00.000Z',
    startedAt: '2026-12-11T11:00:00.000Z',
    finishedAt: '2026-12-11T11:08:00.000Z',
  },
});

function setup(overrides: Partial<JobSchedule> = {}) {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({ imports: [ScheduleDeleteDialog] });
  const fixture = TestBed.createComponent(ScheduleDeleteDialog);
  fixture.componentRef.setInput('open', true);
  fixture.componentRef.setInput('schedule', { ...schedule(), ...overrides });
  fixture.detectChanges();
  return { fixture, element: () => fixture.nativeElement as HTMLElement };
}

describe('ScheduleDeleteDialog', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('shows the confirmation copy and a filled destructive confirm', () => {
    const { element } = setup();
    const dialog = element().querySelector('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.querySelector('h2')?.textContent?.trim()).toBe(
      'Delete schedule SCH-004?',
    );
    expect(dialog?.textContent).toContain(
      'Future runs stop. The job CMD-118 and its 2 runs stay on the Jobs page.',
    );
    expect(
      dialog?.querySelector('button.destructive')?.textContent?.trim(),
    ).toBe('Delete schedule');
    expect(dialog?.getAttribute('aria-describedby')).toBe(
      'schedule-delete-summary schedule-delete-stays',
    );
  });

  it('emits cancel on Cancel, Escape, and the scrim, and confirm on Delete schedule', () => {
    const { fixture, element } = setup();
    const cmp = fixture.componentInstance;
    const cancelled = vi.fn();
    const confirmed = vi.fn();
    cmp.cancelled.subscribe(cancelled);
    cmp.confirmed.subscribe(confirmed);

    (
      element().querySelector('.picker-actions button') as HTMLButtonElement
    ).click();
    expect(cancelled).toHaveBeenCalledTimes(1);
    (element().querySelector('.picker-scrim') as HTMLElement).click();
    expect(cancelled).toHaveBeenCalledTimes(2);
    element()
      .querySelector('[role="alertdialog"]')
      ?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    expect(cancelled).toHaveBeenCalledTimes(3);
    (
      element().querySelector(
        '.picker-actions button.destructive',
      ) as HTMLButtonElement
    ).click();
    expect(confirmed).toHaveBeenCalledTimes(1);
  });

  it('disables both actions while busy and shows an error', () => {
    const { fixture, element } = setup();
    fixture.componentRef.setInput('busy', true);
    fixture.componentRef.setInput('error', 'This schedule cannot be deleted.');
    fixture.detectChanges();
    const buttons = [
      ...element().querySelectorAll<HTMLButtonElement>(
        '.picker-actions button',
      ),
    ];
    expect(buttons.map((button) => button.disabled)).toEqual([true, true]);
    expect(element().querySelector('.delete-error')?.textContent?.trim()).toBe(
      'This schedule cannot be deleted.',
    );
  });
});
