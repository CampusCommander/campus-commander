import { type WritableSignal, signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import type { JobScheduleBody } from '@campus/application-contracts';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ScheduleFormState } from './schedule-text';
import { TimeZoneStore } from './time-zone.store';
import { WhenToRun } from './when-to-run';

const NOW = new Date(2026, 11, 13, 10, 0, 0);

interface ZoneStub {
  defaultZone: WritableSignal<string | null>;
  browserZone: () => string;
  ensureLoaded: ReturnType<typeof vi.fn>;
}

function setup(
  options: {
    savedZone?: string | null;
    initial?: ScheduleFormState | null;
    hideEnd?: boolean;
    intro?: string;
  } = {},
) {
  const zones: ZoneStub = {
    defaultZone: signal(options.savedZone ?? 'America/New_York'),
    browserZone: () => 'America/Los_Angeles',
    ensureLoaded: vi.fn(async () => undefined),
  };
  TestBed.configureTestingModule({
    providers: [{ provide: TimeZoneStore, useValue: zones }],
  });
  const fixture = TestBed.createComponent(WhenToRun);
  fixture.componentRef.setInput('now', NOW);
  if (options.hideEnd) fixture.componentRef.setInput('hideEnd', true);
  if (options.intro) fixture.componentRef.setInput('intro', options.intro);
  if (options.initial)
    fixture.componentRef.setInput('initial', options.initial);
  const bodies: (JobScheduleBody | null)[] = [];
  const states: ScheduleFormState[] = [];
  fixture.componentInstance.scheduleBodyChange.subscribe((body) =>
    bodies.push(body),
  );
  fixture.componentInstance.scheduleStateChange.subscribe((state) =>
    states.push(state),
  );
  settle(fixture);
  return {
    fixture,
    bodies,
    states,
    lastBody: () => bodies[bodies.length - 1] ?? null,
    element: fixture.nativeElement as HTMLElement,
  };
}

function settle(fixture: ComponentFixture<WhenToRun>) {
  fixture.detectChanges();
  TestBed.tick();
  fixture.detectChanges();
}

function radios(element: HTMLElement): HTMLInputElement[] {
  return [
    ...element.querySelectorAll<HTMLInputElement>(
      'mat-radio-button.option-card input',
    ),
  ];
}

describe('WhenToRun', () => {
  beforeAll(() => {
    if (!Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = () => undefined;
    }
  });

  afterEach(() => {
    document.querySelectorAll('.cdk-overlay-container').forEach((node) => {
      node.innerHTML = '';
    });
    TestBed.resetTestingModule();
  });

  it('shows the label and two option cards with Run now chosen by default', () => {
    const { fixture, element, bodies } = setup();

    expect(element.querySelector('.list-label')?.textContent?.trim()).toBe(
      'When to run',
    );
    expect(
      [...element.querySelectorAll('.option-label')].map((label) =>
        label.textContent?.trim(),
      ),
    ).toEqual(['Run now', 'Repeat on a schedule']);
    expect(
      [...element.querySelectorAll('.option-line')].map((line) =>
        line.textContent?.trim(),
      ),
    ).toEqual([
      'Create one job when you confirm.',
      'Each run starts this job again.',
    ]);
    const inputs = radios(element);
    expect(inputs.length).toBe(2);
    expect(inputs[0].checked).toBe(true);
    expect(inputs[1].checked).toBe(false);
    expect(
      element
        .querySelectorAll('mat-radio-button.option-card')[0]
        .classList.contains('mat-mdc-radio-checked'),
    ).toBe(true);
    expect(element.querySelector('app-schedule-form')).toBeNull();
    expect(bodies).toEqual([]);
    expect(fixture.componentInstance.choice()).toBe('now');
  });

  it('opens the schedule form in place and reports its body', () => {
    const { fixture, element, lastBody, states } = setup();

    radios(element)[1].click();
    settle(fixture);

    expect(fixture.componentInstance.choice()).toBe('schedule');
    expect(element.querySelector('app-schedule-form')).not.toBeNull();
    expect(lastBody()).toEqual({
      frequency: 'weekly',
      runTime: '06:00',
      timeZone: 'America/New_York',
      startDate: '2026-12-14',
      weekdays: [1],
      weekInterval: 1,
    });
    expect(states[states.length - 1]).toEqual({
      repeats: 'weekly',
      weekInterval: 1,
      weekdays: [1],
      monthWeekdayPosition: '1',
      monthWeekday: 1,
      runTime: '06:00',
      timeZone: 'America/New_York',
      startDate: '2026-12-14',
      endDate: null,
      startDateRaw: null,
      startDateInvalid: false,
      endDateRaw: null,
      endDateInvalid: false,
    });
    expect(element.querySelector('.sched-summary .sum')?.textContent).toContain(
      'Every Monday at 6:00 AM Eastern Time, starting Dec 14, 2026',
    );
  });

  it('emits a null body when Run now is chosen again', () => {
    const { fixture, element, bodies, lastBody } = setup();

    radios(element)[1].click();
    settle(fixture);
    expect(lastBody()).not.toBeNull();

    radios(element)[0].click();
    settle(fixture);

    expect(fixture.componentInstance.choice()).toBe('now');
    expect(lastBody()).toBeNull();
    expect(bodies[bodies.length - 1]).toBeNull();
    expect(element.querySelector('app-schedule-form')).toBeNull();
    expect(radios(element)[0].checked).toBe(true);
  });

  it('passes hideEnd and intro to the form', () => {
    const { fixture, element } = setup({
      hideEnd: true,
      intro: 'This export repeats on the schedule below.',
    });

    radios(element)[1].click();
    settle(fixture);

    expect(element.querySelector('.intro')?.textContent?.trim()).toBe(
      'This export repeats on the schedule below.',
    );
    const labels = [
      ...element.querySelectorAll('app-schedule-form mat-label'),
    ].map((label) => label.textContent?.trim());
    expect(labels).not.toContain('End date');
    expect(labels).toContain('Start date');
  });

  it('starts the form from a saved state when one is given', () => {
    const initial: ScheduleFormState = {
      repeats: 'weekly',
      weekInterval: 2,
      weekdays: [5],
      monthWeekdayPosition: '1',
      monthWeekday: 1,
      runTime: '06:00',
      timeZone: 'America/New_York',
      startDate: '2027-01-08',
      endDate: null,
    };
    const { fixture, element, lastBody } = setup({ initial });

    radios(element)[1].click();
    settle(fixture);

    expect(lastBody()).toEqual({
      frequency: 'weekly',
      weekInterval: 2,
      weekdays: [5],
      runTime: '06:00',
      timeZone: 'America/New_York',
      startDate: '2027-01-08',
    });
    expect(element.querySelector('.sched-summary .sum')?.textContent).toContain(
      'Every other Friday at 6:00 AM Eastern Time, starting Jan 8, 2027',
    );
  });
});
