import { computed, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { vi } from 'vitest';
import type {
  DeviceFleetStatus,
  UserFleetStatus,
} from '@campus/application-contracts';
import { userFleetStatusLink } from '@campus/application-contracts';
import { formatTimestamp } from '../jobs/job-fields';
import { FleetStatusPage } from './fleet-status';
import { FleetStatusStore } from './fleet-status.store';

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
      active: 4780,
      disabled: 32,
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
    autoUpdate: null,
    ...overrides,
  };
}

function setup(
  options: {
    answer?: DeviceFleetStatus | null;
    loaded?: boolean;
    loading?: boolean;
    denied?: boolean;
    readable?: boolean;
    error?: string;
    userAnswer?: UserFleetStatus | null;
    userReadable?: boolean;
    userLoaded?: boolean;
    userError?: string;
    userDenied?: boolean;
  } = {},
) {
  const state = signal<DeviceFleetStatus | null>(
    options.answer === undefined ? answer() : options.answer,
  );
  const userState = signal<UserFleetStatus | null>(options.userAnswer ?? null);
  const starting = signal(false);
  const userStarting = signal(false);
  const store = {
    answer: state,
    sync: computed(() => state()?.sync ?? null),
    loading: signal(options.loading ?? false),
    loaded: signal(options.loaded ?? true),
    denied: signal(options.denied ?? false),
    error: signal(options.error ?? ''),
    offline: signal(false),
    starting,
    refreshing: computed(() => state()?.sync?.status === 'running'),
    refreshPending: computed(
      () => starting() || state()?.sync?.status === 'running',
    ),
    readable: signal(options.readable ?? true),
    userAnswer: userState,
    userSync: computed(() => userState()?.sync ?? null),
    userLoading: signal(false),
    userLoaded: signal(options.userLoaded ?? true),
    userDenied: signal(options.userDenied ?? false),
    userError: signal(options.userError ?? ''),
    userOffline: signal(false),
    userStarting,
    userRefreshing: computed(() => userState()?.sync?.status === 'running'),
    userRefreshPending: computed(
      () => userStarting() || userState()?.sync?.status === 'running',
    ),
    userReadable: signal(options.userReadable ?? false),
    init: vi.fn().mockResolvedValue(undefined),
    initUsers: vi.fn().mockResolvedValue(undefined),
    leave: vi.fn(),
    retry: vi.fn(),
    retryUsers: vi.fn(),
    refreshAll: vi.fn().mockResolvedValue(undefined),
    refreshUsers: vi.fn().mockResolvedValue(undefined),
  };
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: FleetStatusStore, useValue: store },
    ],
  });
  const fixture = TestBed.createComponent(FleetStatusPage);
  fixture.detectChanges();
  const element = fixture.nativeElement as HTMLElement;
  const text = () => element.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  const button = (name: string) =>
    [...element.querySelectorAll('button')].find(
      (candidate) =>
        candidate.textContent?.replace(/\s+/g, ' ').trim() === name,
    );
  const countLink = (name: string) =>
    element.querySelector<HTMLAnchorElement>(
      `a.count-link[aria-label="${name}"]`,
    );
  const section = (title: string) =>
    [...element.querySelectorAll('section.sec')].find(
      (candidate) =>
        candidate.querySelector('h2')?.textContent?.trim() === title,
    );
  return { store, fixture, element, text, button, countLink, section };
}

it('shows the page title and subtitle', () => {
  const { element, text } = setup();
  expect(element.querySelector('h1')?.textContent).toBe('Fleet Status');
  expect(element.querySelector('.subtitle')?.textContent).toBe(
    'Inventory counts',
  );
  expect(text()).toContain('Devices by organization unit');
});

it('shows the loading line while the first read runs', () => {
  const { text } = setup({ answer: null, loaded: false, loading: true });
  expect(text()).toContain('Loading device inventory…');
  expect(text()).not.toContain('Devices by organization unit');
});

it('shows the route failure with Try again and keeps no zero counts', () => {
  const { text, button, store } = setup({
    answer: null,
    loaded: false,
    error: 'The device counts did not load.',
  });
  expect(text()).toContain('The device counts did not load.');
  button('Try again')?.click();
  expect(store.retry).toHaveBeenCalled();
  expect(text()).not.toContain('Devices by organization unit');
});

