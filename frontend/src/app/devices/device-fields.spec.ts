import type {
  DeviceFleetCountKey,
  DevicePredicate,
  DeviceSyncFailure,
} from '@campus/application-contracts';
import {
  deviceDrillThroughSchema,
  deviceFleetStatusLink,
  expandDeviceDrillThrough,
} from '@campus/application-contracts';
import {
  AUTO_UPDATE_DATE_OPERATORS,
  batteryText,
  calendarDateText,
  chipLabel,
  dateInputToCalendarDate,
  dateInputToIso,
  dateInputValue,
  DEVICE_FIELDS,
  groupLabel,
  orgUnitOptions,
  relativeTime,
  shortcutLabel,
  statusText,
  suggestions,
  syncFailureText,
  telemetryFailureText,
  unitCheck,
  unitsWithin,
  withUnit,
} from './device-fields';

describe('device fields', () => {
  it('labels each filter type the way the chips read', () => {
    const day = new Date(2026, 9, 1).toISOString();
    const cases: [DevicePredicate, string][] = [
      [
        { field: 'assetTag', operator: 'startsWith', value: 'HS-04' },
        'Asset tag starts with: HS-04',
      ],
      [{ field: 'notes', operator: 'isEmpty' }, 'Notes is empty'],
      [
        { field: 'serialNumber', operator: 'equals', value: 'C0A1' },
        'Serial is: C0A1',
      ],
      [
        { field: 'orgUnitPath', operator: 'in', values: ['/School A'] },
        'Organization unit · /School A',
      ],
      [
        {
          field: 'orgUnitPath',
          operator: 'in',
          values: ['/A', '/B', '/C', '/D'],
        },
        'Organization unit · 4 units',
      ],
      [{ field: 'battery', operator: 'is', values: [] }, 'Battery · none'],
      [
        {
          field: 'battery',
          operator: 'is',
          values: ['replace-soon', 'no-report'],
        },
        'Battery · Replace soon, No battery report',
      ],
      [{ field: 'status', operator: 'is', values: [] }, 'Status · none'],
      [
        {
          field: 'status',
          operator: 'is',
          values: ['DISABLED', 'DEPROVISIONED'],
        },
        'Status · Disabled, Deprovisioned',
      ],
      [
        { field: 'lastContact', operator: 'before', value: day },
        'Device contact before: Oct 1, 2026',
      ],
      [
        {
          field: 'lastContact',
          operator: 'between',
          after: new Date(2026, 8, 1).toISOString(),
          before: new Date(2026, 10, 2).toISOString(),
        },
        'Device contact between: Sep 1, 2026 and Nov 2, 2026',
      ],
      [
        { field: 'lastContact', operator: 'isEmpty' },
        'Device contact is empty',
      ],
      [
        {
          field: 'lastContact',
          operator: 'beforeOrEmpty',
          value: new Date(2026, 10, 2).toISOString(),
        },
        'Device contact before or empty: Nov 2, 2026',
      ],
      [
        {
          field: 'autoUpdateThrough',
          operator: 'before',
          value: '2026-11-30',
        },
        'Auto-update expiration before: Nov 30, 2026',
      ],
      [
        {
          field: 'autoUpdateThrough',
          operator: 'after',
          value: '2027-11-30',
        },
        'Auto-update expiration on or after: Nov 30, 2027',
      ],
      [
        {
          field: 'autoUpdateThrough',
          operator: 'between',
          after: '2026-11-30',
          before: '2028-02-29',
        },
        'Auto-update expiration between: Nov 30, 2026 and Feb 29, 2028',
      ],
      [
        { field: 'autoUpdateThrough', operator: 'isEmpty' },
        'Auto-update expiration is empty',
      ],
    ];
    for (const [predicate, label] of cases)
      expect(chipLabel(predicate)).toBe(label);
  });

  it('lists matched fields and identifier shortcuts for typed text', () => {
    const result = suggestions(' asset ');
    expect(result.fields.map((field) => field.label)).toEqual(['Asset tag']);
    expect(result.shortcuts.map(shortcutLabel)).toEqual([
      'Asset tag contains "asset"',
      'Serial contains "asset"',
    ]);
    const empty = suggestions('');
    expect(empty.fields).toHaveLength(11);
    expect(empty.shortcuts).toEqual([]);
  });

  it('places the optional Annotated user field directly after Asset tag', () => {
    const ids = DEVICE_FIELDS.map((field) => field.id);
    expect(
      DEVICE_FIELDS.find((field) => field.id === 'annotatedUser'),
    ).toMatchObject({
      label: 'Annotated user',
      kind: 'text',
      optional: true,
    });
    expect(ids.indexOf('annotatedUser')).toBe(ids.indexOf('assetTag') + 1);
  });

  it('offers Annotated user as a text filter with chip labels', () => {
    expect(suggestions('user').fields.map((field) => field.label)).toEqual([
      'Annotated user',
    ]);
    expect(
      chipLabel({
        field: 'annotatedUser',
        operator: 'contains',
        value: 'maya.chen@example.org',
      }),
    ).toBe('Annotated user contains: maya.chen@example.org');
    expect(chipLabel({ field: 'annotatedUser', operator: 'isEmpty' })).toBe(
      'Annotated user is empty',
    );
  });

  it('offers Auto-update expiration directly after Model with its four operators', () => {
    const ids = DEVICE_FIELDS.map((field) => field.id);
    expect(ids.indexOf('autoUpdateThrough')).toBe(ids.indexOf('model') + 1);
    expect(
      DEVICE_FIELDS.find((field) => field.id === 'autoUpdateThrough'),
    ).toMatchObject({
      label: 'Auto-update expiration',
      kind: 'date',
      optional: true,
      width: 230,
    });
    expect(
      AUTO_UPDATE_DATE_OPERATORS.map((operator) => operator.label),
    ).toEqual(['Before', 'On or after', 'Between', 'Is empty']);
  });

  it('writes a calendar date without a time zone shift', () => {
    expect(calendarDateText('2030-06-30')).toBe('Jun 30, 2030');
    expect(calendarDateText('2028-02-29')).toBe('Feb 29, 2028');
    expect(dateInputToCalendarDate('2030-06-30')).toBe('2030-06-30');
    // Pacific/Apia skipped 2011-12-30 when it moved across the date line.
    expect(dateInputToCalendarDate('2011-12-30')).toBe('2011-12-30');
    // A Date constructor reads year 99 as 1999; the contract reads the string.
    expect(dateInputToCalendarDate('0099-06-30')).toBe('0099-06-30');
    expect(dateInputToCalendarDate('2030-02-30')).toBeNull();
    expect(dateInputToCalendarDate('2030-06-30T00:00:00Z')).toBeNull();
    // A contact time keeps its local-midnight form.
    expect(dateInputToIso('2026-10-01')).toBe(
      new Date(2026, 9, 1).toISOString(),
    );
  });

  it('builds the organization unit tree with ancestors and search', () => {
    const units = [
      { path: '/School A/Library', devices: 3 },
      { path: '/School B', devices: 1 },
    ];
    expect(orgUnitOptions(units)).toEqual([
      { path: '/', label: 'All organization units', depth: 0 },
      { path: '/School A', label: 'School A', depth: 1 },
      { path: '/School A/Library', label: 'Library', depth: 2 },
      { path: '/School B', label: 'School B', depth: 1 },
    ]);
    expect(orgUnitOptions(units, 'library').map((unit) => unit.path)).toEqual([
      '/School A/Library',
    ]);
  });

  it('keeps an empty scoped list empty and omits the root at the district top', () => {
    expect(orgUnitOptions([], '', { top: null })).toEqual([]);
    const units = [
      { path: '/Schools/Smith/Staff', devices: 35 },
      { path: '/District Office', devices: 12 },
    ];
    const options = orgUnitOptions(units, '', { top: '/' });
    const labels = options.map((unit) => unit.label);
    expect(labels).not.toContain('All organization units');
    expect(labels).toEqual(
      expect.arrayContaining(['Schools', 'Smith', 'Staff', 'District Office']),
    );
    expect(options.find((unit) => unit.label === 'Smith')?.depth).toBe(2);
  });

  it('describes battery data and contact age', () => {
    expect(
      batteryText({
        status: 'reported',
        health: 'replace-now',
        capacityPercent: 70,
        reportedAt: '2026-10-05T12:00:00Z',
      }),
    ).toBe('Replace now');
    expect(batteryText({ status: 'no-report' })).toBe('No battery report');
    expect(batteryText({ status: 'unavailable' })).toBe('Unavailable');
    const now = Date.parse('2026-10-05T12:00:00Z');
    expect(relativeTime(null, now)).toBe('Never');
    expect(relativeTime('2026-10-05T11:59:30Z', now)).toBe('Just now');
    expect(relativeTime('2026-10-05T11:58:00Z', now)).toBe('2 min ago');
    expect(relativeTime('2026-10-05T09:00:00Z', now)).toBe('3 h ago');
    expect(relativeTime('2026-10-01T12:00:00Z', now)).toBe('4 d ago');
  });

  it('converts date inputs to local midnight and back', () => {
    const iso = dateInputToIso('2026-10-01');
    expect(iso).toBe(new Date(2026, 9, 1).toISOString());
    expect(dateInputValue(iso!)).toBe('2026-10-01');
    expect(dateInputToIso('')).toBeNull();
    expect(dateInputToIso('2026-13-45')).toBeNull();
  });

  it('names the denied device scope in every device access failure', () => {
    for (const failure of [
      'delegation-not-authorized',
      'scope-mismatch',
      'permission-denied',
      'policy-restricted',
    ] as const) {
      expect(syncFailureText(failure)).toBe(
        'Google denied device access. Add https://www.googleapis.com/auth/admin.directory.device.chromeos.readonly to the delegation client in the Google Admin Console.',
      );
      expect(telemetryFailureText(failure)).toBe(
        'Google denied battery telemetry access. Add https://www.googleapis.com/auth/chrome.management.telemetry.readonly to the delegation client in the Google Admin Console.',
      );
    }
  });

  it('keeps every other failure message word for word', () => {
    expect(syncFailureText(null)).toBe('');
    expect(syncFailureText('api-not-enabled')).toBe(
      'Enable the Admin SDK API in the Google Cloud project of the service account.',
    );
    expect(syncFailureText('quota')).toBe(
      'Google limited the requests. Refresh again later.',
    );
    for (const failure of ['network-failure', 'provider-unavailable'] as const)
      expect(syncFailureText(failure)).toBe(
        'Campus Commander could not reach Google. Refresh again.',
      );
    for (const failure of ['credential-rejected', 'key-unavailable'] as const)
      expect(syncFailureText(failure)).toBe(
        'The Google credential needs attention. Open the Google connection page.',
      );
    expect(syncFailureText('interrupted')).toBe(
      'The last refresh stopped before it finished.',
    );
    expect(syncFailureText('orchestration-unavailable')).toBe(
      'Campus Commander could not start the refresh. Check Diagnostics.',
    );
    expect(
      syncFailureText('unknown-code' as unknown as DeviceSyncFailure),
    ).toBe('The last refresh failed.');
    expect(telemetryFailureText(null)).toBeNull();
    for (const failure of ['quota', 'invalid-response'] as const)
      expect(telemetryFailureText(failure)).toBe(
        'Campus Commander could not read battery telemetry during the last refresh.',
      );
  });
});

