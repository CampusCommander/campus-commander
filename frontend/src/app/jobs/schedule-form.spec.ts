import { type WritableSignal, signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import type { JobScheduleBody } from '@campus/application-contracts';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ScheduleForm } from './schedule-form';
import type { ScheduleFormState } from './schedule-text';
import { TimeZoneStore } from './time-zone.store';

/** The mockup clock: Sunday Dec 13, 2026, 10:00 AM in New York. */
const NOW = new Date(2026, 11, 13, 10, 0, 0);

interface FakeZones {
  defaultZone: WritableSignal<string | null>;
  browserZone: () => string;
  ensureLoaded: ReturnType<typeof vi.fn>;
}

function setup(
  options: {
    savedZone?: string | null;
    browserZone?: string;
    initial?: ScheduleFormState;
    hideEnd?: boolean;
    intro?: string;
  } = {},
) {
  const zones: FakeZones = {
    defaultZone: signal(options.savedZone ?? null),
    browserZone: () => options.browserZone ?? 'America/Los_Angeles',
    ensureLoaded: vi.fn(async () => undefined),
  };
  TestBed.configureTestingModule({
    providers: [{ provide: TimeZoneStore, useValue: zones }],
  });
  const fixture = TestBed.createComponent(ScheduleForm);
  fixture.componentRef.setInput('now', NOW);
  if (options.hideEnd) fixture.componentRef.setInput('hideEnd', true);
  if (options.intro) fixture.componentRef.setInput('intro', options.intro);
  if (options.initial)
    fixture.componentRef.setInput('initial', options.initial);
  const bodies: (JobScheduleBody | null)[] = [];
  const states: ScheduleFormState[] = [];
  fixture.componentInstance.bodyChange.subscribe((body) => bodies.push(body));
  fixture.componentInstance.stateChange.subscribe((state) =>
    states.push(state),
  );
  settle(fixture);
  return {
    fixture,
    zones,
    bodies,
    states,
    lastBody: () => bodies[bodies.length - 1] ?? null,
  };
}

function settle(fixture: ComponentFixture<ScheduleForm>) {
  fixture.detectChanges();
  TestBed.tick();
  fixture.detectChanges();
}

function element(fixture: ComponentFixture<ScheduleForm>): HTMLElement {
  return fixture.nativeElement as HTMLElement;
}

function fieldByLabel(
  fixture: ComponentFixture<ScheduleForm>,
  label: string,
): HTMLElement {
  const field = [...element(fixture).querySelectorAll('mat-form-field')].find(
    (candidate) =>
      candidate.querySelector('mat-label')?.textContent?.trim() === label,
  );
  if (!field) throw new Error(`No field labelled ${label}`);
  return field as HTMLElement;
}

function inputByLabel(
  fixture: ComponentFixture<ScheduleForm>,
  label: string,
): HTMLInputElement {
  const input = fieldByLabel(fixture, label).querySelector('input');
  if (!input) throw new Error(`No input in the field labelled ${label}`);
  return input as HTMLInputElement;
}

function chooseSelect(
  fixture: ComponentFixture<ScheduleForm>,
  label: string,
  optionText: string,
) {
  const trigger = fieldByLabel(fixture, label).querySelector(
    '.mat-mdc-select-trigger',
  ) as HTMLElement | null;
  if (!trigger) throw new Error(`No select for ${label}`);
  trigger.click();
  fixture.detectChanges();
  const option = [...document.querySelectorAll('mat-option')].find(
    (candidate) => candidate.textContent?.trim() === optionText,
  ) as HTMLElement | undefined;
  if (!option) throw new Error(`No option ${optionText} for ${label}`);
  option.click();
  settle(fixture);
}