it('shows the connection card without a Google connection', () => {
  const { text, element } = setup({ answer: answer({ sync: null }) });
  expect(text()).toContain('Connect Google Workspace');
  expect(text()).toContain(
    'Devices come from the connected Google Workspace customer.',
  );
  expect(
    element.querySelector('a[href="/google-connection"]')?.textContent?.trim(),
  ).toBe('Open Google connection');
});

it('shows the first-run card with Refresh Devices', () => {
  const { text, button, store } = setup({
    answer: answer({
      sync: {
        customerId: 'C0123456',
        generation: 1,
        status: 'never',
        observedAt: null,
        deviceCount: 0,
        failure: null,
        telemetryFailure: null,
        startedAt: null,
        checkedAt: null,
        stale: false,
      },
      devices: null,
      orgUnits: null,
      contact: null,
      battery: null,
    }),
  });
  expect(text()).toContain('No inventory yet');
  expect(text()).toContain(
    'Campus Commander has not read devices or users from Google Workspace.',
  );
  expect(text()).not.toContain('Devices by organization unit');
  expect(text()).toContain('Refresh Devices');
  expect(text()).not.toContain('Refresh Users');
  button('Refresh Devices')?.click();
  expect(store.refreshAll).toHaveBeenCalled();
});

it('shows the running lines during the first sync', () => {
  const { text } = setup({
    answer: answer({
      sync: {
        customerId: 'C0123456',
        generation: 1,
        status: 'running',
        observedAt: null,
        deviceCount: 0,
        failure: null,
        telemetryFailure: null,
        startedAt: '2026-11-30T14:20:00.000Z',
        checkedAt: '2026-11-30T14:20:00.000Z',
        stale: false,
      },
      devices: null,
      orgUnits: null,
      contact: null,
      battery: null,
    }),
  });
  expect(text()).toContain('Reading devices from Google Workspace');
  expect(text()).toContain(
    'The inventory appears here when the refresh finishes.',
  );
});

it('shows the failure text when the first sync failed', () => {
  const { text } = setup({
    answer: answer({
      sync: {
        customerId: 'C0123456',
        generation: 1,
        status: 'failed',
        observedAt: null,
        deviceCount: 0,
        failure: 'quota',
        telemetryFailure: null,
        startedAt: null,
        checkedAt: null,
        stale: false,
      },
      devices: null,
      orgUnits: null,
      contact: null,
      battery: null,
    }),
  });
  expect(text()).toContain('Google limited the requests. Refresh again later.');
});

it('renders the three device sections with their counts and meta lines', () => {
  const { section, text } = setup();
  const ou = section('Devices by organization unit');
  const contact = section('No recent contact');
  const battery = section('Battery');
  expect(ou).toBeDefined();
  expect(contact).toBeDefined();
  expect(battery).toBeDefined();
  expect(ou?.textContent?.replace(/\s+/g, ' ')).toContain(
    'Devices in each unit and the units inside it.',
  );
  for (const meta of [ou, contact, battery]) {
    expect(meta?.textContent).toContain('No data');
    expect(meta?.textContent).toContain('Observed');
  }
  expect(ou?.textContent).toContain('4,812 devices');
  expect(contact?.textContent).toContain('364 devices');
  expect(battery?.textContent).toContain('No data 487');
  expect(text()).toContain('Normal');
  expect(text()).toContain('No battery report');
  expect(text()).toContain('Deprovisioned');
});

it('builds every count link with the FS1a function', () => {
  const { countLink } = setup();
  const filters = (href: string | null | undefined) =>
    new URL(href ?? '', 'http://router').searchParams.get('filters');
  expect(filters(countLink('205 devices, battery Replace now')?.href)).toBe(
    JSON.stringify([
      { field: 'status', operator: 'is', values: ['ACTIVE', 'DISABLED'] },
      { field: 'battery', operator: 'is', values: ['replace-now'] },
    ]),
  );
  expect(
    filters(countLink('364 devices with no recent contact')?.href),
  ).toContain('beforeOrEmpty');
  expect(filters(countLink('37 deprovisioned devices')?.href)).toContain(
    'DEPROVISIONED',
  );
  expect(
    countLink('205 devices, battery Replace now')
      ?.getAttribute('href')
      ?.split('?')[0],
  ).toBe('/devices');
});

