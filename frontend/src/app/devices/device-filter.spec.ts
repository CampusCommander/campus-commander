import { TestBed } from '@angular/core/testing';
import type {
  DeviceOrgUnit,
  DevicePredicate,
} from '@campus/application-contracts';
import { dateInputToIso } from './device-fields';
import { DeviceFilter } from './device-filter';

function setup(orgUnits: DeviceOrgUnit[] = []) {
  const fixture = TestBed.createComponent(DeviceFilter);
  fixture.componentRef.setInput('orgUnits', orgUnits);
  const applied: DevicePredicate[] = [];
  let closed = 0;
  fixture.componentInstance.applied.subscribe((predicate) =>
    applied.push(predicate),
  );
  fixture.componentInstance.closed.subscribe(() => closed++);
  fixture.detectChanges();
  const element: HTMLElement = fixture.nativeElement;
  const render = () => fixture.detectChanges();
  const type = (selector: string, value: string) => {
    const input = element.querySelector<HTMLInputElement>(selector)!;
    input.value = value;
    input.dispatchEvent(new Event('input'));
    render();
  };
  const click = (target: Element | null) => {
    (target as HTMLElement).click();
    render();
  };
  const button = (name: string) =>
    [...element.querySelectorAll('button')].find(
      (candidate) => candidate.textContent?.trim() === name,
    )!;
  const options = () =>
    [...element.querySelectorAll('[role="option"]')].map((option) =>
      option.textContent?.trim(),
    );
  const start = (text: string) => {
    click(element.querySelector('.add-filter'));
    type('[role="combobox"]', text);
  };
  const select = (value: string) => {
    const control = element.querySelector<HTMLSelectElement>('select')!;
    control.value = value;
    control.dispatchEvent(new Event('change'));
    render();
  };
  const setDate = (index: number, value: string) => {
    const input =
      element.querySelectorAll<HTMLInputElement>('input[type="date"]')[index];
    input.value = value;
    input.dispatchEvent(new Event('input'));
    render();
  };
  return {
    fixture,
    element,
    applied,
    closed: () => closed,
    type,
    click,
    button,
    options,
    start,
    select,
    setDate,
    render,
  };
}

it('lists matched fields before shortcut matches', () => {
  const { element, options, start } = setup();
  start('asset');
  expect(
    [...element.querySelectorAll('.group-label')].map((label) =>
      label.textContent?.trim(),
    ),
  ).toEqual(['Matched fields', 'Shortcut matches']);
  expect(options()).toEqual([
    'Asset tag',
    'Asset tag contains "asset"',
    'Serial contains "asset"',
  ]);
});

it('opens a prefilled editor for a shortcut and applies only on Apply', () => {
  const { element, applied, click, button, start } = setup();
  start('HS-04');
  click(element.querySelectorAll('[role="option"]')[0]);
  expect(applied).toEqual([]);
  expect(element.querySelector('h2')?.textContent?.trim()).toBe('Asset tag');
  expect(
    element.querySelector<HTMLInputElement>('input[type="text"]')?.value,
  ).toBe('HS-04');
  click(button('Apply'));
  expect(applied).toEqual([
    { field: 'assetTag', operator: 'contains', value: 'HS-04' },
  ]);
  expect(element.querySelector('.add-filter')).not.toBeNull();
});

it('keeps Apply disabled for blank text', () => {
  const { element, type, click, button, start } = setup();
  start('serial');
  click(element.querySelectorAll('[role="option"]')[0]);
  type('input[type="text"]', '   ');
  expect(button('Apply').disabled).toBe(true);
});

it('selects suggestions with the keyboard', () => {
  const { element, applied, click, button, start, render } = setup();
  start('asset');
  const combobox =
    element.querySelector<HTMLInputElement>('[role="combobox"]')!;
  combobox.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
  render();
  expect(combobox.getAttribute('aria-activedescendant')).toBe(
    element.querySelectorAll('[role="option"]')[1].id,
  );
  combobox.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
  render();
  click(button('Apply'));
  expect(applied).toEqual([
    { field: 'assetTag', operator: 'contains', value: 'asset' },
  ]);
});