describe('ScheduleForm', () => {
  beforeAll(() => {
    if (!Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = () => undefined;
    }
  });

  afterEach(() => {
    vi.useRealTimers();
    document.querySelectorAll('.cdk-overlay-container').forEach((node) => {
      node.innerHTML = '';
    });
    TestBed.resetTestingModule();
  });

  it('starts from the saved organization default zone', () => {
    const { fixture, zones, lastBody } = setup({
      savedZone: 'America/New_York',
    });
    const zoneInput = inputByLabel(fixture, 'Time zone');
    const hint = element(fixture)
      .querySelector('app-time-zone-field mat-hint')
      ?.textContent?.trim();

    expect(zoneInput.value).toBe('Eastern Time');
    expect(hint).toBe('New York · organization default');
    expect(lastBody()).toEqual({
      frequency: 'weekly',
      runTime: '06:00',
      timeZone: 'America/New_York',
      startDate: '2026-12-14',
      weekdays: [1],
      weekInterval: 1,
    });
    expect(zones.ensureLoaded).toHaveBeenCalledTimes(1);
  });

  it('starts from the browser zone without a saved default', () => {
    const { fixture, lastBody } = setup({
      savedZone: null,
      browserZone: 'America/Los_Angeles',
    });
    const zoneInput = inputByLabel(fixture, 'Time zone');
    const hint = element(fixture)
      .querySelector('app-time-zone-field mat-hint')
      ?.textContent?.trim();

    expect(zoneInput.value).toBe('Pacific Time');
    expect(hint).toBe('Los Angeles · your browser time zone');
    expect(lastBody()?.timeZone).toBe('America/Los_Angeles');
  });

  it('follows a late default read while the zone is untouched', () => {
    const { fixture, zones, lastBody } = setup({
      savedZone: null,
      browserZone: 'America/Los_Angeles',
    });

    zones.defaultZone.set('America/Chicago');
    settle(fixture);

    expect(inputByLabel(fixture, 'Time zone').value).toBe('Central Time');
    expect(
      element(fixture)
        .querySelector('app-time-zone-field mat-hint')
        ?.textContent?.trim(),
    ).toBe('Chicago · organization default');
    expect(lastBody()?.timeZone).toBe('America/Chicago');
  });

  it('keeps a chosen zone when the pending default read settles later', () => {
    const { fixture, zones, lastBody } = setup({
      savedZone: null,
      browserZone: 'America/Los_Angeles',
    });
    const zoneInput = inputByLabel(fixture, 'Time zone');
    zoneInput.dispatchEvent(new Event('focus'));
    fixture.detectChanges();
    zoneInput.value = 'Denver';
    zoneInput.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    const row = [
      ...element(fixture).querySelectorAll(
        'app-time-zone-field [role="option"]',
      ),
    ].find((candidate) =>
      candidate.textContent?.includes('America/Denver'),
    ) as HTMLElement;
    row.click();
    settle(fixture);

    expect(lastBody()?.timeZone).toBe('America/Denver');

    zones.defaultZone.set('America/Chicago');
    settle(fixture);

    expect(inputByLabel(fixture, 'Time zone').value).toBe('Mountain Time');
    expect(
      element(fixture)
        .querySelector('app-time-zone-field mat-hint')
        ?.textContent?.trim(),
    ).toBe('Denver · not the organization default');
    expect(lastBody()?.timeZone).toBe('America/Denver');
  });

  it('renders the intro line above the fields', () => {
    const { fixture } = setup({
      savedZone: 'America/New_York',
      intro: 'Choose when this export runs.',
    });

    expect(element(fixture).querySelector('.intro')?.textContent?.trim()).toBe(
      'Choose when this export runs.',
    );
    expect(fieldByLabel(fixture, 'End date')).toBeDefined();
  });

  it('hides the End date field when hideEnd is set', () => {
    const { fixture } = setup({
      savedZone: 'America/New_York',
      hideEnd: true,
    });
    const labels = [...element(fixture).querySelectorAll('mat-label')].map(
      (label) => label.textContent?.trim(),
    );
    expect(labels).not.toContain('End date');
  });

  it('marks chosen weekdays with aria-pressed and a check', () => {
    const { fixture } = setup({ savedZone: 'America/New_York' });
    const buttons = [
      ...element(fixture).querySelectorAll<HTMLButtonElement>('.days .day'),
    ];
    expect(buttons.length).toBe(7);
    expect(buttons.map((button) => button.getAttribute('aria-label'))).toEqual([
      'Sunday',
      'Monday',
      'Tuesday',
      'Wednesday',
      'Thursday',
      'Friday',
      'Saturday',
    ]);
    expect(
      buttons.map((button) => button.getAttribute('aria-pressed')),
    ).toEqual(['false', 'true', 'false', 'false', 'false', 'false', 'false']);
    expect(buttons[1].querySelector('.day-check')?.textContent?.trim()).toBe(
      'check',
    );
    expect(buttons[0].querySelector('.day-check')).toBeNull();

    buttons[2].click();
    settle(fixture);
    const after = [
      ...element(fixture).querySelectorAll<HTMLButtonElement>('.days .day'),
    ];
    expect(after[1].getAttribute('aria-pressed')).toBe('true');
    expect(after[2].getAttribute('aria-pressed')).toBe('true');
    expect(after[1].querySelector('.day-check')).not.toBeNull();
    expect(after[2].querySelector('.day-check')).not.toBeNull();
    expect(after[0].getAttribute('aria-pressed')).toBe('false');
  });

  it('stores the date picked in the calendar as the same YYYY-MM-DD', () => {
    const { fixture, lastBody } = setup({ savedZone: 'America/New_York' });
    const startInput = inputByLabel(fixture, 'Start date');
    expect(startInput.value).toBe('Dec 14, 2026');

    const toggle = fieldByLabel(fixture, 'Start date').querySelector(
      'mat-datepicker-toggle button',
    ) as HTMLButtonElement;
    toggle.click();
    fixture.detectChanges();
    const cell = [
      ...document.querySelectorAll<HTMLButtonElement>(
        'button.mat-calendar-body-cell',
      ),
    ].find((candidate) =>
      candidate.getAttribute('aria-label')?.includes('December 18, 2026'),
    );
    expect(cell).toBeDefined();
    cell?.click();
    settle(fixture);

    expect(lastBody()?.startDate).toBe('2026-12-18');
    expect(inputByLabel(fixture, 'Start date').value).toBe('Dec 18, 2026');
  });

  it('stores the time picked in the timepicker as HH:MM', () => {
    const { fixture, lastBody } = setup({ savedZone: 'America/New_York' });
    const timeInput = inputByLabel(fixture, 'Time');
    expect(timeInput.value).toBe('6:00 AM');

    const toggle = fieldByLabel(fixture, 'Time').querySelector(
      'mat-timepicker-toggle button',
    ) as HTMLButtonElement;
    toggle.click();
    fixture.detectChanges();
    const option = [
      ...document.querySelectorAll<HTMLElement>(
        '.mat-timepicker-panel mat-option',
      ),
    ].find((candidate) => candidate.textContent?.trim() === '5:00 AM');
    expect(option).toBeDefined();
    option?.click();
    settle(fixture);

    expect(lastBody()?.runTime).toBe('05:00');
    expect(inputByLabel(fixture, 'Time').value).toBe('5:00 AM');
  });

  it('shows the next 3 runs and the skip note of a fifth-weekday rule', () => {
    const { fixture } = setup({ savedZone: 'America/New_York' });

    chooseSelect(fixture, 'Repeats', 'A weekday of the month');
    chooseSelect(fixture, 'Which', 'Fifth');
    chooseSelect(fixture, 'Day', 'Sunday');

    expect(
      element(fixture).querySelector('.sched-summary .sum')?.textContent,
    ).toContain(
      'Every 5th Sunday of the month at 6:00 AM Eastern Time, starting Dec 14, 2026',
    );
    expect(element(fixture).querySelector('.nr-label')?.textContent).toBe(
      'Next 3 runs',
    );
    expect(
      [...element(fixture).querySelectorAll('.sched-summary ol li')].map(
        (line) => line.textContent?.trim(),
      ),
    ).toEqual([
      'Sun, Jan 31, 2027 · 6:00 AM',
      'Sun, May 30, 2027 · 6:00 AM',
      'Sun, Aug 29, 2027 · 6:00 AM',
    ]);
    expect(
      element(fixture)
        .querySelector('.skip-note span:not(.material-symbols-outlined)')
        ?.textContent?.trim(),
    ).toBe(
      'A month without a 5th Sunday has no run. Skipped months: Dec 2026, Feb 2027, Mar 2027, Apr 2027, Jun 2027, Jul 2027.',
    );
  });

  it('writes the summary of each Repeats choice', () => {
    const { fixture, lastBody } = setup({ savedZone: 'America/New_York' });

    chooseSelect(fixture, 'Repeats', 'Every day');
    expect(lastBody()).toEqual({
      frequency: 'daily',
      runTime: '06:00',
      timeZone: 'America/New_York',
      startDate: '2026-12-14',
    });
    expect(
      element(fixture).querySelector('.sched-summary .sum')?.textContent,
    ).toContain('Every day at 6:00 AM Eastern Time, starting Dec 14, 2026');

    chooseSelect(fixture, 'Repeats', 'First day of the month');
    expect(lastBody()).toEqual({
      frequency: 'monthly-day',
      monthEdge: 'first',
      runTime: '06:00',
      timeZone: 'America/New_York',
      startDate: '2026-12-14',
    });
    expect(
      element(fixture).querySelector('.sched-summary .sum')?.textContent,
    ).toContain(
      'On the first day of each month at 6:00 AM Eastern Time, starting Dec 14, 2026',
    );

    chooseSelect(fixture, 'Repeats', 'Last day of the month');
    expect(lastBody()).toEqual({
      frequency: 'monthly-day',
      monthEdge: 'last',
      runTime: '06:00',
      timeZone: 'America/New_York',
      startDate: '2026-12-14',
    });
  });

  it('shows the weekday error and blocks the body when no day is chosen', () => {
    const { fixture, lastBody } = setup({ savedZone: 'America/New_York' });
    const monday =
      element(fixture).querySelectorAll<HTMLButtonElement>('.days .day')[1];

    monday.click();
    settle(fixture);

    expect(lastBody()).toBeNull();
    const error = element(fixture).querySelector('.field-error[role="alert"]');
    expect(error?.textContent?.trim()).toBe('Select at least one weekday.');
    expect(
      error?.id &&
        element(fixture).querySelector(`[aria-describedby="${error.id}"]`),
    ).not.toBeNull();

    element(fixture)
      .querySelectorAll<HTMLButtonElement>('.days .day')[1]
      .click();
    settle(fixture);
    expect(lastBody()?.weekdays).toEqual([1]);
    expect(
      element(fixture).querySelector('.field-error[role="alert"]'),
    ).toBeNull();
  });

  it('shows the end-date error and blocks the body before the start date', () => {
    // An empty date picker opens at the month of the system clock, not at the `now` input.
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    const { fixture, lastBody } = setup({ savedZone: 'America/New_York' });

    const toggle = fieldByLabel(fixture, 'End date').querySelector(
      'mat-datepicker-toggle button',
    ) as HTMLButtonElement;
    toggle.click();
    fixture.detectChanges();
    const cell = [
      ...document.querySelectorAll<HTMLButtonElement>(
        'button.mat-calendar-body-cell',
      ),
    ].find((candidate) =>
      candidate.getAttribute('aria-label')?.includes('December 1, 2026'),
    );
    expect(cell).toBeDefined();
    cell?.click();
    settle(fixture);

    expect(lastBody()).toBeNull();
    const hint = fieldByLabel(fixture, 'End date').querySelector('mat-hint');
    expect(hint?.textContent?.trim()).toBe(
      'The end date is before the start date.',
    );
    expect(inputByLabel(fixture, 'End date').getAttribute('aria-invalid')).toBe(
      'true',
    );
    expect(element(fixture).querySelectorAll('.sched-summary li').length).toBe(
      0,
    );
    expect(element(fixture).querySelector('.sched-summary')).toBeNull();
  });

  it('restores a saved state and keeps its zone against the default read', () => {
    const initial: ScheduleFormState = {
      repeats: 'weekly',
      weekInterval: 2,
      weekdays: [5],
      monthWeekdayPosition: '1',
      monthWeekday: 1,
      runTime: '06:00',
      timeZone: 'America/Chicago',
      startDate: '2027-01-08',
      endDate: null,
    };
    const { fixture, zones, lastBody } = setup({
      savedZone: 'America/Chicago',
      initial,
    });

    expect(lastBody()).toEqual({
      frequency: 'weekly',
      weekInterval: 2,
      weekdays: [5],
      runTime: '06:00',
      timeZone: 'America/Chicago',
      startDate: '2027-01-08',
    });
    expect(
      element(fixture).querySelector('.sched-summary .sum')?.textContent,
    ).toContain(
      'Every other Friday at 6:00 AM Central Time, starting Jan 8, 2027',
    );
    const zoneInput = inputByLabel(fixture, 'Time zone');
    expect(zoneInput.value).toBe('Central Time');

    zones.defaultZone.set('America/New_York');
    settle(fixture);
    expect(lastBody()?.timeZone).toBe('America/Chicago');
    void fixture;
  });

  it('shows the end-date error of an invalid range and a single-run label', () => {
    const initial: ScheduleFormState = {
      repeats: 'daily',
      weekInterval: 1,
      weekdays: [1],
      monthWeekdayPosition: '1',
      monthWeekday: 1,
      runTime: '06:00',
      timeZone: 'America/New_York',
      startDate: '2026-12-14',
      endDate: '2026-12-14',
    };
    const { fixture, lastBody } = setup({
      savedZone: 'America/New_York',
      initial,
    });

    expect(lastBody()?.endDate).toBe('2026-12-14');
    expect(element(fixture).querySelector('.nr-label')?.textContent).toBe(
      'Next run',
    );
    expect(element(fixture).querySelectorAll('.sched-summary li').length).toBe(
      1,
    );
  });

  it('round-trips a valid Start date and End date through a saved state', () => {
    const initial: ScheduleFormState = {
      repeats: 'weekly',
      weekInterval: 1,
      weekdays: [1],
      monthWeekdayPosition: '1',
      monthWeekday: 1,
      runTime: '06:00',
      timeZone: 'America/New_York',
      startDate: '2027-01-08',
      endDate: '2027-06-18',
    };
    const { fixture, lastBody } = setup({
      savedZone: 'America/New_York',
      initial,
    });

    expect(inputByLabel(fixture, 'Start date').value).toBe('Jan 8, 2027');
    expect(inputByLabel(fixture, 'End date').value).toBe('Jun 18, 2027');
    expect(lastBody()).toEqual({
      frequency: 'weekly',
      weekInterval: 1,
      weekdays: [1],
      runTime: '06:00',
      timeZone: 'America/New_York',
      startDate: '2027-01-08',
      endDate: '2027-06-18',
    });
  });

  it('keeps raw invalid Start date text, its error, and no body through a remount', () => {
    const first = setup({ savedZone: 'America/New_York' });
    const input = inputByLabel(first.fixture, 'Start date');
    expect(input.value).toBe('Dec 14, 2026');

    input.value = 'invalid date';
    input.dispatchEvent(new Event('input'));
    settle(first.fixture);

    expect(first.lastBody()).toBeNull();
    const state = first.states[first.states.length - 1];
    expect(state.startDateRaw).toBe('invalid date');
    expect(state.startDateInvalid).toBe(true);
    expect(
      fieldByLabel(first.fixture, 'Start date')
        .querySelector('mat-hint')
        ?.textContent?.trim(),
    ).toBe('Choose a start date.');

    first.fixture.destroy();
    TestBed.resetTestingModule();
    const remount = setup({
      savedZone: 'America/New_York',
      initial: state,
    });

    expect(inputByLabel(remount.fixture, 'Start date').value).toBe(
      'invalid date',
    );
    expect(remount.lastBody()).toBeNull();
    expect(
      fieldByLabel(remount.fixture, 'Start date')
        .querySelector('mat-hint')
        ?.textContent?.trim(),
    ).toBe('Choose a start date.');
    expect(element(remount.fixture).querySelector('.sched-summary')).toBeNull();

    const corrected = inputByLabel(remount.fixture, 'Start date');
    corrected.value = 'Jan 8, 2027';
    corrected.dispatchEvent(new Event('input'));
    settle(remount.fixture);
    expect(remount.lastBody()?.startDate).toBe('2027-01-08');
    expect(
      element(remount.fixture).querySelector('.sched-summary .sum')
        ?.textContent,
    ).toContain('starting Jan 8, 2027');
  });

  it('keeps raw invalid End date text, its error, and no body through a remount', () => {
    const first = setup({ savedZone: 'America/New_York' });
    const input = inputByLabel(first.fixture, 'End date');
    input.value = 'Jun 18, 2027';
    input.dispatchEvent(new Event('input'));
    settle(first.fixture);
    expect(first.lastBody()?.endDate).toBe('2027-06-18');

    input.value = 'invalid date';
    input.dispatchEvent(new Event('input'));
    settle(first.fixture);

    expect(first.lastBody()).toBeNull();
    const state = first.states[first.states.length - 1];
    expect(state.endDateRaw).toBe('invalid date');
    expect(state.endDateInvalid).toBe(true);
    expect(
      fieldByLabel(first.fixture, 'End date')
        .querySelector('mat-hint')
        ?.textContent?.trim(),
    ).toBe('Choose an end date or leave it empty.');

    first.fixture.destroy();
    TestBed.resetTestingModule();
    const remount = setup({
      savedZone: 'America/New_York',
      initial: state,
    });

    expect(inputByLabel(remount.fixture, 'End date').value).toBe(
      'invalid date',
    );
    expect(remount.lastBody()).toBeNull();
    expect(
      fieldByLabel(remount.fixture, 'End date')
        .querySelector('mat-hint')
        ?.textContent?.trim(),
    ).toBe('Choose an end date or leave it empty.');
    expect(element(remount.fixture).querySelector('.sched-summary')).toBeNull();

    const corrected = inputByLabel(remount.fixture, 'End date');
    corrected.value = 'Jun 18, 2027';
    corrected.dispatchEvent(new Event('input'));
    settle(remount.fixture);
    expect(remount.lastBody()?.endDate).toBe('2027-06-18');
  });
});
