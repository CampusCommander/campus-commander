import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { describe, expect, it } from 'vitest';
import type {
  DeviceFleetStatus,
  DeviceFleetOrgUnitRow,
  DeviceSelectionSpec,
  UserFleetStatus,
} from '@campus/application-contracts';
import { DeviceStatusPanel } from '../devices/device-status-panel';
import { DevicesStore } from '../devices/devices.store';
import { UserStatusPanel } from '../users/user-status-panel';
import { UsersStore } from '../users/users.store';
import { orgUnitOptions as deviceUnitOptions } from '../devices/device-fields';
import { orgUnitOptions as userUnitOptions } from '../users/user-fields';
import {
  deviceStatusRows,
  orgUnitRows,
  userOrgUnitRows,
  userStatusRows,
} from '../fleet-status/fleet-status-rows';
import { atOrUnder, relativeDepth, topUnit } from './scoped-units';

/** The units that a scoped read of Smith Elementary answers (notes `:106-124`). */
const smithPaths = ['/Schools/Smith/Staff', '/Schools/Smith/Students'];

/** The whole-domain answer: the root and the two schools. */
const districtPaths = [
  '/Schools/Smith/Staff',
  '/Schools/Smith/Students',
  '/Schools/Jones/Students',
];

const deviceAnswer = (rows: DeviceFleetOrgUnitRow[]): DeviceFleetStatus =>
  ({
    sync: {
      customerId: 'C0123456',
      generation: 1,
      status: 'ready',
      observedAt: '2026-11-30T13:21:00.000Z',
      deviceCount: 455,
      failure: null,
      telemetryFailure: null,
      startedAt: null,
      checkedAt: null,
      stale: false,
    },
    cutoffs: {},
    devices: {
      population: 455,
      active: 450,
      disabled: 5,
      deprovisioned: 0,
      otherStatus: 0,
      total: 455,
    },
    orgUnits: { rows, truncated: false },
    contact: null,
    battery: null,
    autoUpdate: null,
  }) as unknown as DeviceFleetStatus;

const userAnswer = (
  rows: { path: string; ownUsers: number; totalUsers: number }[],
): UserFleetStatus =>
  ({
    sync: {
      customerId: 'C0123456',
      generation: 1,
      status: 'ready',
      observedAt: '2026-11-30T13:12:00.000Z',
      userCount: 462,
      failure: null,
      startedAt: null,
      checkedAt: null,
      stale: false,
    },
    cutoffs: {},
    users: {
      population: 462,
      active: 460,
      suspended: 2,
      archived: 0,
      admins: 3,
      adminsWithoutTwoStep: 1,
      total: 462,
    },
    orgUnits: { rows, truncated: false },
  }) as unknown as UserFleetStatus;

describe('topUnit', () => {
  it('answers the deepest common ancestor of the counted paths', () => {
    expect(topUnit(smithPaths)).toBe('/Schools/Smith');
  });

  it('answers the one path of a single counted row', () => {
    expect(topUnit(['/Schools/Smith/Staff'])).toBe('/Schools/Smith/Staff');
  });

  it('answers the root when the paths share no unit', () => {
    expect(topUnit(['/Schools/Smith', '/District Office'])).toBe('/');
  });

  it('answers null for no path, so an empty list stays empty', () => {
    expect(topUnit([])).toBeNull();
  });
});

describe('atOrUnder', () => {
  it('holds the top unit and every unit under it', () => {
    expect(atOrUnder('/Schools/Smith', '/Schools/Smith')).toBe(true);
    expect(atOrUnder('/Schools/Smith/Staff', '/Schools/Smith')).toBe(true);
  });

  it('rejects the root and every ancestor above the top unit', () => {
    expect(atOrUnder('/', '/Schools/Smith')).toBe(false);
    expect(atOrUnder('/Schools', '/Schools/Smith')).toBe(false);
    expect(atOrUnder('/Schools/Jones', '/Schools/Smith')).toBe(false);
  });

  it('holds every path for the root', () => {
    expect(atOrUnder('/Schools/Smith', '/')).toBe(true);
  });
});

describe('relativeDepth', () => {
  it('counts from the top unit, so the top unit is 0', () => {
    expect(relativeDepth('/Schools/Smith', '/Schools/Smith')).toBe(0);
    expect(relativeDepth('/Schools/Smith/Staff', '/Schools/Smith')).toBe(1);
  });
});

