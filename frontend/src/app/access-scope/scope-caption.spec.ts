import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type {
  AssetAction,
  AssetCoverage,
  DeviceFleetStatus,
  UserFleetStatus,
} from '@campus/application-contracts';
import { describe, expect, it, vi } from 'vitest';
import { AuthStore } from '../auth.store';
import { FleetStatusPage } from '../fleet-status/fleet-status';
import { FleetStatusStore } from '../fleet-status/fleet-status.store';
import { AccessMeStore } from './access-me.store';
import { ScopeCaption } from './scope-caption';

type Entry = { action: AssetAction; coverage: AssetCoverage };

const meAnswer = (names: (string | null)[]) =>
  new Response(
    JSON.stringify({
      assetCoverage: [],
      scopeRevision: 1,
      assignments: names.map((collectionName, index) => ({
        roleName: `Role ${index + 1}`,
        collectionName,
      })),
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );

/** The preconditions of each check: the coverage entries and the route answer of the me read. */
function setup(options: {
  coverage?: Entry[];
  names?: (string | null)[];
  principal?: string;
}) {
  const session = signal({
    identity: {
      id: options.principal ?? 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      permissionVersion: 1,
      scopeRevision: 1,
      grants: [],
      assetCoverage:
        options.coverage ??
        ([{ action: 'devices:read', coverage: 'scoped' }] as Entry[]),
    },
    csrfToken: 'a'.repeat(64),
  });
  const request = vi.fn(async () =>
    meAnswer(options.names ?? ['Smith Elementary']),
  );
  TestBed.configureTestingModule({
    providers: [
      {
        provide: AuthStore,
        useValue: {
          session,
          metadata: () => ({ phase: 3 }),
          interrupted: signal(false),
          request,
        },
      },
    ],
  });
  const open = (actions: readonly AssetAction[]) => {
    const fixture = TestBed.createComponent(ScopeCaption);
    fixture.componentRef.setInput('actions', actions);
    fixture.detectChanges();
    return {
      fixture,
      element: fixture.nativeElement as HTMLElement,
      render: () => fixture.detectChanges(),
      destroy: () => fixture.destroy(),
    };
  };
  return { open, request, session, me: TestBed.inject(AccessMeStore) };
}

describe('the caption', () => {
  it('renders Your access with the collection name for scoped coverage', async () => {
    const { open } = setup({});
    const caption = open(['devices:read']);
    await vi.waitFor(() =>
      expect(caption.element.textContent).toContain('Your access'),
    );
    caption.render();
    expect(caption.element.querySelector('.scope-line')?.textContent).toContain(
      'Your access: Smith Elementary',
    );
    expect(
      caption.element.querySelector('.scope-line strong')?.textContent,
    ).toBe('Smith Elementary');
  });

  it('renders the visibility lock icon as decoration', async () => {
    const { open } = setup({});
    const caption = open(['devices:read']);
    await vi.waitFor(() =>
      expect(caption.element.querySelector('.scope-line')).toBeTruthy(),
    );
    caption.render();
    const icon = caption.element.querySelector('.material-symbols-outlined');
    expect(icon?.textContent?.trim()).toBe('visibility_lock');
    expect(icon?.getAttribute('aria-hidden')).toBe('true');
  });

  it('renders nothing for coverage all', async () => {
    const { open, request } = setup({
      coverage: [{ action: 'devices:read', coverage: 'all' }],
    });
    const caption = open(['devices:read']);
    await Promise.resolve();
    caption.render();
    expect(caption.element.querySelector('.scope-line')).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it('renders nothing for an action without coverage', async () => {
    const { open } = setup({
      coverage: [{ action: 'users:read', coverage: 'scoped' }],
    });
    const caption = open(['devices:read']);
    await Promise.resolve();
    caption.render();
    expect(caption.element.querySelector('.scope-line')).toBeNull();
  });

  it('renders nothing while the names are empty', async () => {
    const { open } = setup({ names: [] });
    const caption = open(['devices:read']);
    await vi.waitFor(() =>
      expect(caption.element.querySelector('.scope-line')).toBeNull(),
    );
  });

  it('renders nothing and no error line when the read fails', async () => {
    const { open, request } = setup({});
    request.mockResolvedValueOnce(new Response('', { status: 500 }));
    const caption = open(['devices:read']);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    caption.render();
    expect(caption.element.textContent?.trim()).toBe('');
  });
});

describe('the joined names', () => {
  it('joins two collections with a comma', async () => {
    const { open } = setup({
      coverage: [{ action: 'users:read', coverage: 'scoped' }],
      names: ['Smith Elementary', 'North Cluster'],
    });
    const caption = open(['users:read']);
    await vi.waitFor(() =>
      expect(
        caption.element.querySelector('.scope-line strong')?.textContent,
      ).toBe('Smith Elementary, North Cluster'),
    );
  });

  it('drops a null collection and a repeated name', async () => {
    const { open } = setup({
      names: [null, 'Smith Elementary', 'Smith Elementary', null],
    });
    const caption = open(['devices:read']);
    await vi.waitFor(() =>
      expect(
        caption.element.querySelector('.scope-line strong')?.textContent,
      ).toBe('Smith Elementary'),
    );
  });
});

describe('the me read on a page open', () => {
  it('sends one read for three page opens of the same person', async () => {
    const { open, request } = setup({});
    const devices = open(['devices:read']);
    const users = open(['devices:read', 'users:read']);
    const fleet = open(['devices:read', 'users:read']);
    await vi.waitFor(() =>
      expect(devices.element.querySelector('.scope-line')).toBeTruthy(),
    );
    users.render();
    fleet.render();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('sends one more read after a new scope revision', async () => {
    const { open, request, session } = setup({});
    const first = open(['devices:read']);
    await vi.waitFor(() =>
      expect(first.element.querySelector('.scope-line')).toBeTruthy(),
    );
    first.destroy();
    session.update((current) => ({
      ...current,
      identity: { ...current.identity, scopeRevision: 2 },
    }));
    open(['devices:read']);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
  });

  it('sends no read for coverage all', async () => {
    const { open, request } = setup({
      coverage: [
        { action: 'devices:read', coverage: 'all' },
        { action: 'users:read', coverage: 'all' },
      ],
    });
    open(['devices:read']);
    open(['devices:read', 'users:read']);
    expect(request).not.toHaveBeenCalled();
  });
});

describe('a caption that stays mounted', () => {
  it('reads and publishes the names of a new identity', async () => {
    const { open, request, session, me } = setup({});
    request.mockResolvedValueOnce(meAnswer(['Smith Elementary']));
    request.mockResolvedValueOnce(meAnswer(['North Cluster']));
    const caption = open(['devices:read']);
    await vi.waitFor(() => expect(me.names()).toEqual(['Smith Elementary']));
    session.update((current) => ({
      ...current,
      identity: {
        ...current.identity,
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      },
    }));
    TestBed.tick();
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(me.names()).toEqual(['North Cluster']));
    caption.render();
    expect(
      caption.element.querySelector('.scope-line strong')?.textContent,
    ).toBe('North Cluster');
  });

  it('reads and publishes the names of a new scope revision', async () => {
    const { open, request, session, me } = setup({});
    request.mockResolvedValueOnce(meAnswer(['Smith Elementary']));
    request.mockResolvedValueOnce(meAnswer(['North Cluster']));
    const caption = open(['devices:read']);
    await vi.waitFor(() => expect(me.names()).toEqual(['Smith Elementary']));
    session.update((current) => ({
      ...current,
      identity: { ...current.identity, scopeRevision: 2 },
    }));
    TestBed.tick();
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(me.names()).toEqual(['North Cluster']));
    caption.render();
    expect(
      caption.element.querySelector('.scope-line strong')?.textContent,
    ).toBe('North Cluster');
  });
});

const deviceAnswer = (): DeviceFleetStatus =>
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
    readAt: '2026-11-30T14:25:00.000Z',
    timeZone: 'America/New_York',
    cutoffs: {},
    devices: {
      population: 455,
      total: 455,
      active: 450,
      disabled: 5,
      deprovisioned: 0,
      otherStatus: 0,
    },
    orgUnits: {
      rows: [{ path: '/Schools/Smith', own: 455, total: 455 }],
      truncated: false,
    },
    contact: null,
    battery: null,
    autoUpdate: null,
  }) as unknown as DeviceFleetStatus;

const userAnswer = (): UserFleetStatus =>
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
    readAt: '2026-11-30T14:25:00.000Z',
    cutoffs: {},
    users: {
      population: 462,
      total: 462,
      active: 460,
      suspended: 2,
      archived: 0,
      admins: 3,
      adminsWithoutTwoStep: 1,
    },
    orgUnits: {
      rows: [{ path: '/Schools/Smith', ownUsers: 462, totalUsers: 462 }],
      truncated: false,
    },
  }) as unknown as UserFleetStatus;