it('applies the chosen battery classes', () => {
  const { element, applied, click, button, start } = setup();
  start('batt');
  click(element.querySelectorAll('[role="option"]')[0]);
  const box = (label: string) =>
    [...element.querySelectorAll('label')]
      .find((candidate) => candidate.textContent?.trim() === label)!
      .querySelector('input');
  click(box('Replace soon'));
  click(box('No battery report'));
  click(button('Apply'));
  expect(applied).toEqual([
    { field: 'battery', operator: 'is', values: ['replace-soon', 'no-report'] },
  ]);
});

it('applies the chosen statuses', () => {
  const { element, applied, click, button, start } = setup();
  start('status');
  click(element.querySelectorAll('[role="option"]')[0]);
  expect(element.querySelector('h2')?.textContent?.trim()).toBe('Status');
  const box = (label: string) =>
    [...element.querySelectorAll('label')]
      .find((candidate) => candidate.textContent?.trim() === label)!
      .querySelector('input');
  expect(
    [...element.querySelectorAll('legend')].map((legend) =>
      legend.textContent?.trim(),
    ),
  ).toEqual(['Device status']);
  click(box('Disabled'));
  click(box('Deprovisioned'));
  click(button('Apply'));
  expect(applied).toEqual([
    { field: 'status', operator: 'is', values: ['DISABLED', 'DEPROVISIONED'] },
  ]);
});

it('reopens a status chip with its values checked', () => {
  const fixture = TestBed.createComponent(DeviceFilter);
  fixture.componentRef.setInput('editing', {
    field: 'status',
    operator: 'is',
    values: ['DISABLED'],
  });
  fixture.detectChanges();
  const element: HTMLElement = fixture.nativeElement;
  const boxes = [
    ...element.querySelectorAll<HTMLInputElement>('fieldset input'),
  ];
  expect(boxes.map((input) => input.checked)).toEqual([false, true, false]);
  const apply = [...element.querySelectorAll('button')].find(
    (candidate) => candidate.textContent?.trim() === 'Apply',
  )!;
  expect(apply.disabled).toBe(false);
});

it('applies an organization unit with the units inside it', () => {
  const { element, applied, click, button, start } = setup([
    { path: '/School A', devices: 5 },
    { path: '/School A/Library', devices: 3 },
    { path: '/School B', devices: 4 },
  ]);
  start('organ');
  click(element.querySelectorAll('[role="option"]')[0]);
  const labels = [...element.querySelectorAll('.unit')].map((unit) =>
    unit.textContent?.trim(),
  );
  expect(labels).toEqual([
    'All organization units',
    'School A',
    'Library',
    'School B',
  ]);
  const boxes = () => [
    ...element.querySelectorAll<HTMLInputElement>('.unit input'),
  ];
  expect(button('Apply').disabled).toBe(true);
  click(boxes()[1]);
  expect(boxes().map((box) => box.checked)).toEqual([false, true, true, false]);
  expect(boxes()[0].indeterminate).toBe(true);
  click(button('Apply'));
  expect(applied).toEqual([
    {
      field: 'orgUnitPath',
      operator: 'in',
      values: ['/School A', '/School A/Library'],
    },
  ]);
});

it('closes on Escape without applying', () => {
  const { element, applied, closed, start, render } = setup();
  start('model');
  element
    .querySelector('[role="combobox"]')!
    .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  render();
  expect(applied).toEqual([]);
  expect(closed()).toBe(1);
  expect(element.querySelector('[role="combobox"]')).toBeNull();
  expect(element.querySelector('.add-filter')).not.toBeNull();
});

it('moves focus into the editor after choosing a field', async () => {
  const { element, click, start, fixture } = setup();
  start('model');
  click(element.querySelectorAll('[role="option"]')[0]);
  await fixture.whenStable();
  expect(document.activeElement).toBe(element.querySelector('.editor select'));
});

it('offers five contact date operators', () => {
  const { element, click, start } = setup();
  start('contact');
  click(element.querySelectorAll('[role="option"]')[0]);
  expect(element.querySelector('h2')?.textContent?.trim()).toBe(
    'Device contact',
  );
  expect(
    [...element.querySelectorAll('select option')].map((option) =>
      option.textContent?.trim(),
    ),
  ).toEqual([
    'Before',
    'On or after',
    'Between',
    'Is empty',
    'Before or empty',
  ]);
});