it('shows full paths while searching organization units', () => {
  const units = [
    { path: '/School A/Students', devices: 3 },
    { path: '/School B/Students', devices: 1 },
  ];
  expect(orgUnitOptions(units, 'students').map((unit) => unit.label)).toEqual([
    '/School A/Students',
    '/School B/Students',
  ]);
});

it('selects an organization unit together with the units inside it', () => {
  const units = [
    { path: '/', devices: 2 },
    { path: '/School A', devices: 5 },
    { path: '/School A/Library', devices: 3 },
    { path: '/School AB', devices: 1 },
  ];
  expect(unitsWithin(units, '/School A')).toEqual([
    '/School A',
    '/School A/Library',
  ]);
  expect(unitsWithin(units, '/')).toHaveLength(4);
  const chosen = withUnit([], units, '/School A', true);
  expect(chosen).toEqual(['/School A', '/School A/Library']);
  expect(unitCheck(chosen, units, '/School A')).toBe('checked');
  expect(unitCheck(chosen, units, '/')).toBe('mixed');
  expect(unitCheck(chosen, units, '/School AB')).toBe('unchecked');
  expect(withUnit(chosen, units, '/School A/Library', false)).toEqual([
    '/School A',
  ]);
});

it('labels group keys the way the filters read', () => {
  expect(groupLabel('orgUnitPath', '/School A/Library')).toBe(
    '/School A/Library',
  );
  expect(groupLabel('model', '')).toBe('No model');
  expect(groupLabel('model', 'Lenovo 100e')).toBe('Lenovo 100e');
  expect(groupLabel('battery', 'replace-soon')).toBe('Replace soon');
});