/** The Fleet Status page with one coverage answer for each read action. */
function setupFleetStatus(options: {
  coverage?: Entry[];
  names?: (string | null)[];
  device?: DeviceFleetStatus;
  users?: UserFleetStatus;
}) {
  const state = signal<DeviceFleetStatus | null>(
    options.device ?? deviceAnswer(),
  );
  const userState = signal<UserFleetStatus | null>(
    options.users ?? userAnswer(),
  );
  const store = {
    answer: state,
    sync: () => state()?.sync ?? null,
    loading: signal(false),
    loaded: signal(true),
    denied: signal(false),
    error: signal(''),
    offline: signal(false),
    starting: signal(false),
    refreshing: signal(false),
    refreshPending: signal(false),
    readable: signal(true),
    userAnswer: userState,
    userSync: () => userState()?.sync ?? null,
    userLoading: signal(false),
    userLoaded: signal(true),
    userDenied: signal(false),
    userError: signal(''),
    userOffline: signal(false),
    userStarting: signal(false),
    userRefreshing: signal(false),
    userRefreshPending: signal(false),
    userReadable: signal(true),
    scoped: signal(
      (
        options.coverage ?? [{ action: 'devices:read', coverage: 'scoped' }]
      ).some(
        (entry) =>
          entry.action === 'devices:read' && entry.coverage === 'scoped',
      ),
    ),
    fullSync: signal(
      (
        options.coverage ?? [{ action: 'devices:read', coverage: 'scoped' }]
      ).some(
        (entry) => entry.action === 'devices:read' && entry.coverage === 'all',
      ),
    ),
    userScoped: signal(
      (
        options.coverage ?? [{ action: 'devices:read', coverage: 'scoped' }]
      ).some(
        (entry) => entry.action === 'users:read' && entry.coverage === 'scoped',
      ),
    ),
    userFullSync: signal(
      (
        options.coverage ?? [{ action: 'devices:read', coverage: 'scoped' }]
      ).some(
        (entry) => entry.action === 'users:read' && entry.coverage === 'all',
      ),
    ),
    init: vi.fn().mockResolvedValue(undefined),
    initUsers: vi.fn().mockResolvedValue(undefined),
    leave: vi.fn(),
    retry: vi.fn(),
    retryUsers: vi.fn(),
    refreshAll: vi.fn().mockResolvedValue(undefined),
    refreshUsers: vi.fn().mockResolvedValue(undefined),
  };
  const session = signal({
    identity: {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      permissionVersion: 1,
      scopeRevision: 1,
      grants: [],
      assetCoverage:
        options.coverage ??
        ([{ action: 'devices:read', coverage: 'scoped' }] as Entry[]),
    },
    csrfToken: 'a'.repeat(64),
  });
  const request = vi.fn(async () =>
    meAnswer(options.names ?? ['Smith Elementary']),
  );
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: FleetStatusStore, useValue: store },
      {
        provide: AuthStore,
        useValue: {
          session,
          metadata: () => ({ phase: 3 }),
          interrupted: signal(false),
          request,
        },
      },
    ],
  });
  const fixture = TestBed.createComponent(FleetStatusPage);
  fixture.detectChanges();
  const element = fixture.nativeElement as HTMLElement;
  return { element, fixture, store };
}

