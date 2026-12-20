import { TestBed } from '@angular/core/testing';
import type { AuditRecordPerson } from '@campus/application-contracts';
import { expect, it } from 'vitest';
import { AuditFilterEditor, type AuditPeopleLoader } from './audit-filter';
import {
  auditFilterLabel,
  type AuditFilter,
} from './audit-fields';
import { auditRecordsPath } from './audit-reader';

const people: AuditRecordPerson[] = [
  {
    principalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    displayName: 'Review administrator',
  },
  {
    principalId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    displayName: 'Lee Tran',
  },
];

function setup(peopleLoader: AuditPeopleLoader = async () => people) {
  const fixture = TestBed.createComponent(AuditFilterEditor);
  fixture.componentRef.setInput('people', peopleLoader);
  const applied: AuditFilter[] = [];
  let closed = 0;
  fixture.componentInstance.applied.subscribe((filter) => applied.push(filter));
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
  const start = (text = '') => {
    click(element.querySelector('.add-filter'));
    if (text) type('[role="combobox"]', text);
  };
  const chooseField = (label: string) =>
    click(
      [...element.querySelectorAll('[role="option"]')].find(
        (option) => option.textContent?.trim() === label,
      ) ?? null,
    );
  const check = (label: string) =>
    click(
      [...element.querySelectorAll('label')]
        .find((candidate) => candidate.textContent?.trim() === label)!
        .querySelector('input'),
    );
  const settle = async () => {
    for (let index = 0; index < 10; index++) await Promise.resolve();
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
    chooseField,
    check,
    settle,
    render,
  };
}

it('offers the six owner-labelled filter fields', () => {
  const { options, start } = setup();
  start();
  expect(options()).toEqual([
    'Jobs or actions',
    'Entity type',
    'Entity ID',
    'Date range',
    'Job owner',
    'Action type',
  ]);
});

it('names one suggestion in the singular', () => {
  const { element, start } = setup();
  start('job owner');
  expect(element.querySelector('p.visually-hidden')?.textContent?.trim()).toBe(
    '1 suggestion',
  );
});

it('applies a Jobs or actions choice', () => {
  const { applied, button, check, chooseField, start } = setup();
  start();
  chooseField('Jobs or actions');
  expect(button('Apply').disabled).toBe(true);
  check('Jobs');
  button('Apply').click();
  expect(applied).toEqual([{ field: 'source', value: 'jobs' }]);
});

it('offers Device and User in the Entity type filter', () => {
  const { applied, button, check, chooseField, element, start } = setup();
  start();
  chooseField('Entity type');
  expect(
    [...element.querySelectorAll('fieldset label')].map((label) =>
      label.textContent?.trim(),
    ),
  ).toEqual(['Device', 'User']);
  check('User');
  button('Apply').click();
  expect(applied).toEqual([{ field: 'entityType', value: 'user' }]);
});

it('applies an Entity ID exactly as typed', () => {
  const { applied, button, chooseField, start, type } = setup();
  start();
  chooseField('Entity ID');
  expect(button('Apply').disabled).toBe(true);
  type('input[type="text"]', '  5CDHZNHYAH  ');
  button('Apply').click();
  expect(applied).toEqual([{ field: 'entityId', value: '  5CDHZNHYAH  ' }]);
});

it('validates an Entity ID without rewriting it', () => {
  const { applied, button, chooseField, start, type } = setup();
  start();
  chooseField('Entity ID');
  type('input[type="text"]', '   ');
  expect(button('Apply').disabled).toBe(true);
  type('input[type="text"]', 'x'.repeat(201));
  expect(button('Apply').disabled).toBe(true);
  type('input[type="text"]', ' 5CDHZNHYAH ');
  expect(button('Apply').disabled).toBe(false);
  button('Apply').click();
  expect(applied).toEqual([{ field: 'entityId', value: ' 5CDHZNHYAH ' }]);
});

it('sends the typed Entity ID and its entityType in the request', () => {
  const { applied, button, chooseField, start, type } = setup();
  start();
  chooseField('Entity ID');
  type('input[type="text"]', '  5CDHZNHYAH  ');
  button('Apply').click();
  expect(applied).toEqual([{ field: 'entityId', value: '  5CDHZNHYAH  ' }]);
  expect(auditFilterLabel(applied[0])).toBe('Entity ID:   5CDHZNHYAH  ');

  const defaulted = new URL(
    auditRecordsPath(applied, null),
    'http://example.test',
  );
  expect(defaulted.searchParams.get('entityId')).toBe('  5CDHZNHYAH  ');
  expect(defaulted.searchParams.get('entityType')).toBe('device');

  const explicit = new URL(
    auditRecordsPath(
      [{ field: 'entityType', value: 'user' }, ...applied],
      null,
    ),
    'http://example.test',
  );
  expect(explicit.searchParams.get('entityId')).toBe('  5CDHZNHYAH  ');
  expect(explicit.searchParams.get('entityType')).toBe('user');
});

