import { ChangeDetectionStrategy, Component, signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { timeZoneOptions } from './schedule-text';
import { TimeZoneField } from './time-zone-field';

const NOW = new Date('2026-12-13T15:00:00.000Z');

@Component({
  imports: [TimeZoneField],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `<app-time-zone-field
    [value]="value()"
    [hint]="hint()"
    [disabled]="disabled()"
    [inline]="inline()"
    [at]="now"
    (valueChange)="value.set($event)"
  />`,
})
class HostComponent {
  readonly value = signal('America/New_York');
  readonly hint = signal('New York · organization default');
  readonly disabled = signal(false);
  readonly inline = signal(false);
  readonly now = NOW;
}

function setup() {
  const fixture = TestBed.createComponent(HostComponent);
  fixture.detectChanges();
  const input = fixture.nativeElement.querySelector(
    'input',
  ) as HTMLInputElement;
  return { fixture, input };
}

function open(
  fixture: ComponentFixture<HostComponent>,
  input: HTMLInputElement,
) {
  input.dispatchEvent(new Event('focus'));
  fixture.detectChanges();
}

function type(
  fixture: ComponentFixture<HostComponent>,
  input: HTMLInputElement,
  text: string,
) {
  input.value = text;
  input.dispatchEvent(new Event('input'));
  fixture.detectChanges();
}

describe('TimeZoneField', () => {
  afterEach(() => {
    TestBed.resetTestingModule();
  });

  it('shows the generic zone name and the hint of the caller', () => {
    const { fixture, input } = setup();

    expect(input.value).toBe('Eastern Time');
    expect(input.getAttribute('role')).toBe('combobox');
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(input.getAttribute('aria-controls')).toBeNull();
    const hint = fixture.nativeElement.querySelector('mat-hint');
    expect(hint.textContent.trim()).toBe('New York · organization default');
    expect(input.getAttribute('aria-describedby')).toBe(hint.id);
    expect(fixture.nativeElement.querySelector('[role="listbox"]')).toBeNull();
  });

  it('lists every zone with its name, offset, and code-styled ID on focus', () => {
    const { fixture, input } = setup();
    const total = timeZoneOptions(NOW).length;

    open(fixture, input);

    expect(input.getAttribute('aria-expanded')).toBe('true');
    const list = fixture.nativeElement.querySelector('[role="listbox"]');
    expect(input.getAttribute('aria-controls')).toBe(list.id);
    const rows = fixture.nativeElement.querySelectorAll('[role="option"]');
    expect(rows.length).toBe(total);
    expect(input.getAttribute('aria-activedescendant')).toBe(rows[0].id);
    expect(rows[0].getAttribute('aria-selected')).toBe('false');
    expect(rows[0].textContent).toContain('—');
    expect(rows[0].querySelector('code.tz-id')).not.toBeNull();
    expect(rows[0].querySelector('.tz-meta').textContent?.trim()).toMatch(
      /^UTC[+−]\d{2}:\d{2} · America\//,
    );
    expect(
      fixture.nativeElement.querySelector('.tz-footer').textContent.trim(),
    ).toBe(`${total} matches. Type a city or a time zone name.`);
  });

  it('searches by name, city, or ID and marks the matched text', () => {
    const { fixture, input } = setup();
    open(fixture, input);

    type(fixture, input, 'Central');
    expect(input.getAttribute('aria-expanded')).toBe('true');
    const rows = fixture.nativeElement.querySelectorAll('[role="option"]');
    expect(rows.length).toBeGreaterThanOrEqual(25);
    expect(
      fixture.nativeElement.querySelector('.tz-footer').textContent.trim(),
    ).toBe(`${rows.length} matches. Type a city or a time zone name.`);
    const chicagoRow = [...rows].find(
      (row) =>
        (row.querySelector('code.tz-id')?.textContent ?? '').trim() ===
        'America/Chicago',
    );
    expect(chicagoRow).toBeDefined();
    expect(
      (chicagoRow?.querySelector('.tz-label')?.textContent ?? '')
        .replace(/\s+/g, ' ')
        .trim(),
    ).toBe('Central Time — Chicago');
    expect(rows[0].querySelector('.tz-label strong')?.textContent).toBe(
      'Central',
    );

    type(fixture, input, 'Chicago');
    const only = fixture.nativeElement.querySelectorAll('[role="option"]');
    expect(only.length).toBe(1);
    expect(only[0].querySelector('.tz-label').textContent.trim()).toBe(
      'Central Time — Chicago',
    );
    expect(only[0].querySelector('.tz-meta').textContent).toBe(
      'UTC−06:00 · America/Chicago',
    );
    expect(only[0].querySelector('.tz-label strong')?.textContent).toBe(
      'Chicago',
    );
    expect(
      fixture.nativeElement.querySelector('.tz-footer').textContent.trim(),
    ).toBe('1 matches. Type a city or a time zone name.');

    type(fixture, input, 'america/chicago');
    const byId = fixture.nativeElement.querySelectorAll('[role="option"]');
    expect(byId.length).toBe(1);
    expect(byId[0].querySelector('code.tz-id').textContent).toBe(
      'America/Chicago',
    );
  });

  it('reports no match and survives the empty list', () => {
    const { fixture, input } = setup();
    open(fixture, input);

    type(fixture, input, 'Atlantis');

    expect(
      fixture.nativeElement.querySelectorAll('[role="option"]').length,
    ).toBe(0);
    expect(fixture.nativeElement.querySelector('.tz-empty').textContent).toBe(
      'No time zones match.',
    );
    expect(
      fixture.nativeElement.querySelector('.tz-footer').textContent.trim(),
    ).toBe('0 matches. Type a city or a time zone name.');
    expect(input.getAttribute('aria-activedescendant')).toBeNull();
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
    fixture.detectChanges();
    expect(fixture.componentInstance.value()).toBe('America/New_York');
  });

  it('moves the active option with the keyboard and chooses on Enter', () => {
    const { fixture, input } = setup();
    open(fixture, input);
    type(fixture, input, 'Chicago');
    const option = fixture.nativeElement.querySelector('[role="option"]');
    expect(input.getAttribute('aria-activedescendant')).toBe(option.id);

    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
    );
    fixture.detectChanges();
    expect(input.getAttribute('aria-activedescendant')).toBe(option.id);
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
    fixture.detectChanges();

    expect(fixture.componentInstance.value()).toBe('America/Chicago');
    expect(input.value).toBe('Central Time');
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(fixture.nativeElement.querySelector('[role="listbox"]')).toBeNull();
  });

  it('chooses a clicked option and closes with Escape', () => {
    const { fixture, input } = setup();
    open(fixture, input);
    type(fixture, input, 'Chicago');

    const option = fixture.nativeElement.querySelector('[role="option"]');
    option.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    fixture.detectChanges();
    expect(fixture.componentInstance.value()).toBe('America/Chicago');
    expect(input.getAttribute('aria-expanded')).toBe('false');

    open(fixture, input);
    expect(input.getAttribute('aria-expanded')).toBe('true');
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
    fixture.detectChanges();
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(fixture.componentInstance.value()).toBe('America/Chicago');
  });

  it('keeps the current zone on blur and shows its hint again after close', () => {
    const { fixture, input } = setup();
    open(fixture, input);
    type(fixture, input, 'Central');

    input.dispatchEvent(new Event('blur'));
    fixture.detectChanges();

    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(input.value).toBe('Eastern Time');
    expect(fixture.componentInstance.value()).toBe('America/New_York');
    expect(
      fixture.nativeElement.querySelector('mat-hint').textContent.trim(),
    ).toBe('New York · organization default');
  });

  it('keeps the list closed and the value fixed while disabled', () => {
    const { fixture, input } = setup();
    fixture.componentInstance.disabled.set(true);
    fixture.detectChanges();

    expect(input.disabled).toBe(true);
    input.dispatchEvent(new Event('focus'));
    input.dispatchEvent(new Event('click'));
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
    );
    fixture.detectChanges();

    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(fixture.nativeElement.querySelector('[role="listbox"]')).toBeNull();
    expect(input.value).toBe('Eastern Time');
    expect(fixture.componentInstance.value()).toBe('America/New_York');
  });

  it('keeps the open list in the card flow when inline', () => {
    const { fixture, input } = setup();
    fixture.componentInstance.inline.set(true);
    fixture.detectChanges();
    open(fixture, input);

    expect(
      fixture.nativeElement
        .querySelector('.tz-panel')
        .classList.contains('is-inline'),
    ).toBe(true);
  });
});