describe('the Fleet Status header', () => {
  it('renders the caption after the subtitle inside the header', async () => {
    const { element, fixture } = setupFleetStatus({});
    await vi.waitFor(() =>
      expect(element.querySelector('header .scope-line')).toBeTruthy(),
    );
    fixture.detectChanges();
    const header = element.querySelector('header.page-header');
    const order = [...(header?.children ?? [])].map((child) =>
      child.tagName.toLowerCase(),
    );
    expect(order.indexOf('app-scope-caption')).toBeGreaterThan(
      order.indexOf('p'),
    );
    expect(header?.querySelector('.scope-line')?.textContent).toContain(
      'Your access: Smith Elementary',
    );
  });

  it('renders no caption for coverage all', async () => {
    const { element, fixture } = setupFleetStatus({
      coverage: [
        { action: 'devices:read', coverage: 'all' },
        { action: 'users:read', coverage: 'all' },
      ],
    });
    await Promise.resolve();
    fixture.detectChanges();
    expect(element.querySelector('.scope-line')).toBeNull();
  });

  it('hides Refresh Devices and Refresh Users from a scoped person', async () => {
    const { element } = setupFleetStatus({});
    const labels = [...element.querySelectorAll('button')].map((button) =>
      button.textContent?.replace(/\s+/g, ' ').trim(),
    );
    expect(labels).not.toContain('Refresh Devices');
    expect(labels).not.toContain('Refresh Users');
  });

  it('shows Refresh Devices and Refresh Users for coverage all', async () => {
    const { element } = setupFleetStatus({
      coverage: [
        { action: 'devices:read', coverage: 'all' },
        { action: 'users:read', coverage: 'all' },
      ],
    });
    const labels = [...element.querySelectorAll('button')].map((button) =>
      button.textContent?.replace(/\s+/g, ' ').trim(),
    );
    expect(labels).toContain('Refresh Devices');
    expect(labels).toContain('Refresh Users');
  });
});