it('shows the three Google statuses as labels and any other value as Google sends it', () => {
  expect(statusText('ACTIVE')).toBe('Active');
  expect(statusText('DISABLED')).toBe('Disabled');
  expect(statusText('DEPROVISIONED')).toBe('Deprovisioned');
  expect(statusText('RETIRED')).toBe('RETIRED');
  expect(statusText(null)).toBe('');
});

it('offers Status as a filter field', () => {
  expect(suggestions('status').fields.map((field) => field.label)).toEqual([
    'Status',
  ]);
});

it('labels every Fleet Status link after the landing expansion', () => {
  const contact28 = new Date(2026, 10, 2).toISOString();
  const answer = {
    sync: {
      customerId: 'C0123456',
      generation: 7,
      status: 'ready' as const,
      observedAt: '2026-11-30T12:12:00.000Z',
      deviceCount: 4849,
      failure: null,
      telemetryFailure: null,
      startedAt: '2026-11-30T12:10:00.000Z',
      checkedAt: '2026-11-30T12:12:00.000Z',
      stale: false,
    },
    readAt: '2026-11-30T14:15:00.000Z',
    timeZone: 'America/New_York',
    cutoffs: {
      contact7: new Date(2026, 10, 23).toISOString(),
      contact28,
      contact90: new Date(2026, 8, 1).toISOString(),
      today: '2026-11-30',
      expirationLater: '2027-11-30',
    },
    devices: {
      population: 4812,
      total: 4849,
      active: 4780,
      disabled: 32,
      deprovisioned: 37,
      otherStatus: 0,
    },
    orgUnits: {
      rows: [
        { path: '/', own: 0, total: 4849 },
        { path: '/Students', own: 0, total: 3415 },
        { path: '/Students/High School', own: 1904, total: 1904 },
        { path: '/Students/Middle School', own: 1511, total: 1511 },
      ],
      truncated: false,
    },
    contact: {
      days0to7: 3960,
      days8to28: 488,
      days29to90: 241,
      over90: 96,
      never: 27,
      noRecentContact: 364,
    },
    battery: {
      normal: 3702,
      replaceSoon: 418,
      replaceNow: 205,
      noReport: 451,
      unavailable: 36,
    },
    autoUpdate: null,
  };
  const paths = answer.orgUnits;
  const labels = (link: string | null): string[] => {
    expect(link).not.toBeNull();
    const filters = new URL(link!, 'https://example.org').searchParams.get(
      'filters',
    )!;
    const expanded = expandDeviceDrillThrough(
      deviceDrillThroughSchema.parse(JSON.parse(filters)),
      paths,
    );
    expect(expanded).not.toBeNull();
    return expanded!.map(chipLabel);
  };
  expect(
    labels(
      deviceFleetStatusLink(answer, { section: 'devices', key: 'population' }),
    ),
  ).toEqual(['Status · Active, Disabled']);
  const rootLink = deviceFleetStatusLink(answer, {
    section: 'orgUnits',
    path: '/',
  });
  expect(rootLink).toBe(
    deviceFleetStatusLink(answer, { section: 'devices', key: 'population' }),
  );
  expect(
    deviceDrillThroughSchema.parse(
      JSON.parse(
        new URL(rootLink!, 'https://example.org').searchParams.get('filters')!,
      ),
    ),
  ).toEqual([
    { field: 'status', operator: 'is', values: ['ACTIVE', 'DISABLED'] },
  ]);
  expect(labels(rootLink)).toEqual(['Status · Active, Disabled']);
  expect(
    labels(
      deviceFleetStatusLink(answer, { section: 'orgUnits', path: '/Students' }),
    ),
  ).toEqual([
    'Status · Active, Disabled',
    'Organization unit · /Students, /Students/High School, /Students/Middle School',
  ]);
  expect(
    labels(
      deviceFleetStatusLink(answer, { section: 'battery', key: 'replaceNow' }),
    ),
  ).toEqual(['Status · Active, Disabled', 'Battery · Replace now']);
  expect(
    labels(
      deviceFleetStatusLink(answer, {
        section: 'contact',
        key: 'noRecentContact',
      }),
    ),
  ).toEqual([
    'Status · Active, Disabled',
    'Device contact before or empty: Nov 2, 2026',
  ]);
  // Every link of the seeded answer, in the order of the Scope item 5 table.
  const counts: [DeviceFleetCountKey, string[] | null][] = [
    [{ section: 'devices', key: 'population' }, ['Status · Active, Disabled']],
    [{ section: 'devices', key: 'deprovisioned' }, ['Status · Deprovisioned']],
    [{ section: 'devices', key: 'otherStatus' }, null],
    [{ section: 'orgUnits', path: '/' }, ['Status · Active, Disabled']],
    [
      { section: 'orgUnits', path: '/Students' },
      [
        'Status · Active, Disabled',
        'Organization unit · /Students, /Students/High School, /Students/Middle School',
      ],
    ],
    [
      { section: 'orgUnits', path: '/Students/High School' },
      [
        'Status · Active, Disabled',
        'Organization unit · /Students/High School',
      ],
    ],
    [
      { section: 'contact', key: 'days0to7' },
      ['Status · Active, Disabled', 'Device contact on or after: Nov 23, 2026'],
    ],
    [
      { section: 'contact', key: 'days8to28' },
      [
        'Status · Active, Disabled',
        'Device contact between: Nov 2, 2026 and Nov 23, 2026',
      ],
    ],
    [
      { section: 'contact', key: 'days29to90' },
      [
        'Status · Active, Disabled',
        'Device contact between: Sep 1, 2026 and Nov 2, 2026',
      ],
    ],
    [
      { section: 'contact', key: 'over90' },
      ['Status · Active, Disabled', 'Device contact before: Sep 1, 2026'],
    ],
    [
      { section: 'contact', key: 'never' },
      ['Status · Active, Disabled', 'Device contact is empty'],
    ],
    [
      { section: 'contact', key: 'noRecentContact' },
      [
        'Status · Active, Disabled',
        'Device contact before or empty: Nov 2, 2026',
      ],
    ],
    [
      { section: 'battery', key: 'normal' },
      ['Status · Active, Disabled', 'Battery · Normal'],
    ],
    [
      { section: 'battery', key: 'replaceSoon' },
      ['Status · Active, Disabled', 'Battery · Replace soon'],
    ],
    [
      { section: 'battery', key: 'replaceNow' },
      ['Status · Active, Disabled', 'Battery · Replace now'],
    ],
    [
      { section: 'battery', key: 'noReport' },
      ['Status · Active, Disabled', 'Battery · No battery report'],
    ],
    [
      { section: 'battery', key: 'unavailable' },
      ['Status · Active, Disabled', 'Battery · Unavailable'],
    ],
    [{ section: 'autoUpdate', key: 'expired' }, null],
    [{ section: 'autoUpdate', key: 'within12Months' }, null],
    [{ section: 'autoUpdate', key: 'later' }, null],
    [{ section: 'autoUpdate', key: 'noData' }, null],
  ];
  for (const [key, expected] of counts) {
    const link = deviceFleetStatusLink(answer, key);
    if (!expected) {
      expect(link).toBeNull();
      continue;
    }
    expect(labels(link)).toEqual(expected);
  }
});