it('shows a zero count as plain secondary text', () => {
  const { section, countLink } = setup({
    answer: answer({
      devices: {
        population: 4812,
        total: 4812,
        active: 4812,
        disabled: 0,
        deprovisioned: 0,
        otherStatus: 0,
      },
    }),
  });
  const ou = section('Devices by organization unit');
  expect(countLink('0 deprovisioned devices')).toBeNull();
  const zero = [...(ou?.querySelectorAll('.zero') ?? [])].find(
    (candidate) => candidate.textContent?.trim() === '0',
  );
  expect(zero).toBeDefined();
  expect(zero?.closest('a')).toBeNull();
});

it('opens and closes one organization unit from its toggle', () => {
  const { fixture, element, section } = setup();
  const ou = section('Devices by organization unit');
  const toggle = ou?.querySelector<HTMLButtonElement>(
    'button[aria-label="Expand /Students"]',
  );
  expect(toggle?.getAttribute('aria-expanded')).toBe('false');
  toggle?.focus();
  toggle?.click();
  fixture.detectChanges();
  expect(toggle?.getAttribute('aria-expanded')).toBe('true');
  expect(document.activeElement).toBe(toggle);
  const text = ou?.textContent?.replace(/\s+/g, ' ') ?? '';
  expect(text).toContain('High School');
  expect(text).toContain('1,904');
  // The root keeps the first level open.
  expect(element.querySelector('[aria-label="Expand /Carts"]')).not.toBeNull();
});

it('marks a failed sync Failed and shows the built stale banner', () => {
  const { text, element } = setup({
    answer: answer({
      sync: {
        customerId: 'C0123456',
        generation: 1,
        status: 'failed',
        observedAt: '2026-11-30T12:12:00.000Z',
        deviceCount: 4812,
        failure: 'quota',
        telemetryFailure: null,
        startedAt: null,
        checkedAt: null,
        stale: true,
      },
    }),
  });
  expect(text()).toContain('Last full sync');
  expect(text()).toContain('Failed');
  expect(text()).toContain('Inventory observation is stale');
  expect(text()).toContain(
    'Google limited the requests. Refresh again later. Current data stays visible during refresh.',
  );
  expect(
    element.querySelector('.fresh .failed')?.textContent?.replace(/\s+/g, ' '),
  ).toContain('Failed');
  expect(element.querySelectorAll('section.sec.is-stale')).toHaveLength(3);
  expect(text()).toContain('4,812 devices');
});

it('keeps the counts and marks each section stale', () => {
  const { text, element } = setup({
    answer: answer({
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
        stale: true,
      },
    }),
  });
  expect(text()).not.toContain('Inventory observation is stale');
  expect(element.querySelectorAll('section.sec.is-stale')).toHaveLength(3);
  expect(
    [...element.querySelectorAll('.sec-head .stale')].map((marker) =>
      marker.textContent?.replace('history_toggle_off', '').trim(),
    ),
  ).toEqual(['Stale', 'Stale', 'Stale']);
});

it('shows the telemetry state inside the battery section only', () => {
  const { section, text } = setup({
    answer: answer({
      sync: {
        customerId: 'C0123456',
        generation: 1,
        status: 'ready',
        observedAt: '2026-11-30T12:12:00.000Z',
        deviceCount: 4812,
        failure: null,
        telemetryFailure: 'permission-denied',
        startedAt: null,
        checkedAt: null,
        stale: false,
      },
      battery: {
        normal: 0,
        replaceSoon: 0,
        replaceNow: 0,
        noReport: 0,
        unavailable: 4812,
      },
    }),
  });
  const battery = section('Battery');
  expect(battery?.textContent?.replace(/\s+/g, ' ')).toContain(
    'Battery data is unavailable',
  );
  expect(battery?.textContent?.replace(/\s+/g, ' ')).toContain(
    'Google denied battery telemetry access.',
  );
  expect(text()).toContain('No data 4,812');
  expect(section('No recent contact')?.textContent).not.toContain(
    'Battery data is unavailable',
  );
});

it('hides the page after a 403', () => {
  const { text, element } = setup({
    answer: null,
    denied: true,
    loaded: true,
  });
  expect(element.querySelector('h1')?.textContent).toBe('Fleet Status');
  expect(text()).not.toContain('Devices by organization unit');
  expect(text()).not.toContain('No recent contact');
  expect(text()).not.toContain('Battery');
  expect(text()).not.toContain('Refresh Devices');
});