/** The status counts of a scoped answer, with the same totals as the whole district. */
function scopedTrees(): {
  device: DeviceFleetStatus;
  users: UserFleetStatus;
} {
  const device = deviceAnswer();
  const users = userAnswer();
  return {
    device: {
      ...device,
      orgUnits: {
        rows: [
          { path: '/', own: 0, total: 455 },
          { path: '/Schools', own: 0, total: 455 },
          { path: '/Schools/Smith', own: 0, total: 455 },
          { path: '/Schools/Smith/Staff', own: 35, total: 35 },
          { path: '/Schools/Smith/Students', own: 420, total: 420 },
        ],
        truncated: false,
      },
    },
    users: {
      ...users,
      orgUnits: {
        rows: [
          { path: '/', ownUsers: 0, totalUsers: 462 },
          { path: '/Schools', ownUsers: 0, totalUsers: 462 },
          { path: '/Schools/Smith', ownUsers: 0, totalUsers: 462 },
          { path: '/Schools/Smith/Staff', ownUsers: 48, totalUsers: 48 },
          {
            path: '/Schools/Smith/Students',
            ownUsers: 414,
            totalUsers: 414,
          },
        ],
        truncated: false,
      },
    },
  };
}

describe('the Fleet Status totals', () => {
  it('labels both totals In your access for a scoped person', () => {
    const { element } = setupFleetStatus({
      coverage: [
        { action: 'devices:read', coverage: 'scoped' },
        { action: 'users:read', coverage: 'scoped' },
      ],
    });
    const names = [...element.querySelectorAll('a.count-link')].map((link) =>
      link.getAttribute('aria-label'),
    );
    expect(names).toContain('455 devices in your access');
    expect(names).toContain('462 users in your access');
    expect(element.textContent).toContain('In your access');
    expect(element.textContent).not.toContain('In district');
  });

  it('keeps In district for coverage all', () => {
    const { element } = setupFleetStatus({
      coverage: [
        { action: 'devices:read', coverage: 'all' },
        { action: 'users:read', coverage: 'all' },
      ],
    });
    const names = [...element.querySelectorAll('a.count-link')].map((link) =>
      link.getAttribute('aria-label'),
    );
    expect(names).toContain('455 devices in district');
    expect(element.textContent).toContain('In district');
    expect(element.textContent).not.toContain('In your access');
  });
});