it('applies a date-time range and rejects a reversed range', () => {
  const { applied, button, chooseField, element, render, start } = setup();
  start();
  chooseField('Date range');
  const [from, to] = element.querySelectorAll<HTMLInputElement>(
    'input[type="datetime-local"]',
  );
  from.value = '2026-12-15T00:00';
  from.dispatchEvent(new Event('input'));
  render();
  to.value = '2026-12-14T23:59';
  to.dispatchEvent(new Event('input'));
  render();
  expect(button('Apply').disabled).toBe(true);
  expect(element.textContent).toContain('The start must be before the end.');
  to.value = '2026-12-19T23:59';
  to.dispatchEvent(new Event('input'));
  render();
  button('Apply').click();
  const filter = applied[0];
  expect(filter.field).toBe('dateRange');
  if (filter.field !== 'dateRange') return;
  expect(new Date(filter.from!).getTime()).toBe(
    new Date('2026-12-15T00:00').getTime(),
  );
  expect(new Date(filter.to!).getTime()).toBe(
    new Date('2026-12-19T23:59').getTime(),
  );
});

it('reads people for the Job owner autocomplete', async () => {
  let query = '';
  const loader = async (value: string) => {
    query = value;
    return people;
  };
  const { applied, button, chooseField, element, render, settle, start, type } =
    setup(loader);
  start();
  chooseField('Job owner');
  await settle();
  expect(query).toBe('');
  expect(
    [...element.querySelectorAll('.people button')].map((candidate) =>
      candidate.textContent?.trim(),
    ),
  ).toEqual(['Review administrator', 'Lee Tran']);
  type('input[type="search"]', 'Lee');
  await settle();
  expect(query).toBe('Lee');
  const lee = [...element.querySelectorAll('.people button')].find(
    (candidate) => candidate.textContent?.trim() === 'Lee Tran',
  ) as HTMLButtonElement;
  lee.click();
  render();
  expect(button('Apply').disabled).toBe(false);
  button('Apply').click();
  expect(applied).toEqual([
    {
      field: 'owner',
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      displayName: 'Lee Tran',
    },
  ]);
});

it('reports unavailable people without closing the editor', async () => {
  const { chooseField, element, settle, start } = setup(async () => null);
  start();
  chooseField('Job owner');
  await settle();
  expect(element.textContent).toContain('People are unavailable.');
  expect(element.querySelector('[role="dialog"]')).not.toBeNull();
});

it('reports no matching people', async () => {
  const { chooseField, element, settle, start } = setup(async () => []);
  start();
  chooseField('Job owner');
  await settle();
  expect(element.textContent).toContain('No people match.');
  expect(element.querySelector('[role="dialog"]')).not.toBeNull();
});

it('applies three Action type events as the event names', () => {
  const { applied, button, check, chooseField, start } = setup();
  start();
  chooseField('Action type');
  expect(button('Apply').disabled).toBe(true);
  check('Permissions changed');
  check('Role changed');
  check('Assignment changed');
  button('Apply').click();
  expect(applied).toEqual([
    {
      field: 'actionType',
      values: ['grants-changed', 'role-changed', 'assignment-changed'],
    },
  ]);
});

it('labels the schedule event as Schedule changed in Action type', () => {
  const { chooseField, element, start } = setup();
  start();
  chooseField('Action type');
  expect(
    [...element.querySelectorAll('fieldset label')].map((label) =>
      label.textContent?.trim(),
    ),
  ).toContain('Schedule changed');
});

it('prefills the editor of an existing chip', () => {
  const { applied, button, fixture, render } = setup();
  fixture.componentRef.setInput('editing', {
    field: 'source',
    value: 'actions',
  });
  render();
  expect(
    fixture.nativeElement
      .querySelector('[role="dialog"] h2')
      ?.textContent?.trim(),
  ).toBe('Jobs or actions');
  button('Apply').click();
  expect(applied).toEqual([{ field: 'source', value: 'actions' }]);
});

it('closes on Escape without applying and returns focus to the trigger', async () => {
  const { applied, closed, element, fixture, render, start } = setup();
  start();
  element
    .querySelector('[role="combobox"]')!
    .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  render();
  await fixture.whenStable();
  expect(applied).toEqual([]);
  expect(closed()).toBe(1);
  expect(element.querySelector('.add-filter')).not.toBeNull();
  expect(document.activeElement?.textContent?.trim()).toContain('Add a filter');
});