it('reads Refreshing… and disables Refresh Devices while a sync runs', () => {
  const { text, element, button, store } = setup({
    answer: answer({
      sync: {
        customerId: 'C0123456',
        generation: 1,
        status: 'running',
        observedAt: '2026-11-30T12:12:00.000Z',
        deviceCount: 4812,
        failure: null,
        telemetryFailure: null,
        startedAt: '2026-11-30T14:20:00.000Z',
        checkedAt: '2026-11-30T14:20:00.000Z',
        stale: false,
      },
    }),
  });
  expect(text()).toContain('Refreshing…');
  const refresh = button('Refreshing…') as HTMLButtonElement;
  expect(refresh.disabled).toBe(false);
  expect(refresh.getAttribute('aria-disabled')).toBe('true');
  expect(text()).toContain('4,812 devices');
  refresh.click();
  expect(store.refreshAll).not.toHaveBeenCalled();
  expect(element.querySelectorAll('section.sec')).toHaveLength(3);
});

it('shows the exact time on hover and on keyboard focus', () => {
  const { element } = setup();
  const time = element.querySelector<HTMLElement>('.fresh .time');
  const exact = formatTimestamp('2026-11-30T12:12:00.000Z');
  expect(time?.getAttribute('title')).toBe(exact);
  expect(time?.getAttribute('aria-label')).toContain(exact);
  expect(time?.getAttribute('tabindex')).toBe('0');
  expect(time?.querySelector('.exact')?.textContent).toBe(exact);
  // The browser check proves the reveal: the unit environment applies no focus style.
});

it('keeps Try again after a failed reread and keeps the cached sections', () => {
  const { section, button, store, text } = setup({
    error: 'The device counts did not load.',
  });
  expect(text()).toContain('The device counts did not load.');
  expect(section('Battery')).toBeDefined();
  const retry = button('Try again');
  expect(retry).toBeDefined();
  retry?.click();
  expect(store.retry).toHaveBeenCalled();
});

it('hides the sections when Device Read disappears', () => {
  const { text } = setup({ readable: false });
  expect(text()).toContain('Fleet Status');
  expect(text()).not.toContain('Devices by organization unit');
  expect(text()).not.toContain('Refresh Devices');
});