/** The labels of one named count table, so a check cannot borrow a label from its twin. */
function treeLabels(
  element: HTMLElement,
  name: string,
): (string | undefined)[] {
  const table = element.querySelector(`table[aria-label="${name}"]`);
  return [...(table?.querySelectorAll('.tree-label') ?? [])].map((label) =>
    label.textContent?.trim(),
  );
}

/** The closed-tree height that one named tree region draws. */
function treeHeight(element: HTMLElement, name: string): string {
  const region = element.querySelector(
    `[role="region"][aria-label="${name}"]`,
  ) as HTMLElement | null;
  return region?.style.getPropertyValue('--tree-closed-height') ?? '';
}

describe('the Fleet Status scoped trees', () => {
  it('starts both trees at the top unit and keeps the Deprovisioned row', () => {
    const answers = scopedTrees();
    const { element } = setupFleetStatus({
      coverage: [
        { action: 'devices:read', coverage: 'scoped' },
        { action: 'users:read', coverage: 'scoped' },
      ],
      device: answers.device,
      users: answers.users,
    });
    expect(treeLabels(element, 'Devices by organization unit')).toEqual([
      'Smith',
      'Staff',
      'Students',
      'Deprovisioned',
    ]);
    expect(treeLabels(element, 'Users by organization unit')).toEqual([
      'Smith',
      'Staff',
      'Students',
    ]);
    expect(treeHeight(element, 'Devices by organization unit rows')).toBe(
      '185px',
    );
  });

  it('keeps the Deprovisioned row when no scoped unit holds a device', () => {
    const answer = {
      ...deviceAnswer(),
      devices: {
        population: 0,
        total: 3,
        active: 0,
        disabled: 0,
        deprovisioned: 3,
        otherStatus: 0,
      },
      orgUnits: { rows: [], truncated: false },
    } as DeviceFleetStatus;
    const { element } = setupFleetStatus({
      coverage: [
        { action: 'devices:read', coverage: 'scoped' },
        { action: 'users:read', coverage: 'scoped' },
      ],
      device: answer,
    });
    expect(treeLabels(element, 'Devices by organization unit')).toEqual([
      'Deprovisioned',
    ]);
    expect(treeHeight(element, 'Devices by organization unit rows')).toBe(
      '77px',
    );
  });

  it('keeps the root and every ancestor for coverage all', () => {
    const answers = scopedTrees();
    const { element } = setupFleetStatus({
      coverage: [
        { action: 'devices:read', coverage: 'all' },
        { action: 'users:read', coverage: 'all' },
      ],
      device: answers.device,
      users: answers.users,
    });
    expect(treeLabels(element, 'Devices by organization unit')).toEqual([
      'All organization units',
      'Schools',
      'Deprovisioned',
    ]);
    expect(treeLabels(element, 'Users by organization unit')).toEqual([
      'All organization units',
      'Schools',
    ]);
  });
});