it('applies a Between contact range from two labelled dates', () => {
  const { element, applied, click, button, start, select, setDate } = setup();
  start('contact');
  click(element.querySelectorAll('[role="option"]')[0]);
  select('between');
  const dates = [
    ...element.querySelectorAll<HTMLInputElement>('input[type="date"]'),
  ];
  expect(
    dates.map((input) => input.closest('label')?.textContent?.trim()),
  ).toEqual(['On or after', 'Before']);
  expect(button('Apply').disabled).toBe(true);
  setDate(0, '2026-11-02');
  setDate(1, '2026-11-09');
  click(button('Apply'));
  expect(applied).toEqual([
    {
      field: 'lastContact',
      operator: 'between',
      after: dateInputToIso('2026-11-02'),
      before: dateInputToIso('2026-11-09'),
    },
  ]);
});

it('applies an empty contact filter without a date', () => {
  const { element, applied, click, button, start, select } = setup();
  start('contact');
  click(element.querySelectorAll('[role="option"]')[0]);
  select('isEmpty');
  expect(element.querySelectorAll('input[type="date"]')).toHaveLength(0);
  expect(button('Apply').disabled).toBe(false);
  click(button('Apply'));
  expect(applied).toEqual([{ field: 'lastContact', operator: 'isEmpty' }]);
});

it('applies a before-or-empty contact filter with its date', () => {
  const { element, applied, click, button, start, select, setDate } = setup();
  start('contact');
  click(element.querySelectorAll('[role="option"]')[0]);
  select('beforeOrEmpty');
  expect(
    [...element.querySelectorAll<HTMLInputElement>('input[type="date"]')].map(
      (input) => input.closest('label')?.textContent?.trim(),
    ),
  ).toEqual(['Date']);
  setDate(0, '2026-11-02');
  click(button('Apply'));
  expect(applied).toEqual([
    {
      field: 'lastContact',
      operator: 'beforeOrEmpty',
      value: dateInputToIso('2026-11-02'),
    },
  ]);
});

it('offers four Auto-update expiration date operators', () => {
  const { element, click, start } = setup();
  start('auto-update');
  click(element.querySelectorAll('[role="option"]')[0]);
  expect(element.querySelector('h2')?.textContent?.trim()).toBe(
    'Auto-update expiration',
  );
  expect(
    [...element.querySelectorAll('select option')].map((option) =>
      option.textContent?.trim(),
    ),
  ).toEqual(['Before', 'On or after', 'Between', 'Is empty']);
});

it('applies a calendar date without a time zone shift', () => {
  const { element, applied, click, button, start, setDate } = setup();
  start('auto-update');
  click(element.querySelectorAll('[role="option"]')[0]);
  setDate(0, '2030-06-30');
  expect(button('Apply').disabled).toBe(false);
  click(button('Apply'));
  expect(applied).toEqual([
    { field: 'autoUpdateThrough', operator: 'before', value: '2030-06-30' },
  ]);
});

it('applies calendar dates that a local clock skips or reads below year 100', () => {
  // The ordinary date is the control: the same editor path accepts it too.
  for (const value of ['2011-12-30', '0099-06-30', '2030-06-30']) {
    const { fixture, element, applied, click, button, start, setDate } =
      setup();
    start('auto-update');
    click(element.querySelectorAll('[role="option"]')[0]);
    setDate(0, value);
    expect(button('Apply').disabled).toBe(false);
    click(button('Apply'));
    expect(applied).toEqual([
      { field: 'autoUpdateThrough', operator: 'before', value },
    ]);
    fixture.destroy();
  }
});

