import { signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import type { JobPerson } from '@campus/application-contracts';
import { describe, expect, it, vi } from 'vitest';
import type { RequesterLoader } from './job-filter';
import { ScheduleFilterEditor } from './schedule-filter';
import type { ScheduleFilter } from './schedule-fields';

const dana: JobPerson = {
  id: 'a'.repeat(8) + '-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  displayName: 'Dana Whitfield',
};

function setup(requesters: RequesterLoader = async () => [dana]) {
  const editor = signal<ScheduleFilter | null>(null);
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({});
  const fixture = TestBed.createComponent(ScheduleFilterEditor);
  fixture.componentRef.setInput('requesters', requesters);
  fixture.componentRef.setInput('editing', null);
  const applied: ScheduleFilter[] = [];
  let closed = 0;
  fixture.componentInstance.applied.subscribe((filter) => applied.push(filter));
  fixture.componentInstance.closed.subscribe(() => closed++);
  fixture.detectChanges();
  return {
    fixture,
    editor,
    applied,
    closed: () => closed,
    element: () => fixture.nativeElement as HTMLElement,
  };
}

function settle(fixture: ComponentFixture<ScheduleFilterEditor>) {
  fixture.detectChanges();
  TestBed.tick();
  fixture.detectChanges();
}

async function open(
  fixture: ComponentFixture<ScheduleFilterEditor>,
  element: () => HTMLElement,
) {
  const add = [...element().querySelectorAll('button')].find((button) =>
    button.textContent?.includes('Add a filter'),
  );
  add?.click();
  settle(fixture);
  await fixture.whenStable();
  settle(fixture);
}

describe('ScheduleFilterEditor', () => {
  it('adds a Status filter through the suggestion list and keyboard', async () => {
    const { fixture, applied, element, closed } = setup();
    await open(fixture, element);
    const combobox =
      element().querySelector<HTMLInputElement>('[role="combobox"]');
    expect(combobox).not.toBeNull();
    combobox?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    settle(fixture);
    const options = [
      ...element().querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    ];
    expect(options).toHaveLength(3);
    expect(
      options.map((input) => input.closest('label')?.textContent?.trim()),
    ).toEqual(['Active', 'Paused', 'Ended']);
    const apply = [...element().querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === 'Apply',
    );
    expect(apply?.disabled).toBe(true);
    options[0].checked = true;
    options[0].dispatchEvent(new Event('change'));
    options[1].checked = true;
    options[1].dispatchEvent(new Event('change'));
    settle(fixture);
    expect(apply?.disabled).toBe(false);
    apply?.click();
    settle(fixture);
    expect(applied).toEqual([
      { field: 'status', values: ['active', 'paused'] },
    ]);
    expect(closed()).toBe(1);
  });

  it('narrows the field suggestions as the person types and picks with ArrowDown', async () => {
    const { fixture, element } = setup();
    await open(fixture, element);
    const combobox =
      element().querySelector<HTMLInputElement>('[role="combobox"]')!;
    combobox.value = 'cre';
    combobox.dispatchEvent(new Event('input'));
    settle(fixture);
    const found = [...element().querySelectorAll('[role="option"]')];
    expect(found.map((option) => option.textContent?.trim())).toEqual([
      'Created by',
    ]);
    combobox.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    combobox.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    settle(fixture);
    expect(element().querySelector('input[type="search"]')).not.toBeNull();
  });

  it('searches people, selects one, and applies Created by', async () => {
    const loaders: string[] = [];
    const requesters = vi.fn(async (query: string) => {
      loaders.push(query);
      return query ? [dana] : [];
    });
    const { fixture, applied, element, closed } = setup(requesters);
    await open(fixture, element);
    const combobox =
      element().querySelector<HTMLInputElement>('[role="combobox"]')!;
    combobox.value = 'Created by';
    combobox.dispatchEvent(new Event('input'));
    settle(fixture);
    element().querySelector<HTMLElement>('[role="option"]')?.click();
    settle(fixture);
    await fixture.whenStable();
    settle(fixture);
    expect(requesters).toHaveBeenCalledWith('');
    expect(element().textContent).toContain('No requesters match.');
    const search = element().querySelector<HTMLInputElement>(
      'input[type="search"]',
    )!;
    search.value = 'dan';
    search.dispatchEvent(new Event('input'));
    settle(fixture);
    await fixture.whenStable();
    settle(fixture);
    expect(loaders).toEqual(['', 'dan']);
    const person =
      element().querySelector<HTMLButtonElement>('.people button')!;
    expect(person.textContent?.trim()).toBe('Dana Whitfield');
    person.click();
    settle(fixture);
    expect(person.getAttribute('aria-pressed')).toBe('true');
    const apply = [...element().querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === 'Apply',
    );
    apply?.click();
    settle(fixture);
    expect(applied).toEqual([
      { field: 'createdBy', id: dana.id, displayName: 'Dana Whitfield' },
    ]);
    expect(closed()).toBe(1);
  });

  it('shows a requesters failure without enabling Apply', async () => {
    const { fixture, element } = setup(async () => null);
    await open(fixture, element);
    const combobox =
      element().querySelector<HTMLInputElement>('[role="combobox"]')!;
    combobox.value = 'Created by';
    combobox.dispatchEvent(new Event('input'));
    settle(fixture);
    element().querySelector<HTMLElement>('[role="option"]')?.click();
    settle(fixture);
    await fixture.whenStable();
    settle(fixture);
    expect(element().textContent).toContain('Requesters are unavailable.');
    const apply = [...element().querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === 'Apply',
    );
    expect(apply?.disabled).toBe(true);
  });

  it('closes with Escape and returns focus to Add a filter', async () => {
    const { fixture, element, closed } = setup();
    await open(fixture, element);
    element()
      .querySelector('[role="combobox"]')
      ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    settle(fixture);
    await fixture.whenStable();
    settle(fixture);
    expect(closed()).toBe(1);
    expect(element().querySelector('[role="combobox"]')).toBeNull();
    expect(document.activeElement?.textContent).toContain('Add a filter');
  });

  it('edits an applied filter and emits the replacement', async () => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({});
    const fixture = TestBed.createComponent(ScheduleFilterEditor);
    fixture.componentRef.setInput('requesters', async () => []);
    fixture.componentRef.setInput('editing', {
      field: 'status',
      values: ['active'],
    } satisfies ScheduleFilter);
    const applied: ScheduleFilter[] = [];
    fixture.componentInstance.applied.subscribe((filter) =>
      applied.push(filter),
    );
    settle(fixture);
    const checks = [
      ...(
        fixture.nativeElement as HTMLElement
      ).querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    ];
    expect(checks.map((input) => input.checked)).toEqual([true, false, false]);
    checks[1].checked = true;
    checks[1].dispatchEvent(new Event('change'));
    settle(fixture);
    const apply = [...fixture.nativeElement.querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === 'Apply',
    );
    apply?.click();
    settle(fixture);
    expect(applied).toEqual([
      { field: 'status', values: ['active', 'paused'] },
    ]);
  });
});