describe('the organization unit filter options', () => {
  it('starts at the top unit and lists no root and no ancestor', () => {
    const top = topUnit(smithPaths);
    expect(
      deviceUnitOptions(
        smithPaths.map((path) => ({ path, devices: 0 })),
        '',
        { top },
      ).map((option) => [option.label, option.depth]),
    ).toEqual([
      ['Smith', 0],
      ['Staff', 1],
      ['Students', 1],
    ]);
  });

  it('starts the user options at the top unit too', () => {
    const top = topUnit(smithPaths);
    expect(
      userUnitOptions(
        smithPaths.map((path) => ({ path })),
        '',
        { top },
      ).map((option) => [option.label, option.depth]),
    ).toEqual([
      ['Smith', 0],
      ['Staff', 1],
      ['Students', 1],
    ]);
  });

  it('keeps an empty scoped list empty for both entities', () => {
    expect(deviceUnitOptions([], '', { top: null })).toEqual([]);
    expect(userUnitOptions([], '', { top: null })).toEqual([]);
  });

  it('omits the root for a scoped list whose paths share only the root', () => {
    const paths = ['/Schools/Smith/Staff', '/District Office'];
    const top = topUnit(paths);
    expect(top).toBe('/');
    const device = deviceUnitOptions(
      paths.map((path) => ({ path, devices: 0 })),
      '',
      { top },
    );
    const user = userUnitOptions(
      paths.map((path) => ({ path })),
      '',
      { top },
    );
    for (const options of [device, user]) {
      const labels = options.map((option) => option.label);
      expect(labels).not.toContain('All organization units');
      expect(labels).toEqual(
        expect.arrayContaining([
          'Schools',
          'Smith',
          'Staff',
          'District Office',
        ]),
      );
      expect(options.find((option) => option.label === 'Smith')?.depth).toBe(2);
    }
  });

  it('keeps the root and every ancestor for coverage all', () => {
    expect(
      deviceUnitOptions(
        districtPaths.map((path) => ({ path, devices: 0 })),
        '',
      ).map((option) => option.label),
    ).toEqual([
      'All organization units',
      'Schools',
      'Jones',
      'Students',
      'Smith',
      'Staff',
      'Students',
    ]);
  });

  it('searches the full path inside the scope', () => {
    const top = topUnit(smithPaths);
    expect(
      deviceUnitOptions(
        smithPaths.map((path) => ({ path, devices: 0 })),
        'staff',
        { top },
      ).map((option) => option.path),
    ).toEqual(['/Schools/Smith/Staff']);
  });
});

describe('the scoped device tree', () => {
  const rows: DeviceFleetOrgUnitRow[] = [
    { path: '/', own: 0, total: 455 },
    { path: '/Schools', own: 0, total: 455 },
    { path: '/Schools/Smith', own: 455, total: 455 },
    { path: '/Schools/Smith/Staff', own: 35, total: 35 },
    { path: '/Schools/Smith/Students', own: 420, total: 420 },
  ];
  const answer = deviceAnswer(rows);
  const top = topUnit(rows.filter((row) => row.own > 0).map((row) => row.path));

  it('answers Smith as the top unit of the counted rows', () => {
    expect(top).toBe('/Schools/Smith');
  });

  it('renders the tree from Smith with no root and no Schools row', () => {
    const tree = orgUnitRows(answer, new Set([top!]), { top });
    expect(
      tree.filter((row) => row.kind === 'row').map((row) => row.label),
    ).toEqual(['Smith', 'Staff', 'Students']);
  });

  it('draws Smith at the left edge with its children one level in', () => {
    const tree = orgUnitRows(answer, new Set([top!]), { top });
    expect(
      tree.filter((row) => row.kind === 'row').map((row) => row.depth),
    ).toEqual([0, 1, 1]);
  });

  it('keeps the Deprovisioned row', () => {
    const tree = orgUnitRows(answer, new Set([top!]), { top });
    expect(tree.find((row) => row.label === 'Deprovisioned')).toBeTruthy();
  });

  it('drops the aggregated root from a multi-branch scoped tree', () => {
    const multi: DeviceFleetOrgUnitRow[] = [
      { path: '/', own: 0, total: 500 },
      { path: '/Schools/Smith', own: 35, total: 35 },
      { path: '/District Office', own: 12, total: 12 },
    ];
    const scope = {
      top: topUnit(multi.filter((row) => row.own > 0).map((row) => row.path)),
    };
    expect(scope.top).toBe('/');
    const tree = orgUnitRows(deviceAnswer(multi), new Set(['/']), scope);
    const labels = tree.map((row) => row.label);
    expect(labels).not.toContain('All organization units');
    expect(labels).toEqual(['Smith', 'District Office', 'Deprovisioned']);
  });

  it('keeps the Deprovisioned row when no scoped unit holds a device', () => {
    const empty = deviceAnswer([]);
    empty.devices = {
      population: 0,
      total: 3,
      active: 0,
      disabled: 0,
      deprovisioned: 3,
      otherStatus: 0,
    };
    const tree = orgUnitRows(empty, new Set(['/']), { top: null });
    expect(tree.map((row) => row.label)).toEqual(['Deprovisioned']);
    expect(tree[0]).toMatchObject({ kind: 'aside', count: 3, depth: 0 });
    expect(tree[0].link).toContain('/devices?filters=');
  });

  it('keeps the root and the whole tree for coverage all', () => {
    const tree = orgUnitRows(answer, new Set(['/']));
    expect(
      tree.filter((row) => row.kind === 'row').map((row) => row.label),
    ).toEqual(['All organization units', 'Schools']);
  });
});