it('reopens each Auto-update expiration chip with its operator and dates', () => {
  const cases: Extract<DevicePredicate, { field: 'autoUpdateThrough' }>[] = [
    { field: 'autoUpdateThrough', operator: 'before', value: '2030-06-30' },
    { field: 'autoUpdateThrough', operator: 'after', value: '2028-02-29' },
    // A skipped local day and a year below 100 reopen and reapply unchanged.
    { field: 'autoUpdateThrough', operator: 'before', value: '2011-12-30' },
    { field: 'autoUpdateThrough', operator: 'before', value: '0099-06-30' },
    {
      field: 'autoUpdateThrough',
      operator: 'between',
      after: '2026-11-30',
      before: '2028-02-29',
    },
    { field: 'autoUpdateThrough', operator: 'isEmpty' },
  ];
  for (const predicate of cases) {
    const fixture = TestBed.createComponent(DeviceFilter);
    fixture.componentRef.setInput('editing', predicate);
    fixture.detectChanges();
    fixture.detectChanges();
    const element: HTMLElement = fixture.nativeElement;
    const applied: DevicePredicate[] = [];
    fixture.componentInstance.applied.subscribe((value) => applied.push(value));
    expect(element.querySelector<HTMLSelectElement>('select')?.value).toBe(
      predicate.operator,
    );
    const dates = [
      ...element.querySelectorAll<HTMLInputElement>('input[type="date"]'),
    ];
    if (predicate.operator === 'between')
      expect(dates.map((input) => input.value)).toEqual([
        '2026-11-30',
        '2028-02-29',
      ]);
    else if (predicate.operator === 'isEmpty') expect(dates).toHaveLength(0);
    else expect(dates.map((input) => input.value)).toEqual([predicate.value]);
    const apply = [...element.querySelectorAll('button')].find(
      (candidate) => candidate.textContent?.trim() === 'Apply',
    )!;
    expect(apply.disabled).toBe(false);
    apply.click();
    fixture.detectChanges();
    expect(applied).toEqual([predicate]);
    fixture.destroy();
  }
});

it('names one suggestion in the singular', () => {
  const { fixture, element, render, start, type } = setup();
  start('asset');
  // A typed query always adds the two shortcut rows, so a count of one cannot be reached
  // through the entry field. Replace the count source, then type again so the view refreshes
  // from a signal that it tracks.
  const instance = fixture.componentInstance as unknown as {
    suggestions: unknown;
  };
  Object.defineProperty(instance, 'suggestions', {
    configurable: true,
    value: () => [{ id: 'one', label: 'Asset tag' }],
  });
  type('[role="combobox"]', 'asse');
  render();
  expect(
    element.querySelector('p.visually-hidden')?.textContent?.trim(),
  ).toBe('1 suggestion');
});

it('names several suggestions with the plural noun', () => {
  const { element, start } = setup();
  start('asset');
  expect(
    element.querySelector('p.visually-hidden')?.textContent?.trim(),
  ).toBe('3 suggestions');
});

it('reopens each new contact chip with its operator and dates', () => {
  const cases: DevicePredicate[] = [
    {
      field: 'lastContact',
      operator: 'between',
      after: dateInputToIso('2026-11-02')!,
      before: dateInputToIso('2026-11-09')!,
    },
    { field: 'lastContact', operator: 'isEmpty' },
    {
      field: 'lastContact',
      operator: 'beforeOrEmpty',
      value: dateInputToIso('2026-11-02')!,
    },
  ];
  for (const predicate of cases) {
    const fixture = TestBed.createComponent(DeviceFilter);
    fixture.componentRef.setInput('editing', predicate);
    fixture.detectChanges();
    // The editing input opens the editor in an effect, so the bound controls settle one pass later.
    fixture.detectChanges();
    const element: HTMLElement = fixture.nativeElement;
    const applied: DevicePredicate[] = [];
    fixture.componentInstance.applied.subscribe((value) => applied.push(value));
    expect(element.querySelector<HTMLSelectElement>('select')?.value).toBe(
      predicate.operator,
    );
    const dates = [
      ...element.querySelectorAll<HTMLInputElement>('input[type="date"]'),
    ];
    if (predicate.operator === 'between')
      expect(dates.map((input) => input.value)).toEqual([
        '2026-11-02',
        '2026-11-09',
      ]);
    else if (predicate.operator === 'isEmpty') expect(dates).toHaveLength(0);
    else expect(dates.map((input) => input.value)).toEqual(['2026-11-02']);
    const apply = [...element.querySelectorAll('button')].find(
      (candidate) => candidate.textContent?.trim() === 'Apply',
    )!;
    expect(apply.disabled).toBe(false);
    apply.click();
    fixture.detectChanges();
    expect(applied).toEqual([predicate]);
    fixture.destroy();
  }
});