it('closes the root from its toggle and keeps focus', () => {
  const { fixture, element, section } = setup();
  const ou = section('Devices by organization unit');
  const toggle = ou?.querySelector<HTMLButtonElement>(
    'button[aria-label="Collapse /"]',
  );
  expect(toggle?.getAttribute('aria-expanded')).toBe('true');
  toggle?.focus();
  toggle?.click();
  fixture.detectChanges();
  expect(toggle?.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(toggle);
  expect(element.querySelector('[aria-label="Expand /Carts"]')).toBeNull();
  expect(element.querySelector('[aria-label="Expand /"]')).not.toBeNull();
});

const metaLines: [number, string][] = [
  [0, '0 devices'],
  [1, '1 device'],
  [2, '2 devices'],
];

it.each(metaLines)(
  'writes the section meta line for a population of %i',
  (population, line) => {
    const { section } = setup({
      answer: answer({
        devices: {
          population,
          total: population,
          active: population,
          disabled: 0,
          deprovisioned: 0,
          otherStatus: 0,
        },
        orgUnits: {
          rows: [{ path: '/', own: 0, total: population }],
          truncated: false,
        },
        contact: {
          days0to7: population,
          days8to28: 0,
          days29to90: 0,
          over90: 0,
          never: 0,
          noRecentContact: population,
        },
        battery: {
          normal: population,
          replaceSoon: 0,
          replaceNow: 0,
          noReport: 0,
          unavailable: 0,
        },
      }),
    });
    for (const title of [
      'Devices by organization unit',
      'No recent contact',
      'Battery',
    ]) {
      expect(
        section(title)?.querySelector('.sec-meta .total')?.textContent,
      ).toBe(line);
    }
  },
);

/** The user answer of the stored design: 6,240 users and 112 suspended of them. */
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
      active: 5986,
      suspended: 112,
      archived: 142,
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

/** A device answer from before the first full sync. */
function neverAnswer(): DeviceFleetStatus {
  return answer({
    sync: {
      customerId: 'C0123456',
      generation: 1,
      status: 'never',
      observedAt: null,
      deviceCount: 0,
      failure: null,
      telemetryFailure: null,
      startedAt: null,
      checkedAt: null,
      stale: false,
    },
    devices: null,
    orgUnits: null,
    contact: null,
    battery: null,
  });
}

const withUsers = {
  userReadable: true,
  userAnswer: userAnswer(),
};

it('renders the Users line and the two user sections with their counts', () => {
  const { section, element, text } = setup(withUsers);
  const line = [...element.querySelectorAll<HTMLElement>('.fresh')].find(
    (candidate) => candidate.querySelector('.what')?.textContent === 'Users',
  );
  expect(line).toBeDefined();
  expect(line?.textContent).toContain('Last full sync');
  expect(line?.querySelector('mat-icon')?.textContent?.trim()).toBe('group');

  const users = section('Users by organization unit');
  const suspended = section('Suspended users');
  expect(users).toBeDefined();
  expect(suspended).toBeDefined();
  expect(users?.textContent?.replace(/\s+/g, ' ')).toContain(
    'Users in each unit and the units inside it.',
  );
  expect(users?.textContent).toContain('6,240 users');
  expect(users?.textContent).toContain('No data 0');
  expect(users?.textContent).toContain('Observed');
  const ouCells = [...(users?.querySelectorAll('td') ?? [])].map(
    (cell) =>
      cell.querySelector('.tree-label, a, span.num')?.textContent?.trim() ??
      cell.textContent?.trim(),
  );
  expect(ouCells).toEqual([
    'All organization units',
    '6,240',
    'Staff',
    '850',
    'Students',
    '5,390',
  ]);
  expect(suspended?.textContent?.replace(/\s+/g, ' ')).toContain(
    'Google users in the Suspended state.',
  );
  expect(suspended?.textContent).toContain('112 users');
  const suspendedCells = [...(suspended?.querySelectorAll('td') ?? [])].map(
    (cell) => cell.textContent?.trim(),
  );
  expect(suspendedCells).toEqual([
    '/Staff',
    '13',
    '/Students/High School',
    '61',
    '/Students/Middle School',
    '38',
    'Suspended',
    '112',
  ]);
  // The device sections keep their place before the user sections.
  expect(text()).toContain('Devices by organization unit');
  expect(
    [...element.querySelectorAll('section.sec h2')].map((heading) =>
      heading.textContent?.trim(),
    ),
  ).toEqual([
    'Devices by organization unit',
    'No recent contact',
    'Battery',
    'Users by organization unit',
    'Suspended users',
  ]);
});

it('builds every user count link with the FS3a function', () => {
  const { countLink } = setup(withUsers);
  const answer = userAnswer();
  const filters = (href: string | null | undefined) =>
    new URL(href ?? '', 'http://router').searchParams.get('filters');
  for (const [name, key] of [
    [
      '6,240 users in all organization units',
      { section: 'orgUnits', path: '/' },
    ],
    ['850 users in /Staff', { section: 'orgUnits', path: '/Staff' }],
    ['13 users, suspended in /Staff', { section: 'suspended', path: '/Staff' }],
    ['112 users, suspended', { section: 'users', key: 'suspended' }],
  ] as const) {
    const link = countLink(name);
    expect(link, name).not.toBeNull();
    expect(link?.getAttribute('href')?.split('?')[0]).toBe('/users');
    expect(filters(link?.href)).toBe(
      new URL(
        userFleetStatusLink(answer, key) ?? '',
        'http://router',
      ).searchParams.get('filters'),
    );
  }
  // The subtree reference is the only one that needs the expansion, so the link carries it.
  expect(filters(countLink('850 users in /Staff')?.href)).toContain('within');
  expect(filters(countLink('112 users, suspended')?.href)).toContain(
    '"suspended"',
  );
});

it('shows a zero user count as plain secondary text', () => {
  const { section, countLink } = setup({
    userReadable: true,
    userAnswer: userAnswer({
      users: {
        total: 6240,
        active: 6240,
        suspended: 0,
        archived: 0,
        admins: 48,
        adminsWithoutTwoStep: 9,
      },
    }),
  });
  expect(countLink('0 users, suspended')).toBeNull();
  const suspended = section('Suspended users');
  const zero = [...(suspended?.querySelectorAll('.zero') ?? [])].find(
    (candidate) => candidate.textContent?.trim() === '0',
  );
  expect(zero).toBeDefined();
  expect(zero?.closest('a')).toBeNull();
});

it('opens and closes a user organization unit from its own toggle', () => {
  const { fixture, element, section } = setup(withUsers);
  const users = section('Users by organization unit');
  const toggle = users?.querySelector<HTMLButtonElement>(
    'button[aria-label="Expand /Students"]',
  );
  expect(toggle?.getAttribute('aria-expanded')).toBe('false');
  toggle?.focus();
  toggle?.click();
  fixture.detectChanges();
  expect(toggle?.getAttribute('aria-expanded')).toBe('true');
  expect(document.activeElement).toBe(toggle);
  const text = users?.textContent?.replace(/\s+/g, ' ') ?? '';
  expect(text).toContain('High School');
  expect(text).toContain('2,980');
  expect(text).toContain('Middle School');
  expect(text).toContain('2,410');
  // The device tree keeps its own closed rows (frame 02).
  expect(
    element.querySelector('[aria-label="Expand /Students"]'),
  ).not.toBeNull();
});

it('shows the user route failure and keeps the device sections', () => {
  const { section, text, button, store } = setup({
    userReadable: true,
    userError: 'The user counts did not load.',
  });
  expect(text()).toContain('The user counts did not load.');
  expect(section('Battery')).toBeDefined();
  expect(section('Users by organization unit')).toBeUndefined();
  const retry = [...text().matchAll(/Try again/g)];
  expect(retry).toHaveLength(1);
  button('Try again')?.click();
  expect(store.retryUsers).toHaveBeenCalled();
});

it('hides the user sections after a user 403 and keeps the device sections', () => {
  const { section, text } = setup({ userReadable: true, userDenied: true });
  expect(section('Battery')).toBeDefined();
  expect(section('Users by organization unit')).toBeUndefined();
  expect(section('Suspended users')).toBeUndefined();
  expect(text()).not.toContain('Refresh Users');
});

it('marks a failed user sync Failed and shows the built user banner', () => {
  const { text, element } = setup({
    userReadable: true,
    userAnswer: userAnswer({
      sync: {
        customerId: 'C0123456',
        generation: 1,
        status: 'failed',
        observedAt: '2026-11-30T11:08:00.000Z',
        userCount: 6240,
        failure: 'quota',
        startedAt: null,
        checkedAt: null,
        stale: true,
      },
    }),
  });
  const line = [...element.querySelectorAll<HTMLElement>('.fresh')].find(
    (candidate) => candidate.querySelector('.what')?.textContent === 'Users',
  );
  expect(line?.querySelector('.failed')?.textContent).toContain('Failed');
  expect(text()).toContain('Directory observation is stale');
  // The built user failure text projects into the banner (design section 10.5, UI-08).
  expect(text()).toContain('Google limited the requests. Refresh again later.');
  expect(text()).toContain('Current data stays visible during refresh.');
  // The device half stays as it was.
  expect(element.querySelectorAll('section.sec.is-stale')).toHaveLength(2);
  expect(text()).toContain('6,240 users');
});

/** A user answer whose first full sync failed before any data arrived. */
function failedFirstUserAnswer(): UserFleetStatus {
  return userAnswer({
    sync: {
      customerId: 'C0123456',
      generation: 1,
      status: 'failed',
      observedAt: null,
      userCount: 0,
      failure: 'quota',
      startedAt: null,
      checkedAt: null,
      stale: false,
    },
    users: null,
    orgUnits: null,
  });
}

it('shows the user failure text in the shared first-run card', () => {
  const { text } = setup({
    answer: neverAnswer(),
    userReadable: true,
    userAnswer: failedFirstUserAnswer(),
  });
  expect(text()).toContain('No inventory yet');
  expect(text()).toContain('Google limited the requests. Refresh again later.');
  expect(text()).not.toContain(
    'Campus Commander has not read devices or users from Google Workspace.',
  );
});

it('shows the user failure text in the user-only first-run card', () => {
  const { text, section } = setup({
    readable: false,
    loaded: false,
    answer: null,
    userReadable: true,
    userAnswer: failedFirstUserAnswer(),
  });
  expect(text()).toContain('No inventory yet');
  expect(text()).toContain('Google limited the requests. Refresh again later.');
  expect(text()).not.toContain('Reading devices from Google Workspace');
  expect(section('Users by organization unit')).toBeUndefined();
});

it('renders the device part while the user read is pending', () => {
  const { text, section, element } = setup({
    userReadable: true,
    userLoaded: false,
    userAnswer: null,
  });
  // The published device half renders, and the user half still reports its read.
  expect(text()).toContain('Loading user counts…');
  expect(element.querySelectorAll('section.sec')).toHaveLength(3);
  expect(section('Devices by organization unit')).toBeDefined();
  expect(section('No recent contact')).toBeDefined();
  expect(section('Battery')).toBeDefined();
  expect(section('Users by organization unit')).toBeUndefined();
  expect(element.querySelector('.fresh .what')?.textContent).toBe('Devices');
});

it('renders the user part while the device read is pending', () => {
  const { text, section, element } = setup({
    answer: null,
    loaded: false,
    userReadable: true,
    userAnswer: userAnswer(),
  });
  expect(text()).toContain('Loading device inventory…');
  expect(element.querySelectorAll('section.sec')).toHaveLength(2);
  expect(section('Users by organization unit')).toBeDefined();
  expect(section('Suspended users')).toBeDefined();
  expect(section('Battery')).toBeUndefined();
  expect(element.querySelector('.fresh .what')?.textContent).toBe('Users');
});

it('shows the user part alone to a person with User Read and without Device Read', () => {
  const { text, element, button } = setup({
    readable: false,
    loaded: false,
    answer: null,
    ...withUsers,
  });
  const headings = [...element.querySelectorAll('section.sec h2')].map(
    (heading) => heading.textContent?.trim(),
  );
  expect(headings).toEqual(['Users by organization unit', 'Suspended users']);
  expect(text()).not.toContain('Devices by organization unit');
  expect(text()).not.toContain('Refresh Devices');
  expect(text()).not.toContain('Battery');
  expect(button('Refresh Users')).toBeDefined();
});

it('writes Not read yet for a half without data in the mixed first run', () => {
  const { text, section, button } = setup({
    answer: neverAnswer(),
    userReadable: true,
    userAnswer: userAnswer(),
  });
  expect(text()).toContain('Not read yet');
  expect(text()).toContain('Last full sync');
  expect(section('Users by organization unit')).toBeDefined();
  expect(section('Devices by organization unit')).toBeUndefined();
  // The card waits until neither half has a sync.
  expect(text()).not.toContain('No inventory yet');
  expect(button('Refresh Devices')).toBeDefined();
  expect(button('Refresh Users')).toBeDefined();
});

it('shows the user running line during the first user sync', () => {
  const { text, section } = setup({
    answer: neverAnswer(),
    userReadable: true,
    userAnswer: userAnswer({
      sync: {
        customerId: 'C0123456',
        generation: 2,
        status: 'running',
        observedAt: null,
        userCount: 0,
        failure: null,
        startedAt: '2026-11-30T14:20:00.000Z',
        checkedAt: '2026-11-30T14:20:00.000Z',
        stale: false,
      },
      users: null,
      orgUnits: null,
    }),
  });
  expect(text()).toContain('Reading users from Google Workspace');
  expect(text()).toContain(
    'The inventory appears here when the refresh finishes.',
  );
  expect(text()).toContain('No inventory yet');
  expect(section('Users by organization unit')).toBeUndefined();
});

it('keeps focus on Refresh Users while it reads Refreshing…', () => {
  const { text, element, store } = setup({
    userReadable: true,
    userAnswer: userAnswer({
      sync: {
        customerId: 'C0123456',
        generation: 2,
        status: 'running',
        observedAt: '2026-11-30T11:08:00.000Z',
        userCount: 6240,
        failure: null,
        startedAt: '2026-11-30T14:20:00.000Z',
        checkedAt: '2026-11-30T14:20:00.000Z',
        stale: false,
      },
    }),
  });
  expect(text()).toContain('Refreshing…');
  const running = [...element.querySelectorAll('button')].find(
    (candidate) => candidate.textContent?.trim() === 'Refreshing…',
  ) as HTMLButtonElement;
  expect(running).toBeDefined();
  expect(running.disabled).toBe(false);
  expect(running.getAttribute('aria-disabled')).toBe('true');
  running.click();
  expect(store.refreshUsers).not.toHaveBeenCalled();
});

it('links each user help button to the application help', () => {
  const { element, section } = setup(withUsers);
  for (const [title, label] of [
    ['Users by organization unit', 'Users by organization unit help'],
    ['Suspended users', 'Suspended users help'],
  ]) {
    const link = section(title)?.querySelector<HTMLAnchorElement>(
      `a[aria-label="${label}"]`,
    );
    expect(link, label).not.toBeNull();
    expect(link?.getAttribute('href')).toBe('/account#application-help');
  }
  expect(element.querySelectorAll('section.sec')).toHaveLength(5);
});
