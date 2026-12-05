import type {
  DeviceFleetStatus,
  UserFleetStatus,
} from '@campus/application-contracts';
import {
  deviceFleetStatusLink,
  userFleetStatusLink,
} from '@campus/application-contracts';
import {
  autoUpdateRows,
  batteryRows,
  contactRows,
  deviceStatusRows,
  orgUnitLabel,
  orgUnitRows,
  userOrgUnitRows,
  userStatusRows,
} from './fleet-status-rows';

function answer(overrides: Partial<DeviceFleetStatus> = {}): DeviceFleetStatus {
  return {
    sync: {
      customerId: 'C0123456',
      generation: 1,
      status: 'ready',
      observedAt: '2026-11-30T12:12:00.000Z',
      deviceCount: 4812,
      failure: null,
      telemetryFailure: null,
      startedAt: null,
      checkedAt: null,
      stale: false,
    },
    readAt: '2026-11-30T14:15:00.000Z',
    timeZone: 'America/New_York',
    cutoffs: {
      contact7: '2026-11-23T05:00:00.000Z',
      contact28: '2026-11-02T04:00:00.000Z',
      contact90: '2026-09-01T04:00:00.000Z',
      today: '2026-11-30',
      expirationLater: '2027-11-30',
    },
    devices: {
      population: 4812,
      total: 4849,
      active: 4771,
      disabled: 41,
      deprovisioned: 37,
      otherStatus: 0,
    },
    orgUnits: {
      rows: [
        { path: '/', own: 0, total: 4812 },
        { path: '/Carts', own: 0, total: 775 },
        { path: '/Carts/Library', own: 775, total: 775 },
        { path: '/Staff', own: 622, total: 622 },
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
    autoUpdate: {
      expired: 312,
      within12Months: 640,
      later: 3801,
      noData: 59,
    },
    ...overrides,
  };
}

describe('orgUnitRows', () => {
  it('roots the tree at all organization units with one level open', () => {
    const rows = orgUnitRows(answer(), new Set(['/']));
    expect(rows.map((row) => row.label)).toEqual([
      'All organization units',
      'Carts',
      'Staff',
      'Students',
      'Deprovisioned',
    ]);
    expect(rows.slice(0, 4).map((row) => row.count)).toEqual([
      4812, 775, 622, 3415,
    ]);
    expect(rows[0]).toMatchObject({ depth: 0, toggle: true, open: true });
    expect(rows[1]).toMatchObject({ depth: 1, toggle: true, open: false });
    expect(rows[2]).toMatchObject({ depth: 1, toggle: false });
  });

  it('keeps the base fallback order when the answer holds no counted root row', () => {
    const rows = orgUnitRows(
      answer({
        orgUnits: {
          rows: [{ path: '/Staff', own: 622, total: 622 }],
          truncated: false,
        },
      }),
      new Set(['/']),
    );
    // The device tree appends its fallback root after the counted rows, as the base does.
    expect(rows.map((row) => row.key)).toEqual([
      '/Staff',
      '/',
      'deprovisioned',
    ]);
    expect(rows.map((row) => row.count)).toEqual([622, 4812, 37]);
  });

  it('shows the units inside an open unit', () => {
    const rows = orgUnitRows(answer(), new Set(['/', '/Students']));
    expect(rows.map((row) => row.label)).toEqual([
      'All organization units',
      'Carts',
      'Staff',
      'Students',
      'High School',
      'Middle School',
      'Deprovisioned',
    ]);
    expect(rows[4]).toMatchObject({
      key: '/Students/High School',
      depth: 2,
      count: 1904,
    });
    expect(rows[5]).toMatchObject({
      key: '/Students/Middle School',
      depth: 2,
      count: 1511,
    });
  });

  it('keeps a deeper unit closed while its parent is closed', () => {
    const rows = orgUnitRows(answer(), new Set(['/']));
    expect(rows.map((row) => row.key)).not.toContain('/Carts/Library');
  });

  it('closes the root and hides the first level', () => {
    const rows = orgUnitRows(answer(), new Set());
    expect(rows.map((row) => row.key)).toEqual(['/', 'deprovisioned']);
    expect(rows[0]).toMatchObject({ open: false, toggle: true, depth: 0 });
  });

  it('hides a deep unit when an ancestor between it and the root closes', () => {
    const deep = answer({
      orgUnits: {
        rows: [
          { path: '/', own: 0, total: 4812 },
          { path: '/Students', own: 0, total: 3415 },
          { path: '/Students/High School', own: 1904, total: 1904 },
          {
            path: '/Students/High School/Grade 9',
            own: 640,
            total: 640,
          },
        ],
        truncated: false,
      },
    });
    const closed = orgUnitRows(deep, new Set(['/', '/Students/High School']));
    expect(closed.map((row) => row.key)).not.toContain(
      '/Students/High School/Grade 9',
    );
    const open = orgUnitRows(
      deep,
      new Set(['/', '/Students', '/Students/High School']),
    );
    expect(open.map((row) => row.key)).toContain(
      '/Students/High School/Grade 9',
    );
  });

  it('names a unit by the last part of its path', () => {
    expect(orgUnitLabel('/Students/High School')).toBe('High School');
    expect(orgUnitLabel('/')).toBe('All organization units');
  });

  it('builds the root link as the population link of the FS1a function', () => {
    const rows = orgUnitRows(answer(), new Set(['/']));
    const filters = new URL(
      rows[0].link ?? '',
      'http://localhost',
    ).searchParams.get('filters');
    expect(JSON.parse(filters ?? 'null')).toEqual([
      { field: 'status', operator: 'is', values: ['ACTIVE', 'DISABLED'] },
    ]);
  });

  it('builds a non-root link with the subtree chip', () => {
    const rows = orgUnitRows(answer(), new Set(['/']));
    const filters = new URL(
      rows[1].link ?? '',
      'http://localhost',
    ).searchParams.get('filters');
    expect(JSON.parse(filters ?? 'null')).toEqual([
      { field: 'status', operator: 'is', values: ['ACTIVE', 'DISABLED'] },
      { field: 'orgUnitPath', operator: 'within', path: '/Carts' },
    ]);
  });

  it('shows Deprovisioned as a secondary row with its link', () => {
    const rows = orgUnitRows(answer(), new Set(['/']));
    const row = rows.find((candidate) => candidate.key === 'deprovisioned');
    expect(row).toMatchObject({
      label: 'Deprovisioned',
      kind: 'aside',
      groupStart: true,
      count: 37,
      aria: '37 deprovisioned devices',
    });
    expect(row?.link).toContain('/devices?filters=');
  });

  it('shows Other status without a link only when it holds a device', () => {
    const answerWithOther = answer({
      devices: {
        population: 4812,
        total: 4853,
        active: 4780,
        disabled: 32,
        deprovisioned: 37,
        otherStatus: 4,
      },
    });
    const rows = orgUnitRows(answerWithOther, new Set(['/']));
    expect(rows.at(-1)).toMatchObject({
      label: 'Other status',
      kind: 'aside',
      count: 4,
      link: null,
    });
  });

  it('shows no zero count as a link', () => {
    const rows = orgUnitRows(
      answer({
        orgUnits: {
          rows: [
            { path: '/', own: 0, total: 0 },
            { path: '/Empty', own: 0, total: 0 },
          ],
          truncated: false,
        },
        devices: {
          population: 0,
          total: 0,
          active: 0,
          disabled: 0,
          deprovisioned: 0,
          otherStatus: 0,
        },
      }),
      new Set(['/']),
    );
    expect(rows.every((row) => row.link === null)).toBe(true);
    expect(rows[0].count).toBe(0);
  });
});

describe('contactRows', () => {
  it('lists the five bands and the headline total', () => {
    const rows = contactRows(answer());
    expect(rows.map((row) => row.label)).toEqual([
      '0 to 7 days',
      '8 to 28 days',
      '29 to 90 days',
      'Over 90 days',
      'Never',
      'No recent contact',
    ]);
    expect(rows.map((row) => row.count)).toEqual([3960, 488, 241, 96, 27, 364]);
    expect(rows.map((row) => row.kind)).toEqual([
      'row',
      'row',
      'attention',
      'attention',
      'attention',
      'total',
    ]);
    expect(rows[2].groupStart).toBe(true);
    expect(rows[5].groupStart).toBe(true);
  });

  it('links every band and the headline with the FS1a function', () => {
    const rows = contactRows(answer());
    expect(rows[0].aria).toBe('3,960 devices, last contact 0 to 7 days');
    expect(rows[5].aria).toBe('364 devices with no recent contact');
    const filters = new URL(
      rows[5].link ?? '',
      'http://localhost',
    ).searchParams.get('filters');
    expect(JSON.parse(filters ?? 'null')).toEqual([
      { field: 'status', operator: 'is', values: ['ACTIVE', 'DISABLED'] },
      {
        field: 'lastContact',
        operator: 'beforeOrEmpty',
        value: '2026-11-02T04:00:00.000Z',
      },
    ]);
  });

  it('has no rows without a contact section', () => {
    expect(contactRows(answer({ contact: null }))).toEqual([]);
  });
});

describe('batteryRows', () => {
  it('lists the five classes with the built battery labels', () => {
    const rows = batteryRows(answer());
    expect(rows.map((row) => row.label)).toEqual([
      'Normal',
      'Replace soon',
      'Replace now',
      'No battery report',
      'Unavailable',
    ]);
    expect(rows[2]).toMatchObject({
      count: 205,
      aria: '205 devices, battery Replace now',
    });
  });

  it('builds the Replace now link of the FS1a function', () => {
    const rows = batteryRows(answer());
    expect(rows[2].link).toBe(
      '/devices?filters=' +
        encodeURIComponent(
          JSON.stringify([
            {
              field: 'status',
              operator: 'is',
              values: ['ACTIVE', 'DISABLED'],
            },
            { field: 'battery', operator: 'is', values: ['replace-now'] },
          ]),
        ),
    );
  });

  it('shows a zero class without a link', () => {
    const rows = batteryRows(
      answer({
        battery: {
          normal: 0,
          replaceSoon: 0,
          replaceNow: 0,
          noReport: 0,
          unavailable: 0,
        },
      }),
    );
    expect(rows.every((row) => row.link === null)).toBe(true);
    expect(rows.map((row) => row.aria)).toEqual([
      '0 devices, battery Normal',
      '0 devices, battery Replace soon',
      '0 devices, battery Replace now',
      '0 devices, battery No battery report',
      '0 devices, battery Unavailable',
    ]);
  });

  it('has no rows without a battery section', () => {
    expect(batteryRows(answer({ battery: null }))).toEqual([]);
  });
});

describe('deviceStatusRows', () => {
  it('lists the three status rows and In district in the drawn order', () => {
    const rows = deviceStatusRows(answer());
    expect(rows.map((row) => [row.label, row.count, row.kind])).toEqual([
      ['Active', 4771, 'row'],
      ['Disabled', 41, 'row'],
      ['Deprovisioned', 37, 'row'],
      ['In district', 4849, 'total'],
    ]);
    // The status rows partition the district count (Decision 1).
    expect(rows.slice(0, 3).reduce((sum, row) => sum + row.count, 0)).toBe(
      rows[3].count,
    );
  });

  it('writes the accessible name of each count link', () => {
    const rows = deviceStatusRows(answer());
    expect(rows.map((row) => row.aria)).toEqual([
      '4,771 devices, active',
      '41 devices, disabled',
      '37 devices, deprovisioned',
      '4,849 devices in district',
    ]);
  });

  it('builds every link with the FS1a function', () => {
    const source = answer();
    const rows = deviceStatusRows(source);
    expect(rows[0].link).toBe(
      deviceFleetStatusLink(source, { section: 'devices', key: 'active' }),
    );
    expect(rows[1].link).toBe(
      deviceFleetStatusLink(source, { section: 'devices', key: 'disabled' }),
    );
    expect(rows[2].link).toBe(
      deviceFleetStatusLink(source, {
        section: 'devices',
        key: 'deprovisioned',
      }),
    );
    expect(rows[3].link).toBe(
      deviceFleetStatusLink(source, { section: 'devices', key: 'total' }),
    );
    const filters = (href: string | null) =>
      new URL(href ?? '', 'http://router').searchParams.get('filters');
    // Each status link carries one Status value (Decision 2), and the total carries none.
    expect(filters(rows[0].link)).toBe(
      JSON.stringify([{ field: 'status', operator: 'is', values: ['ACTIVE'] }]),
    );
    expect(filters(rows[1].link)).toBe(
      JSON.stringify([
        { field: 'status', operator: 'is', values: ['DISABLED'] },
      ]),
    );
    expect(filters(rows[3].link)).toBe('[]');
  });

  it('shows Other status above 0 without a link and keeps it out of the total row', () => {
    const rows = deviceStatusRows(
      answer({
        devices: {
          population: 4812,
          total: 4853,
          active: 4771,
          disabled: 41,
          deprovisioned: 37,
          otherStatus: 4,
        },
      }),
    );
    expect(rows.map((row) => row.label)).toEqual([
      'Active',
      'Disabled',
      'Deprovisioned',
      'Other status',
      'In district',
    ]);
    expect(rows[3]).toMatchObject({
      count: 4,
      link: null,
      kind: 'row',
    });
  });

  it('shows a zero count without a link', () => {
    const rows = deviceStatusRows(
      answer({
        devices: {
          population: 0,
          total: 0,
          active: 0,
          disabled: 0,
          deprovisioned: 0,
          otherStatus: 0,
        },
      }),
    );
    expect(rows.map((row) => row.label)).toEqual([
      'Active',
      'Disabled',
      'Deprovisioned',
      'In district',
    ]);
    expect(rows.every((row) => row.link === null)).toBe(true);
  });

  it('has no rows without a device count answer', () => {
    expect(deviceStatusRows(answer({ devices: null }))).toEqual([]);
  });
});

describe('autoUpdateRows', () => {
  it('lists the four bands of FS5 A', () => {
    const rows = autoUpdateRows(answer());
    expect(rows.map((row) => [row.label, row.count])).toEqual([
      ['Expired', 312],
      ['Within 12 months', 640],
      ['Later', 3801],
      ['No data', 59],
    ]);
    expect(rows.every((row) => row.kind === 'row')).toBe(true);
  });

  it('builds every link with the FS1a function and the drawn accessible names', () => {
    const source = answer();
    const rows = autoUpdateRows(source);
    for (const [index, key] of (
      ['expired', 'within12Months', 'later', 'noData'] as const
    ).entries()) {
      expect(rows[index].link).toBe(
        deviceFleetStatusLink(source, { section: 'autoUpdate', key }),
      );
    }
    expect(rows.map((row) => row.aria)).toEqual([
      '312 devices, auto-update Expired',
      '640 devices, auto-update Within 12 months',
      '3,801 devices, auto-update Later',
      '59 devices, auto-update No data',
    ]);
    const filters = new URL(
      rows[0].link ?? '',
      'http://router',
    ).searchParams.get('filters');
    expect(JSON.parse(filters ?? 'null')).toEqual([
      { field: 'status', operator: 'is', values: ['ACTIVE', 'DISABLED'] },
      { field: 'autoUpdateThrough', operator: 'before', value: '2026-11-30' },
    ]);
  });

  it('shows a zero band without a link', () => {
    const rows = autoUpdateRows(
      answer({
        autoUpdate: {
          expired: 0,
          within12Months: 0,
          later: 0,
          noData: 0,
        },
      }),
    );
    expect(rows.every((row) => row.link === null)).toBe(true);
  });

  it('has no rows without an auto-update answer', () => {
    expect(autoUpdateRows(answer({ autoUpdate: null }))).toEqual([]);
  });
});

/** Every count of the answer set to `count`, so one test reads one noun. */
function countedAnswer(count: number): DeviceFleetStatus {
  return answer({
    devices: {
      population: count,
      total: count,
      active: count,
      disabled: 0,
      deprovisioned: count,
      otherStatus: 0,
    },
    orgUnits: {
      rows: [
        { path: '/', own: 0, total: count },
        { path: '/Carts', own: count, total: count },
      ],
      truncated: false,
    },
    contact: {
      days0to7: count,
      days8to28: count,
      days29to90: count,
      over90: count,
      never: count,
      noRecentContact: count,
    },
    battery: {
      normal: count,
      replaceSoon: count,
      replaceNow: count,
      noReport: count,
      unavailable: count,
    },
  });
}

const nouns: [number, string][] = [
  [0, 'devices'],
  [1, 'device'],
  [2, 'devices'],
];

describe('singular and plural count labels', () => {
  it.each(nouns)('writes the root count for a count of %i', (count, noun) => {
    const rows = orgUnitRows(countedAnswer(count), new Set(['/']));
    expect(rows[0].aria).toBe(`${count} ${noun} in all organization units`);
  });

  it.each(nouns.slice(1))(
    'writes a unit count for a count of %i',
    (count, noun) => {
      const rows = orgUnitRows(countedAnswer(count), new Set(['/']));
      expect(rows[1].aria).toBe(`${count} ${noun} in /Carts`);
    },
  );

  it('hides a unit with no devices, so no unit label writes a zero count', () => {
    const rows = orgUnitRows(countedAnswer(0), new Set(['/']));
    expect(rows.map((row) => row.key)).not.toContain('/Carts');
  });

  it.each(nouns)(
    'writes the Deprovisioned count for a count of %i',
    (count, noun) => {
      const row = orgUnitRows(countedAnswer(count), new Set(['/'])).find(
        (candidate) => candidate.key === 'deprovisioned',
      );
      expect(row?.aria).toBe(`${count} deprovisioned ${noun}`);
    },
  );

  it.each(nouns)(
    'writes each contact band count for a count of %i',
    (count, noun) => {
      const rows = contactRows(countedAnswer(count));
      expect(rows[0].aria).toBe(`${count} ${noun}, last contact 0 to 7 days`);
      expect(rows[4].aria).toBe(`${count} ${noun}, last contact Never`);
      expect(rows[5].aria).toBe(`${count} ${noun} with no recent contact`);
    },
  );

  it.each(nouns)(
    'writes each battery class count for a count of %i',
    (count, noun) => {
      const rows = batteryRows(countedAnswer(count));
      expect(rows[0].aria).toBe(`${count} ${noun}, battery Normal`);
      expect(rows[2].aria).toBe(`${count} ${noun}, battery Replace now`);
    },
  );
});

/** The user answer of the stored design: 6,240 users, 112 suspended in three units. */
function userAnswer(overrides: Partial<UserFleetStatus> = {}): UserFleetStatus {
  return {
    sync: {
      customerId: 'C0123456',
      generation: 1,
      status: 'ready',
      observedAt: '2026-11-30T11:08:00.000Z',
      userCount: 6240,
      failure: null,
      startedAt: null,
      checkedAt: null,
      stale: false,
    },
    readAt: '2026-11-30T14:15:00.000Z',
    users: {
      total: 6240,
      active: 6070,
      suspended: 112,
      archived: 58,
      admins: 48,
      adminsWithoutTwoStep: 9,
    },
    orgUnits: {
      rows: [
        {
          path: '/',
          ownUsers: 0,
          totalUsers: 6240,
          ownSuspended: 0,
          totalSuspended: 112,
        },
        {
          path: '/Staff',
          ownUsers: 850,
          totalUsers: 850,
          ownSuspended: 13,
          totalSuspended: 13,
        },
        {
          path: '/Students',
          ownUsers: 0,
          totalUsers: 5390,
          ownSuspended: 0,
          totalSuspended: 99,
        },
        {
          path: '/Students/High School',
          ownUsers: 2980,
          totalUsers: 2980,
          ownSuspended: 61,
          totalSuspended: 61,
        },
        {
          path: '/Students/Middle School',
          ownUsers: 2410,
          totalUsers: 2410,
          ownSuspended: 38,
          totalSuspended: 38,
        },
      ],
      truncated: false,
    },
    ...overrides,
  };
}

const rootOnly = new Set(['/']);

describe('userOrgUnitRows', () => {
  it('draws the root and one level of its units', () => {
    const rows = userOrgUnitRows(userAnswer(), rootOnly);
    expect(rows.map((row) => [row.label, row.count])).toEqual([
      ['All organization units', 6240],
      ['Staff', 850],
      ['Students', 5390],
    ]);
    expect(rows.map((row) => row.depth)).toEqual([0, 1, 1]);
    expect(rows.map((row) => row.toggle)).toEqual([true, false, true]);
    expect(rows[0].open).toBe(true);
  });

  it('shows the units inside an open row', () => {
    const rows = userOrgUnitRows(userAnswer(), new Set(['/', '/Students']));
    expect(rows.map((row) => [row.label, row.count])).toEqual([
      ['All organization units', 6240],
      ['Staff', 850],
      ['Students', 5390],
      ['High School', 2980],
      ['Middle School', 2410],
    ]);
    expect(rows.map((row) => row.depth)).toEqual([0, 1, 1, 2, 2]);
  });

  it('builds every count link with the FS3a function', () => {
    const answer = userAnswer();
    const rows = userOrgUnitRows(answer, rootOnly);
    expect(rows[0].link).toBe(
      userFleetStatusLink(answer, { section: 'orgUnits', path: '/' }),
    );
    expect(rows[1].link).toBe(
      userFleetStatusLink(answer, { section: 'orgUnits', path: '/Staff' }),
    );
    expect(rows[1].link).toContain(
      encodeURIComponent(
        JSON.stringify([
          { field: 'orgUnitPath', operator: 'within', path: '/Staff' },
        ]),
      ),
    );
  });

  it('writes the accessible name of each count link', () => {
    const rows = userOrgUnitRows(userAnswer(), rootOnly);
    expect(rows[0].aria).toBe('6,240 users in all organization units');
    expect(rows[1].aria).toBe('850 users in /Staff');
    expect(rows[2].aria).toBe('5,390 users in /Students');
  });

  it('roots the tree at the user total when the answer holds no root row', () => {
    const answer = userAnswer({
      orgUnits: {
        rows: [
          {
            path: '/Staff',
            ownUsers: 850,
            totalUsers: 850,
            ownSuspended: 13,
            totalSuspended: 13,
          },
        ],
        truncated: false,
      },
    });
    const rows = userOrgUnitRows(answer, rootOnly);
    expect(rows[0]).toMatchObject({
      label: 'All organization units',
      count: 6240,
    });
    expect(rows[1]).toMatchObject({ label: 'Staff', count: 850 });
  });

  it('shows no link for a zero count', () => {
    const answer = userAnswer({
      users: {
        total: 0,
        active: 0,
        suspended: 0,
        archived: 0,
        admins: 0,
        adminsWithoutTwoStep: 0,
      },
      orgUnits: { rows: [], truncated: false },
    });
    const rows = userOrgUnitRows(answer, rootOnly);
    expect(rows[0].count).toBe(0);
    expect(rows[0].link).toBeNull();
    expect(rows[0].aria).toBe('0 users in all organization units');
  });

  it('shows nothing but the root without an organization unit answer', () => {
    const rows = userOrgUnitRows(userAnswer({ orgUnits: null }), rootOnly);
    expect(rows).toHaveLength(1);
    expect(rows[0].label).toBe('All organization units');
  });
});

describe('userStatusRows', () => {
  it('lists the status rows, In district, and the two admin aside rows', () => {
    const rows = userStatusRows(userAnswer());
    expect(rows.map((row) => [row.label, row.count, row.kind])).toEqual([
      ['Active', 6070, 'row'],
      ['Suspended', 112, 'row'],
      ['Archived', 58, 'row'],
      ['In district', 6240, 'total'],
      ['Admins', 48, 'aside'],
      ['Admins without 2-step verification', 9, 'aside'],
    ]);
    // The three status rows add up to In district. Both admin counts stay outside that sum.
    expect(rows.slice(0, 3).reduce((sum, row) => sum + row.count, 0)).toBe(
      rows[3].count,
    );
    // Admins starts the aside group, so the group border shows above it.
    expect(rows[4].groupStart).toBe(true);
    expect(rows[5].groupStart).toBe(false);
  });

  it('builds every link with the FS3a function', () => {
    const source = userAnswer();
    const rows = userStatusRows(source);
    for (const [index, key] of (
      [
        'active',
        'suspended',
        'archived',
        'total',
        'admins',
        'adminsWithoutTwoStep',
      ] as const
    ).entries()) {
      expect(rows[index].link).toBe(
        userFleetStatusLink(source, { section: 'users', key }),
      );
    }
  });

  it('writes the accessible name of every count link', () => {
    const rows = userStatusRows(userAnswer());
    expect(rows.map((row) => row.aria)).toEqual([
      '6,070 users, active',
      '112 users, suspended',
      '58 users, archived',
      '6,240 users in district',
      '48 users, admins',
      '9 users, admins without 2-step verification',
    ]);
  });

  it('carries the two admin entries of Decision 1', () => {
    const source = userAnswer();
    const rows = userStatusRows(source);
    const filters = (href: string | null) =>
      new URL(href ?? '', 'http://router').searchParams.get('filters');
    expect(JSON.parse(filters(rows[4].link) ?? 'null')).toEqual([
      { field: 'status', operator: 'is', values: ['active'] },
      { field: 'adminRole', operator: 'is', values: ['super', 'delegated'] },
    ]);
    expect(JSON.parse(filters(rows[5].link) ?? 'null')).toEqual([
      { field: 'status', operator: 'is', values: ['active'] },
      { field: 'adminRole', operator: 'is', values: ['super', 'delegated'] },
      { field: 'twoStep', operator: 'is', values: ['not-enrolled'] },
    ]);
  });

  it('shows a zero count without a link', () => {
    const rows = userStatusRows(
      userAnswer({
        users: {
          total: 0,
          active: 0,
          suspended: 0,
          archived: 0,
          admins: 0,
          adminsWithoutTwoStep: 0,
        },
      }),
    );
    expect(rows.every((row) => row.link === null)).toBe(true);
    // The admin rows always show, so the aside group keeps its shape.
    expect(rows.map((row) => row.label)).toEqual([
      'Active',
      'Suspended',
      'Archived',
      'In district',
      'Admins',
      'Admins without 2-step verification',
    ]);
  });

  it('has no rows without a user count answer', () => {
    expect(userStatusRows(userAnswer({ users: null }))).toEqual([]);
  });
});
