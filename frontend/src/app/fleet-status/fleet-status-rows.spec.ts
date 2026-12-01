import type { DeviceFleetStatus } from '@campus/application-contracts';
import {
  batteryRows,
  contactRows,
  orgUnitLabel,
  orgUnitRows,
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
    devices: { population: 4812, deprovisioned: 37, otherStatus: 0 },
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
    autoUpdate: null,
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
      devices: { population: 4812, deprovisioned: 37, otherStatus: 4 },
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
        devices: { population: 0, deprovisioned: 0, otherStatus: 0 },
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

/** Every count of the answer set to `count`, so one test reads one noun. */
function countedAnswer(count: number): DeviceFleetStatus {
  return answer({
    devices: { population: count, deprovisioned: count, otherStatus: 0 },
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
