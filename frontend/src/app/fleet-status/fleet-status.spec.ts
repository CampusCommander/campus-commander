import { computed, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { vi } from 'vitest';
import type { DeviceFleetStatus } from '@campus/application-contracts';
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

function setup(
  options: {
    answer?: DeviceFleetStatus | null;
    loaded?: boolean;
    loading?: boolean;
    denied?: boolean;
    readable?: boolean;
    error?: string;
  } = {},
) {
  const state = signal<DeviceFleetStatus | null>(
    options.answer === undefined ? answer() : options.answer,
  );
  const starting = signal(false);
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
    init: vi.fn().mockResolvedValue(undefined),
    leave: vi.fn(),
    retry: vi.fn(),
    refreshAll: vi.fn().mockResolvedValue(undefined),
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
      devices: { population: 4812, deprovisioned: 0, otherStatus: 0 },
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
        devices: { population, deprovisioned: 0, otherStatus: 0 },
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