describe('the scoped user tree', () => {
  const rows = [
    { path: '/', ownUsers: 0, totalUsers: 462 },
    { path: '/Schools', ownUsers: 0, totalUsers: 462 },
    { path: '/Schools/Smith', ownUsers: 427, totalUsers: 427 },
    { path: '/Schools/Smith/Staff', ownUsers: 7, totalUsers: 7 },
    { path: '/Schools/Smith/Students', ownUsers: 420, totalUsers: 420 },
  ];
  const answer = userAnswer(rows);
  const top = topUnit(
    rows.filter((row) => row.ownUsers > 0).map((row) => row.path),
  );

  it('renders the tree from Smith with no root and no Schools row', () => {
    expect(top).toBe('/Schools/Smith');
    const tree = userOrgUnitRows(answer, new Set([top!]), { top });
    expect(
      tree.filter((row) => row.kind === 'row').map((row) => row.label),
    ).toEqual(['Smith', 'Staff', 'Students']);
  });

  it('drops the aggregated root from a multi-branch scoped tree', () => {
    const multi = [
      { path: '/', ownUsers: 0, totalUsers: 500 },
      { path: '/Schools/Smith', ownUsers: 35, totalUsers: 35 },
      { path: '/District Office', ownUsers: 12, totalUsers: 12 },
    ];
    const scope = {
      top: topUnit(
        multi.filter((row) => row.ownUsers > 0).map((row) => row.path),
      ),
    };
    expect(scope.top).toBe('/');
    const tree = userOrgUnitRows(userAnswer(multi), new Set(['/']), scope);
    expect(tree.map((row) => row.label)).toEqual(['Smith', 'District Office']);
  });

  it('keeps the root and the whole tree for coverage all', () => {
    const tree = userOrgUnitRows(answer, new Set(['/']));
    expect(
      tree.filter((row) => row.kind === 'row').map((row) => row.label),
    ).toEqual(['All organization units', 'Schools']);
  });
});

describe('the total rows', () => {
  const answer = deviceAnswer([]);
  const users = userAnswer([]);

  it('labels the device total In your access for a scoped person', () => {
    const total = deviceStatusRows(answer, true).find(
      (row) => row.kind === 'total',
    );
    expect(total?.label).toBe('In your access');
    expect(total?.aria).toBe('455 devices in your access');
  });

  it('labels the user total In your access for a scoped person', () => {
    const total = userStatusRows(users, true).find(
      (row) => row.kind === 'total',
    );
    expect(total?.label).toBe('In your access');
    expect(total?.aria).toBe('462 users in your access');
  });

  it('keeps In district for coverage all', () => {
    expect(
      deviceStatusRows(answer).find((row) => row.kind === 'total')?.label,
    ).toBe('In district');
    expect(
      userStatusRows(users).find((row) => row.kind === 'total')?.label,
    ).toBe('In district');
  });
});

describe('the status lines', () => {
  function devicePanel(scoped: boolean) {
    const store = {
      page: signal({
        matching: 455,
        total: 455,
        observedAt: '2026-11-30T13:21:00.000Z',
      }),
      pendingMatching: signal<number | null>(null),
      offline: signal(false),
      groupLimit: signal(false),
      sync: signal({ stale: false }),
      refreshStatus: signal(''),
      selection: { spec: signal<DeviceSelectionSpec | null>(null) },
      scoped: signal(scoped),
    };
    TestBed.configureTestingModule({
      providers: [{ provide: DevicesStore, useValue: store }],
    });
    const fixture = TestBed.createComponent(DeviceStatusPanel);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  function userPanel(scoped: boolean) {
    const store = {
      page: signal({
        matching: 462,
        total: 462,
        observedAt: '2026-11-30T13:12:00.000Z',
      }),
      offline: signal(false),
      sync: signal({ stale: false }),
      refreshStatus: signal(''),
      categoriesError: signal(''),
      categoriesRecovery: signal(false),
      attributes: signal([]),
      selection: { spec: signal(null) },
      scoped: signal(scoped),
    };
    TestBed.configureTestingModule({
      providers: [provideRouter([]), { provide: UsersStore, useValue: store }],
    });
    const fixture = TestBed.createComponent(UserStatusPanel);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  it('reads in your access on the Devices status line for a scoped person', () => {
    expect(devicePanel(true).textContent).toContain(
      '455 matching devices · 455 in your access',
    );
  });

  it('keeps in district on the Devices status line for coverage all', () => {
    expect(devicePanel(false).textContent).toContain(
      '455 matching devices · 455 in district',
    );
  });

  it('reads in your access on the Users status line for a scoped person', () => {
    expect(userPanel(true).textContent).toContain(
      '462 matching users · 462 in your access',
    );
  });

  it('keeps in district on the Users status line for coverage all', () => {
    expect(userPanel(false).textContent).toContain(
      '462 matching users · 462 in district',
    );
  });
});
