import type { DevicePredicate } from '@campus/application-contracts';
import {
  canonicalPredicates,
  filterModelFromPredicates,
  filterModelUpdate,
  orgUnitTreePath,
  predicatesFromFilterModel,
} from './device-filter-model';

const day = new Date(2026, 9, 1).toISOString();
const predicates: DevicePredicate[] = [
  { field: 'serialNumber', operator: 'equals', value: 'C0A1-0001' },
  { field: 'status', operator: 'is', values: ['DISABLED', 'DEPROVISIONED'] },
  { field: 'assetTag', operator: 'startsWith', value: 'HS-04' },
  { field: 'orgUnitPath', operator: 'in', values: ['/School A'] },
  { field: 'battery', operator: 'is', values: ['replace-soon', 'no-report'] },
  { field: 'lastContact', operator: 'after', value: day },
  { field: 'notes', operator: 'isEmpty' },
];

it('round-trips every filter type through the grid filter model', () => {
  const model = filterModelFromPredicates(predicates);
  expect(model['assetTag']).toEqual({
    filterType: 'text',
    type: 'startsWith',
    filter: 'HS-04',
  });
  expect(model['notes']).toEqual({ filterType: 'text', type: 'blank' });
  expect(model['battery']).toEqual({
    filterType: 'set',
    values: ['replace-soon', 'no-report'],
  });
  expect(model['status']).toEqual({
    filterType: 'set',
    values: ['DISABLED', 'DEPROVISIONED'],
  });
  expect(model['lastContact']).toEqual({
    filterType: 'date',
    type: 'after',
    dateFrom: '2026-10-01 00:00:00',
    dateTo: null,
  });
  expect(predicatesFromFilterModel(model)).toEqual(predicates);
});

it('orders predicates by column and keeps one filter per field', () => {
  expect(
    canonicalPredicates([
      { field: 'notes', operator: 'isEmpty' },
      { field: 'model', operator: 'contains', value: 'Lenovo' },
      { field: 'model', operator: 'contains', value: 'Dell' },
    ]),
  ).toEqual([
    { field: 'model', operator: 'contains', value: 'Dell' },
    { field: 'notes', operator: 'isEmpty' },
  ]);
});

it('round-trips the new contact date types through the grid filter model', () => {
  const day = (month: number, dayOfMonth: number) =>
    new Date(2026, month - 1, dayOfMonth).toISOString();
  const cases: DevicePredicate[] = [
    {
      field: 'lastContact',
      operator: 'between',
      after: day(11, 2),
      before: day(11, 9),
    },
    { field: 'lastContact', operator: 'isEmpty' },
    { field: 'lastContact', operator: 'beforeOrEmpty', value: day(11, 2) },
  ];
  for (const predicate of cases)
    expect(
      predicatesFromFilterModel(filterModelFromPredicates([predicate])),
    ).toEqual([predicate]);
  expect(filterModelFromPredicates([cases[0]])['lastContact']).toEqual({
    filterType: 'date',
    type: 'inRange',
    dateFrom: '2026-11-02 00:00:00',
    dateTo: '2026-11-09 00:00:00',
  });
  expect(filterModelFromPredicates([cases[1]])['lastContact']).toEqual({
    filterType: 'date',
    type: 'blank',
  });
  expect(filterModelFromPredicates([cases[2]])['lastContact']).toEqual({
    filterType: 'date',
    type: 'beforeOrEmpty',
    dateFrom: '2026-11-02 00:00:00',
    dateTo: null,
  });
});

it('round-trips the auto-update date types as calendar dates', () => {
  const cases: DevicePredicate[] = [
    { field: 'autoUpdateThrough', operator: 'before', value: '2030-06-30' },
    { field: 'autoUpdateThrough', operator: 'after', value: '2028-02-29' },
    {
      field: 'autoUpdateThrough',
      operator: 'between',
      after: '2026-11-30',
      before: '2028-02-29',
    },
    { field: 'autoUpdateThrough', operator: 'isEmpty' },
  ];
  for (const predicate of cases)
    expect(
      predicatesFromFilterModel(filterModelFromPredicates([predicate])),
    ).toEqual([predicate]);
  // The grid model keeps the day. No time zone moves it to the day before.
  expect(filterModelFromPredicates([cases[0]])['autoUpdateThrough']).toEqual({
    filterType: 'date',
    type: 'before',
    dateFrom: '2030-06-30 00:00:00',
    dateTo: null,
  });
  expect(filterModelFromPredicates([cases[2]])['autoUpdateThrough']).toEqual({
    filterType: 'date',
    type: 'inRange',
    dateFrom: '2026-11-30 00:00:00',
    dateTo: '2028-02-29 00:00:00',
  });
  expect(filterModelFromPredicates([cases[3]])['autoUpdateThrough']).toEqual({
    filterType: 'date',
    type: 'blank',
  });
  // The model that the grid sends back keeps the same four predicates.
  expect(
    predicatesFromFilterModel({
      autoUpdateThrough: {
        filterType: 'date',
        type: 'inRange',
        dateFrom: '2026-11-30 00:00:00',
        dateTo: '2028-02-29 00:00:00',
      },
    }),
  ).toEqual([cases[2]]);
});

it('round-trips calendar dates that a local clock skips or reads below year 100', () => {
  const cases: DevicePredicate[] = [
    // Pacific/Apia skipped this day when it moved across the date line.
    { field: 'autoUpdateThrough', operator: 'before', value: '2011-12-30' },
    // A Date constructor reads year 99 as 1999; the contract reads the string.
    { field: 'autoUpdateThrough', operator: 'after', value: '0099-06-30' },
    // Ordinary-date control.
    { field: 'autoUpdateThrough', operator: 'before', value: '2030-06-30' },
  ];
  for (const predicate of cases)
    expect(
      predicatesFromFilterModel(filterModelFromPredicates([predicate])),
    ).toEqual([predicate]);
});

it('treats an empty model as no filters and an empty set as no matches', () => {
  expect(predicatesFromFilterModel(null)).toEqual([]);
  expect(predicatesFromFilterModel({})).toEqual([]);
  expect(
    predicatesFromFilterModel({ battery: { filterType: 'set', values: [] } }),
  ).toEqual([{ field: 'battery', operator: 'is', values: [] }]);
});

it('refuses filters the device query cannot express', () => {
  const text = (type: string, filter: string) => ({
    model: { filterType: 'text', type, filter },
  });
  expect(() =>
    predicatesFromFilterModel({
      details: { filterType: 'text', type: 'contains', filter: 'x' },
    }),
  ).toThrow();
  expect(() => predicatesFromFilterModel(text('notContains', 'x'))).toThrow();
  expect(() =>
    predicatesFromFilterModel(text('contains', 'x'.repeat(257))),
  ).toThrow();
});

it('updates the grid only when the chips differ from its filters', () => {
  const chips: DevicePredicate[] = [{ field: 'notes', operator: 'isEmpty' }];
  const model = filterModelFromPredicates(chips);
  expect(filterModelUpdate(model, chips)).toBeNull();
  expect(filterModelUpdate({}, chips)).toEqual(model);
  expect(filterModelUpdate(model, [])).toEqual({});
});

it('places organization units under the root of the filter tree', () => {
  expect(orgUnitTreePath('/')).toEqual(['/']);
  expect(orgUnitTreePath('/School A/Library')).toEqual([
    '/',
    'School A',
    'Library',
  ]);
});
