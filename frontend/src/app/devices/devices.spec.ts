import { Location } from '@angular/common';
import { Component, computed, input, output, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import {
  NavigationCancel,
  NavigationStart,
  Router,
  provideRouter,
} from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { MatMenuTrigger } from '@angular/material/menu';
import { filter, take } from 'rxjs';
import { vi } from 'vitest';
import type {
  DeviceFleetStatus,
  DevicePredicate,
  DeviceRow,
  DeviceSelectionSpec,
  DeviceSyncState,
  DeviceWriteAccess,
} from '@campus/application-contracts';
import {
  ASSET_ACTIONS,
  DEVICE_WRITE_ACCESS_DENIED_MESSAGE,
  GOOGLE_CAPABILITIES,
  GOOGLE_SETUP_SCOPES,
  buildDelegationLink,
} from '@campus/application-contracts';
import {
  DEVICE_WRITE_ACCESS_BUSY_MESSAGE,
  DEVICE_UPDATE_PERMISSION_MESSAGE,
} from './device-update-messages';
import {
  CHANGE_STATUS_PERMISSION_MESSAGE,
  SEND_COMMAND_PERMISSION_MESSAGE,
} from './device-action-messages';
import {
  EXPORT_PERMISSION_MESSAGE,
  IMPORT_PERMISSION_MESSAGE,
  REPORT_PERMISSION_MESSAGE,
} from './device-export-messages';
import { DeviceFilter } from './device-filter';
import { DeviceExportImportStore } from './device-export-import.store';
import { DeviceGrid } from './device-grid';
import { DeviceGridDraftStore } from './device-grid-draft.store';
import { PENDING_VIEW_LINE, DevicesPage } from './devices';
import { DevicesStore } from './devices.store';
import { FleetStatusStore } from '../fleet-status/fleet-status.store';
import { DeviceWriteAccessStore } from './device-write-access.store';
import { GoogleHealthStore } from '../google-connection/health.store';
import { AuthStore } from '../auth.store';

/** Another page of the app, for a test that leaves the Devices page. */
@Component({ template: '' })
class OtherPage {}

@Component({
  selector: 'app-device-grid',
  template: '<p class="grid-stub">grid</p>',
})
class GridStub {
  readonly load = input<unknown>();
  readonly loadGroups = input<unknown>();
  readonly revision = input(0);
  readonly focusIndex = input<number | null>(null);
  readonly state = input<unknown>();
  readonly saveState = input<unknown>();
  readonly predicates = input<unknown>();
  readonly orgUnits = input<unknown>();
  readonly pendingIds = input<unknown>();
  readonly loadPending = input<unknown>();
  readonly pendingRevision = input(0);
  readonly selection = input<unknown>();
  readonly rowRefresh = input<unknown>();
  readonly selectedView = input(false);
  readonly resumeRevision = input(0);
  readonly editable = input(false);
  readonly details = output<{
    row: DeviceRow;
    index: number;
    route: string[] | null;
    count: number | null;
  }>();
  readonly filtersChange = output<unknown>();
  /** The report columns of the real grid (design section 5). */
  reportColumns = () => ['serialNumber', 'model', 'assetTag'];
}

const ready = (extra: Partial<DeviceSyncState> = {}): DeviceSyncState => ({
  customerId: 'C0123456',
  generation: 1,
  status: 'ready',
  observedAt: '2026-10-05T12:00:00.000Z',
  deviceCount: 450,
  failure: null,
  telemetryFailure: null,
  startedAt: null,
  checkedAt: null,
  stale: false,
  ...extra,
});

const allActions = [
  'devices:read',
  'devices:write',
  'devices:commands',
  'devices:status',
  'devices:bulk-actions',
  'devices:export',
  'connection:diagnose',
];
const grantedAccess: DeviceWriteAccess = {
  state: 'granted',
  scope: 'https://www.googleapis.com/auth/admin.directory.device.chromeos',
  failure: null,
  checkedAt: '2026-10-19T12:00:00.000Z',
};

function setup(options: {
  sync: DeviceSyncState | null;
  predicates?: DevicePredicate[];
  page?: { matching: number; total: number; observedAt: string | null } | null;
  offline?: boolean;
  freshness?: { stale: number; refreshing: boolean } | null;
  actions?: string[];
  /** The asset coverage list. The default follows `actions`. */
  coverage?: string[];
  /** The grant list that `auth.can` answers. The default follows `actions`. */
  grants?: string[];
  selectionCount?: number;
  access?: DeviceWriteAccess | null;
  accessLoading?: boolean;
  accessMessage?: string;
  checking?: boolean;
  /** Use the real store, so a second activation performs a second read. */
  realAccess?: boolean;
  request?: (path: string) => Promise<Response>;
  /** The pre-filled delegation link that the health store supplies. */
  delegationHref?: string | null;
  /** The Fleet Status answer that a subtree landing expands. */
  fleetAnswer?: DeviceFleetStatus | null;
  /** The coverage of `devices:read`, and whether the person holds the whole domain (S1-F3a). */
  scoped?: boolean;
  fullSync?: boolean;
}) {
  const sync = signal(options.sync);
  const selectionSpec: DeviceSelectionSpec = {
    terms: [],
    groups: [],
    added: options.selectionCount ?? 6,
    excluded: 0,
    selectedCount: options.selectionCount ?? 6,
    expiredAt: null,
  };
  const access = signal<DeviceWriteAccess | null>(
    options.access === undefined ? grantedAccess : options.access,
  );
  const message = signal(options.accessMessage ?? '');
  const checking = signal(options.checking ?? false);
  const check = vi.fn(async () => {
    message.set(DEVICE_WRITE_ACCESS_BUSY_MESSAGE);
  });
  const writeAccess = {
    access,
    loading: signal(options.accessLoading ?? false),
    checking,
    message,
    load: vi.fn().mockResolvedValue(access()),
    check,
  };
  const delegationHref = signal<string | null>(options.delegationHref ?? null);
  const coverage = new Set(options.coverage ?? options.actions ?? allActions);
  const grants = new Set(options.grants ?? options.actions ?? allActions);
  const store = {
    sync,
    syncLoaded: signal(true),
    predicates: signal(options.predicates ?? []),
    view: signal({
      predicates: options.predicates ?? [],
      sort: { field: 'serialNumber', direction: 'asc' },
      selection: null as unknown,
    }),
    gridState: signal(null),
    selectedView: signal(false),
    resumeRevision: signal(0),
    setView: vi.fn(),
    page: signal(options.page ?? null),
    orgUnits: signal<{ path: string }[]>([]),
    offline: signal(options.offline ?? false),
    error: signal(''),
    revision: signal(0),
    position: signal<number | null>(null),
    selection: {
      spec: signal(selectionSpec),
      revision: signal(0),
      getSpec: vi.fn(),
    },
    selectionTab: '6f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
    refreshing: computed(() => sync()?.status === 'running'),
    refreshStatus: signal(''),
    refreshPending: signal(false),
    scoped: signal(options.scoped ?? false),
    fullSync: signal(options.fullSync ?? true),
    init: vi.fn().mockResolvedValue(undefined),
    leave: vi.fn(),
    gridRows: {},
    freshness: signal(options.freshness ?? null),
    jobFailure: signal(null),
    refreshAll: vi.fn().mockResolvedValue(undefined),
    refreshSelection: vi.fn().mockResolvedValue(undefined),
    refreshDomain: vi.fn().mockResolvedValue(undefined),
    reconnect: vi.fn().mockResolvedValue(undefined),
    setPredicates: vi.fn(),
    rows: vi.fn(),
    pendingRows: vi.fn().mockResolvedValue([]),
    pendingMatching: signal<number | null>(null),
    pendingFailure: signal(false),
    clearPending: vi.fn(),
    loadOrgUnits: vi.fn<() => Promise<boolean>>().mockResolvedValue(true),
  };
  const fleetState = signal<DeviceFleetStatus | null>(
    options.fleetAnswer ?? null,
  );
  const fleet = {
    answer: fleetState,
    init: vi.fn(async () => {
      if (options.fleetAnswer) fleetState.set(options.fleetAnswer);
    }),
    leave: vi.fn(),
  };
  TestBed.configureTestingModule({
    providers: [
      provideRouter([{ path: 'devices', children: [] }]),
      { provide: DevicesStore, useValue: store },
      { provide: FleetStatusStore, useValue: fleet },
      {
        provide: AuthStore,
        useValue: {
          // The session identity answers the listed asset coverage, so a check can separate
          // coverage from a grant (S2-F1).
          session: signal({
            identity: {
              id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
              permissionVersion: 1,
              grants: [],
              assetCoverage: ASSET_ACTIONS.filter((action) =>
                coverage.has(action),
              ).map((action) => ({ action, coverage: 'all' as const })),
            },
          }),
          metadata: signal({ phase: 3 }),
          can: (action: string) => grants.has(action),
          request: options.request ?? vi.fn(),
        },
      },
      {
        provide: GoogleHealthStore,
        useValue: { delegationHref },
      },
      ...(options.realAccess
        ? []
        : [{ provide: DeviceWriteAccessStore, useValue: writeAccess }]),
    ],
  });
  TestBed.overrideComponent(DevicesPage, {
    remove: { imports: [DeviceGrid] },
    add: { imports: [GridStub] },
  });
  const fixture = TestBed.createComponent(DevicesPage);
  fixture.detectChanges();
  const element: HTMLElement = fixture.nativeElement;
  const router = TestBed.inject(Router);
  /** The expand icon is part of the button text, so the label excludes it. */
  const buttonLabel = (candidate: Element) =>
    candidate.textContent
      ?.replace('arrow_drop_down', '')
      .replace(/\s+/g, ' ')
      .trim();
  const button = (name: string) =>
    [...element.querySelectorAll('button')].find(
      (candidate) => buttonLabel(candidate) === name,
    );
  const dropdownIcon = (name: string) =>
    button(name)?.querySelector('.dropdown-icon') ?? null;
  const menuItem = (name: string) =>
    [
      ...document.querySelectorAll<HTMLButtonElement>('button[mat-menu-item]'),
    ].find((candidate) => candidate.textContent?.trim() === name);
  /** A Refresh menu item, matched by its label rather than its supporting text. */
  const refreshItem = (name: string) =>
    [
      ...document.querySelectorAll<HTMLButtonElement>('button[mat-menu-item]'),
    ].find(
      (candidate) =>
        candidate.querySelector('.refresh-menu-label')?.textContent?.trim() ===
        name,
    );
  const refreshLabels = () =>
    [...document.querySelectorAll('.refresh-menu-label')].map((label) =>
      label.textContent?.trim(),
    );
  const openMenu = async (name: string) => {
    button(name)?.click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const openBulk = () => openMenu('Bulk Actions');
  /** One of the two mounted action sheets, by its family. */
  const actionSheet = (family: 'command' | 'status') =>
    element.querySelector<HTMLElement>(
      `app-device-action-sheet[family="${family}"]`,
    );
  return {
    store,
    fleet,
    element,
    router,
    button,
    dropdownIcon,
    menuItem,
    refreshItem,
    refreshLabels,
    openMenu,
    openBulk,
    actionSheet,
    writeAccess,
    fixture,
    render: () => fixture.detectChanges(),
  };
}

it('offers Refresh inventory before the first sync', () => {
  const { store, element, button } = setup({
    sync: ready({ status: 'never', observedAt: null, deviceCount: 0 }),
  });
  expect(element.textContent).toContain('No device inventory yet');
  button('Refresh inventory')!.click();
  expect(store.refreshAll).toHaveBeenCalled();
  expect(element.querySelector('.grid-stub')).toBeNull();
});

it('shows the stale banner with the failure cause', () => {
  const { element, button } = setup({
    sync: ready({
      status: 'failed',
      failure: 'permission-denied',
      stale: true,
    }),
    page: { matching: 450, total: 450, observedAt: '2026-10-05T12:00:00.000Z' },
  });
  expect(element.textContent).toContain('Inventory observation is stale');
  expect(element.textContent).toContain(
    'Google denied device access. Add https://www.googleapis.com/auth/admin.directory.device.chromeos.readonly to the delegation client in the Google Admin Console.',
  );
  expect(button('Refresh inventory')).toBeDefined();
  expect(element.querySelector('.grid-stub')).not.toBeNull();
});

it('keeps the grid and offers Reconnect while offline', () => {
  const { store, element, button } = setup({
    sync: ready(),
    offline: true,
    page: { matching: 450, total: 450, observedAt: '2026-10-05T12:00:00.000Z' },
  });
  expect(element.textContent).toContain('Cannot reach Campus Commander');
  expect(element.querySelector('.grid-stub')).not.toBeNull();
  button('Reconnect')!.click();
  expect(store.reconnect).toHaveBeenCalled();
});

it('renders filter chips and clears them', () => {
  const { store, button } = setup({
    sync: ready(),
    predicates: [{ field: 'assetTag', operator: 'startsWith', value: 'HS-04' }],
    page: { matching: 96, total: 450, observedAt: '2026-10-05T12:00:00.000Z' },
  });
  expect(button('Asset tag starts with: HS-04')).toBeDefined();
  button('Clear filters')!.click();
  expect(store.setPredicates).toHaveBeenCalledWith([]);
});

it('shows no matches when filters exclude every device', () => {
  const { element } = setup({
    sync: ready(),
    predicates: [
      { field: 'serialNumber', operator: 'equals', value: 'ZZ-NOT-FOUND' },
    ],
    page: { matching: 0, total: 450, observedAt: '2026-10-05T12:00:00.000Z' },
  });
  expect(element.textContent).toContain('No devices match these filters');
  expect(element.textContent).toContain(
    'Check the serial or asset tag, or clear the current filters.',
  );
});

it('keeps the whole-domain empty inventory text and Google sentence (S1-F4 guard)', () => {
  const { element } = setup({
    sync: ready(),
    fullSync: true,
    page: { matching: 0, total: 0, observedAt: '2026-10-05T12:00:00.000Z' },
  });
  const message = element.querySelector<HTMLElement>('.grid-message')!;
  expect(message.querySelector('h2')?.textContent?.trim()).toBe(
    'No devices in this inventory',
  );
  expect(message.querySelector('p')?.textContent?.trim()).toBe(
    'Google Workspace returned no ChromeOS devices for this customer.',
  );
});

it('keeps the whole-domain no-match text (S1-F4 guard)', () => {
  const { element } = setup({
    sync: ready(),
    fullSync: true,
    predicates: [
      { field: 'serialNumber', operator: 'equals', value: 'ZZ-NOT-FOUND' },
    ],
    page: { matching: 0, total: 450, observedAt: '2026-10-05T12:00:00.000Z' },
  });
  const message = element.querySelector<HTMLElement>('.grid-message')!;
  expect(message.querySelector('h2')?.textContent?.trim()).toBe(
    'No devices match these filters',
  );
  expect(message.querySelector('p')?.textContent?.trim()).toBe(
    'Check the serial or asset tag, or clear the current filters.',
  );
});

it('names the assigned organization units in a limited person empty inventory (S1-F4)', () => {
  const { element } = setup({
    sync: ready(),
    fullSync: false,
    page: { matching: 0, total: 0, observedAt: '2026-10-05T12:00:00.000Z' },
  });
  const message = element.querySelector<HTMLElement>('.grid-message')!;
  expect(message.querySelector('h2')?.textContent?.trim()).toBe(
    'No devices in your assigned organization units.',
  );
  expect(message.querySelector('p')).toBeNull();
});

it('names the assigned organization units when a limited person has no match (S1-F4)', () => {
  const { element, button } = setup({
    sync: ready(),
    fullSync: false,
    predicates: [
      { field: 'serialNumber', operator: 'equals', value: 'ZZ-NOT-FOUND' },
    ],
    page: { matching: 0, total: 450, observedAt: '2026-10-05T12:00:00.000Z' },
  });
  const message = element.querySelector<HTMLElement>('.grid-message')!;
  expect(message.querySelector('h2')?.textContent?.trim()).toBe(
    'No matching devices in your assigned organization units.',
  );
  expect(message.querySelector('p')?.textContent?.trim()).toBe(
    'Check the serial or asset tag, or clear the current filters.',
  );
  expect(button('Clear filters')).toBeDefined();
});

const twoChips: DevicePredicate[] = [
  { field: 'assetTag', operator: 'startsWith', value: 'HS-04' },
  { field: 'model', operator: 'contains', value: 'Lenovo' },
];

it('closes the chip editor when filters are cleared', () => {
  const { element, button, render } = setup({
    sync: ready(),
    predicates: twoChips,
    page: { matching: 10, total: 450, observedAt: '2026-10-05T12:00:00.000Z' },
  });
  button('Model contains: Lenovo')!.click();
  render();
  expect(element.querySelector('.editor[role="dialog"]')).not.toBeNull();
  button('Clear filters')!.click();
  render();
  expect(element.querySelector('.editor[role="dialog"]')).toBeNull();
});

it('returns focus to the chip after cancelling its edit', async () => {
  const { button, render, fixture } = setup({
    sync: ready(),
    predicates: twoChips,
    page: { matching: 10, total: 450, observedAt: '2026-10-05T12:00:00.000Z' },
  });
  button('Model contains: Lenovo')!.click();
  render();
  button('Cancel')!.click();
  render();
  await fixture.whenStable();
  expect(document.activeElement?.textContent?.trim()).toBe(
    'Model contains: Lenovo',
  );
});

it('replaces the filter of a field that already has one', () => {
  const { store, fixture } = setup({
    sync: ready(),
    predicates: twoChips,
    page: { matching: 10, total: 450, observedAt: '2026-10-05T12:00:00.000Z' },
  });
  const filter = fixture.debugElement.query(By.directive(DeviceFilter))
    .componentInstance as DeviceFilter;
  filter.applied.emit({ field: 'model', operator: 'contains', value: 'Dell' });
  expect(store.setPredicates).toHaveBeenCalledWith([
    twoChips[0],
    { field: 'model', operator: 'contains', value: 'Dell' },
  ]);
});

it('takes filters from the grid column filters', () => {
  const { store, fixture } = setup({
    sync: ready(),
    page: { matching: 10, total: 450, observedAt: '2026-10-05T12:00:00.000Z' },
  });
  const grid = fixture.debugElement.query(By.directive(GridStub))
    .componentInstance as GridStub;
  grid.filtersChange.emit([{ field: 'notes', operator: 'isEmpty' }]);
  expect(store.setPredicates).toHaveBeenCalledWith([
    { field: 'notes', operator: 'isEmpty' },
  ]);
});

it('keeps the grid visible while Show All Selected finds nothing', () => {
  const { store, element, render } = setup({
    sync: ready(),
    predicates: twoChips,
    page: { matching: 0, total: 450, observedAt: '2026-10-05T12:00:00.000Z' },
  });
  expect(element.textContent).toContain('No devices match these filters');
  store.view.set({
    predicates: twoChips,
    sort: { field: 'serialNumber', direction: 'asc' },
    selection: { gridId: 'devices', tabId: 't' },
  });
  render();
  expect(element.textContent).not.toContain('No devices match these filters');
  expect(
    element.querySelector('app-device-grid')?.classList.contains('hidden'),
  ).toBe(false);
});

it('keeps the grid state and the selected view when the grid closes', () => {
  const { store, fixture } = setup({
    sync: ready(),
    page: { matching: 28, total: 450, observedAt: '2026-10-05T12:00:00.000Z' },
  });
  const grid = fixture.debugElement.query(By.directive(GridStub))
    .componentInstance as GridStub;
  const save = grid.saveState() as (
    state: object,
    selectedView: boolean,
  ) => void;
  save({ pagination: { page: 1, pageSize: 100 } }, true);
  expect(store.gridState()).toEqual({ pagination: { page: 1, pageSize: 100 } });
  expect(store.selectedView()).toBe(true);
});

it('follows the group of the opened device for Next device', () => {
  const { store, fixture } = setup({
    sync: ready(),
    page: { matching: 450, total: 450, observedAt: '2026-10-05T12:00:00.000Z' },
  });
  const navigate = vi
    .spyOn(TestBed.inject(Router), 'navigate')
    .mockResolvedValue(true);
  store.view.set({
    predicates: [],
    sort: { field: 'serialNumber', direction: 'asc' },
    selection: null,
    group: { by: ['battery'], keys: [] },
  } as never);
  const grid = fixture.debugElement.query(By.directive(GridStub))
    .componentInstance as GridStub;
  grid.details.emit({
    row: { deviceId: 'd7' } as DeviceRow,
    index: 4,
    route: ['replace-soon'],
    count: 135,
  });
  expect(store.view()).toMatchObject({
    group: { by: ['battery'], keys: ['replace-soon'] },
  });
  expect(store.position()).toEqual({ index: 4, deviceId: 'd7', count: 135 });
  expect(navigate).toHaveBeenCalledWith(['/devices', 'd7']);
});

it('opens the event stream on mount and closes it on leave', () => {
  const { store, fixture } = setup({ sync: ready() });
  expect(store.init).toHaveBeenCalled();
  fixture.destroy();
  expect(store.leave).toHaveBeenCalled();
});

const counted = {
  matching: 12,
  total: 450,
  observedAt: '2026-10-05T12:00:00.000Z',
};

it('shows refresh progress while stale devices refresh', () => {
  const { element, button } = setup({
    sync: ready(),
    page: counted,
    freshness: { stale: 1, refreshing: true },
  });
  expect(
    element.querySelector('#devices-stale-title')?.textContent?.trim(),
  ).toBe('Refreshing 1 of 12 devices');
  expect(button('Refresh inventory')).toBeUndefined();
});

it('offers Refresh inventory when stale devices are not refreshing', () => {
  const { element, button } = setup({
    sync: ready(),
    page: counted,
    freshness: { stale: 3, refreshing: false },
  });
  expect(element.textContent).toContain('Inventory observation is stale');
  expect(element.textContent).toContain(
    '3 of 12 devices were last read from Google more than 24 hours ago.',
  );
  expect(button('Refresh inventory')).toBeDefined();
});

it('hides the banner when no matching device is stale, even after a day without a full sync', () => {
  const { element } = setup({
    sync: ready({ stale: true }),
    page: counted,
    freshness: { stale: 0, refreshing: false },
  });
  expect(element.textContent).not.toContain('Inventory observation is stale');
  expect(element.querySelector('#devices-stale-title')).toBeNull();
});

it('passes the resume of a session to the grid', () => {
  const { store, fixture, render } = setup({ sync: ready(), page: counted });
  const grid = fixture.debugElement.query(By.directive(GridStub))
    .componentInstance as GridStub;
  expect(grid.resumeRevision()).toBe(0);
  store.resumeRevision.set(1);
  render();
  expect(grid.resumeRevision()).toBe(1);
});

describe('toolbar dropdown buttons', () => {
  const triggers = ['Refresh', 'Bulk Actions'] as const;

  it.each(triggers)(
    'renders %s as an outlined dropdown trigger with the expand icon',
    (name) => {
      const { button, dropdownIcon } = setup({ sync: ready(), page: counted });
      const trigger = button(name)!;
      expect(trigger.classList.contains('mat-mdc-outlined-button')).toBe(true);
      expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      const icon = dropdownIcon(name)!;
      expect(icon.textContent?.trim()).toBe('arrow_drop_down');
      expect(icon.getAttribute('aria-hidden')).toBe('true');
      expect(icon.classList.contains('dropdown-icon-open')).toBe(false);
    },
  );

  it.each(triggers)(
    'opens the %s menu and rotates its icon while the menu is open',
    async (name) => {
      const { button, dropdownIcon, fixture, openMenu } = setup({
        sync: ready(),
        page: counted,
      });
      const trigger = button(name)!;
      await openMenu(name);
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      expect(dropdownIcon(name)!.classList.contains('dropdown-icon-open')).toBe(
        true,
      );

      document.body.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          keyCode: 27,
          bubbles: true,
        } as KeyboardEventInit),
      );
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      expect(dropdownIcon(name)!.classList.contains('dropdown-icon-open')).toBe(
        false,
      );
    },
  );

  it('runs the full sync from Refresh Devices', async () => {
    const { store, menuItem, openMenu } = setup({
      sync: ready(),
      page: counted,
    });
    await openMenu('Refresh');
    expect(menuItem('Refresh all')).toBeUndefined();
    expect(menuItem('Refresh Devices')).toBeDefined();
    menuItem('Refresh Devices')!.click();
    expect(store.refreshAll).toHaveBeenCalled();
  });

  it('lists the three refresh items in order', async () => {
    const { openMenu, refreshLabels } = setup({
      sync: ready(),
      page: counted,
    });
    await openMenu('Refresh');
    expect(refreshLabels()).toEqual([
      'Refresh Selected',
      'Refresh Devices',
      'Refresh Domain',
    ]);
  });

  it('disables Refresh Selected with its supporting text at an empty selection', async () => {
    const { openMenu, refreshItem } = setup({
      sync: ready(),
      page: counted,
      selectionCount: 0,
    });
    await openMenu('Refresh');
    const item = refreshItem('Refresh Selected')!;
    expect(item.disabled).toBe(true);
    expect(item.textContent).toContain('Select devices to refresh.');
  });

  it('starts Refresh Selected when the selection holds devices', async () => {
    const { openMenu, refreshItem, store } = setup({
      sync: ready(),
      page: counted,
    });
    await openMenu('Refresh');
    const item = refreshItem('Refresh Selected')!;
    expect(item.disabled).toBe(false);
    expect(item.textContent).not.toContain('Select devices to refresh.');
    item.click();
    expect(store.refreshSelection).toHaveBeenCalled();
  });

  it('disables Refresh Domain with its supporting text without connection:diagnose', async () => {
    const { openMenu, refreshItem } = setup({
      sync: ready(),
      page: counted,
      actions: allActions.filter((action) => action !== 'connection:diagnose'),
    });
    await openMenu('Refresh');
    const item = refreshItem('Refresh Domain')!;
    expect(item.disabled).toBe(true);
    expect(item.textContent).toContain(
      'Requires the Check Google connection permission.',
    );
  });

  it('starts Refresh Domain with connection:diagnose', async () => {
    const { openMenu, refreshItem, store } = setup({
      sync: ready(),
      page: counted,
    });
    await openMenu('Refresh');
    const item = refreshItem('Refresh Domain')!;
    expect(item.disabled).toBe(false);
    expect(item.textContent).not.toContain(
      'Requires the Check Google connection permission.',
    );
    item.click();
    expect(store.refreshDomain).toHaveBeenCalled();
  });

  it('disables the Refresh trigger while a refresh request is pending', () => {
    const { store, button, render } = setup({ sync: ready(), page: counted });
    expect(button('Refresh')).toMatchObject({ disabled: false });
    store.refreshPending.set(true);
    render();
    expect(button('Refresh')).toMatchObject({ disabled: true });
  });

  it('disables Refresh Devices while a refresh runs', async () => {
    const { store, menuItem, render, openMenu } = setup({
      sync: ready(),
      page: counted,
    });
    await openMenu('Refresh');
    expect(menuItem('Refresh Devices')?.disabled).toBe(false);

    store.sync.set(ready({ status: 'running' }));
    render();
    expect(menuItem('Refresh Devices')?.disabled).toBe(true);
  });

  it('shows Refreshing… and disables the Refresh trigger while a refresh runs', () => {
    const { button } = setup({
      sync: ready({ status: 'running' }),
      page: counted,
    });
    expect(button('Refreshing…')).toMatchObject({ disabled: true });
  });
});

describe('Bulk Actions', () => {
  it('reads the Google write access state when the person can write', () => {
    const { writeAccess } = setup({ sync: ready(), page: counted });
    expect(writeAccess.load).toHaveBeenCalled();
  });

  it('does not read the write access state without a device write action', () => {
    const { writeAccess } = setup({
      sync: ready(),
      page: counted,
      actions: allActions.filter(
        (action) =>
          !['devices:write', 'devices:commands', 'devices:status'].includes(
            action,
          ),
      ),
    });
    expect(writeAccess.load).not.toHaveBeenCalled();
  });

  it('reads the write access state for coverage of a write action and no grant (S2-F1)', () => {
    const { writeAccess } = setup({
      sync: ready(),
      page: counted,
      coverage: ['devices:read', 'devices:write', 'devices:bulk-actions'],
      grants: [],
    });
    expect(writeAccess.load).toHaveBeenCalled();
  });

  it('does not read the write access state for a write grant without coverage (S2-F1)', () => {
    const { writeAccess } = setup({
      sync: ready(),
      page: counted,
      coverage: ['devices:read', 'devices:bulk-actions'],
      grants: [
        'devices:read',
        'devices:write',
        'devices:commands',
        'devices:status',
        'devices:bulk-actions',
      ],
    });
    expect(writeAccess.load).not.toHaveBeenCalled();
  });

  it('makes the grid editable with coverage of Update device and no grant (S2-F1)', () => {
    const { fixture } = setup({
      sync: ready(),
      page: counted,
      coverage: ['devices:read', 'devices:write', 'devices:bulk-actions'],
      grants: [],
    });
    const grid = fixture.debugElement.query(By.directive(GridStub))
      .componentInstance as GridStub;
    expect(grid.editable()).toBe(true);
  });

  it('keeps the grid read-only for grants without the Update device coverage (S2-F1)', () => {
    const { fixture } = setup({
      sync: ready(),
      page: counted,
      coverage: [],
      grants: ['devices:read', 'devices:write', 'devices:bulk-actions'],
    });
    const grid = fixture.debugElement.query(By.directive(GridStub))
      .componentInstance as GridStub;
    expect(grid.editable()).toBe(false);
  });

  it('offers the three built items and the three export items in order', async () => {
    const { openBulk } = setup({ sync: ready(), page: counted });
    await openBulk();
    const items = [
      ...document.querySelectorAll<HTMLButtonElement>('button[mat-menu-item]'),
    ];
    expect(items.map((item) => item.textContent?.trim())).toEqual([
      'Update device',
      'Send command',
      'Change status',
      'Export',
      'Reports',
      'Import',
    ]);
  });

  it('opens the bulk action sheet from Update device', async () => {
    const { openBulk, menuItem, fixture, element } = setup({
      sync: ready(),
      page: counted,
    });
    const navigate = vi
      .spyOn(TestBed.inject(Router), 'navigate')
      .mockResolvedValue(true);
    await openBulk();
    expect(menuItem('Update device')?.disabled).toBe(false);
    menuItem('Update device')?.click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    const sheet = element.querySelector('app-device-update-sheet');
    const panel = sheet?.querySelector('section[role="dialog"]');
    expect(panel?.classList.contains('is-open')).toBe(true);
    expect(panel?.querySelector('h1')?.textContent?.trim()).toBe(
      'Update 6 devices',
    );
    expect(navigate).not.toHaveBeenCalled();
  });

  it('returns focus to Bulk Actions after the sheet closes', async () => {
    const { openBulk, menuItem, fixture, element, button } = setup({
      sync: ready(),
      page: counted,
    });
    await openBulk();
    menuItem('Update device')?.click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    element
      .querySelector<HTMLButtonElement>(
        'app-device-update-sheet button[aria-label="Close"]',
      )
      ?.click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(
      element.querySelector('app-device-update-sheet .bulk-sheet')?.classList,
    ).not.toContain('is-open');
    expect(document.activeElement).toBe(button('Bulk Actions'));
  });

  it('disables Update device without a note when the selection is empty', async () => {
    const { element, openBulk, menuItem } = setup({
      sync: ready(),
      page: counted,
      selectionCount: 0,
    });
    expect(element.querySelector('.action-note')).toBeNull();
    await openBulk();
    expect(menuItem('Update device')?.disabled).toBe(true);
    expect(
      menuItem('Update device')?.getAttribute('aria-describedby'),
    ).toBeNull();
  });

  it('disables the five selection entries without a note and keeps Import enabled', async () => {
    const { element, button, openBulk, menuItem } = setup({
      sync: ready(),
      page: counted,
      selectionCount: 0,
    });
    expect(element.querySelector('.action-note')).toBeNull();
    expect(element.querySelector('.action-note-group p')).toBeNull();
    const trigger = button('Bulk Actions') as HTMLButtonElement;
    expect(trigger.disabled).toBe(false);
    expect(trigger.getAttribute('aria-describedby')).toBeNull();
    await openBulk();
    for (const label of [
      'Update device',
      'Send command',
      'Change status',
      'Export',
      'Reports',
    ]) {
      expect(menuItem(label)?.disabled).toBe(true);
      expect(menuItem(label)?.getAttribute('aria-describedby')).toBeNull();
      expect(menuItem(label)?.getAttribute('title')).toBeNull();
    }
    // Import needs no selection (notes eng-lead answer 1).
    expect(menuItem('Import')?.disabled).toBe(false);
    expect(menuItem('Import')?.getAttribute('aria-describedby')).toBeNull();
  });

  it('enables Import with coverage of Device Read, Device Write, and Device Bulk Actions and no grant (S2-F2)', async () => {
    const { element, openBulk, menuItem } = setup({
      sync: ready(),
      page: counted,
      coverage: ['devices:read', 'devices:write', 'devices:bulk-actions'],
      grants: [],
    });
    await openBulk();
    expect(menuItem('Import')?.disabled).toBe(false);
    expect(menuItem('Import')?.getAttribute('aria-describedby')).toBeNull();
    expect(element.textContent).not.toContain(IMPORT_PERMISSION_MESSAGE);
  });

  it.each(['devices:read', 'devices:write', 'devices:bulk-actions'] as const)(
    'disables Import with the built permission note without coverage of %s, with the three grants (S2-F2)',
    async (missing) => {
      const { element, button, fixture, menuItem } = setup({
        sync: ready(),
        page: counted,
        grants: ['devices:read', 'devices:write', 'devices:bulk-actions'],
        coverage: [
          'devices:read',
          'devices:write',
          'devices:bulk-actions',
        ].filter((action) => action !== missing),
      });
      // A missing Bulk Actions coverage disables the trigger itself, so the menu opens
      // through its directive, as the built page does for a keyboard user.
      const trigger = fixture.debugElement
        .queryAll(By.css('button'))
        .find((node) => node.nativeElement === button('Bulk Actions'))
        ?.injector.get(MatMenuTrigger);
      trigger?.openMenu();
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      expect(menuItem('Import')?.disabled).toBe(true);
      const id = menuItem('Import')?.getAttribute('aria-describedby');
      expect(id).not.toBeNull();
      expect(element.querySelector(`[id="${id}"]`)?.textContent).toContain(
        IMPORT_PERMISSION_MESSAGE,
      );
    },
  );

  it('shows no permission note to a person who holds none of the six permissions', () => {
    const { element, button } = setup({
      sync: ready(),
      page: counted,
      actions: ['devices:read'],
    });
    expect(element.querySelector('.action-note')).toBeNull();
    expect(element.querySelectorAll('[aria-describedby]').length).toBe(0);
    const trigger = button('Bulk Actions') as HTMLButtonElement;
    expect(trigger.disabled).toBe(true);
    expect(trigger.getAttribute('aria-describedby')).toBeNull();
    expect(element.textContent).not.toContain(DEVICE_UPDATE_PERMISSION_MESSAGE);
  });

  it('keeps the offline banner and no permission note for that person offline', () => {
    const { element } = setup({
      sync: ready(),
      page: counted,
      offline: true,
      actions: ['devices:read'],
    });
    expect(element.textContent).toContain('Cannot reach Campus Commander');
    expect(element.querySelector('.action-note')).toBeNull();
  });

  it('keeps the permission notes for a person who holds only devices:bulk-actions', async () => {
    const { element, button, openBulk, menuItem } = setup({
      sync: ready(),
      page: counted,
      actions: ['devices:read', 'devices:bulk-actions'],
    });
    // Gap 1: devices:bulk-actions is one of the seven permissions, so the box stays.
    expect(element.querySelector('.action-note')).not.toBeNull();
    for (const text of [
      DEVICE_UPDATE_PERMISSION_MESSAGE,
      SEND_COMMAND_PERMISSION_MESSAGE,
      CHANGE_STATUS_PERMISSION_MESSAGE,
      EXPORT_PERMISSION_MESSAGE,
      REPORT_PERMISSION_MESSAGE,
      IMPORT_PERMISSION_MESSAGE,
    ])
      expect(element.textContent).toContain(text);
    const trigger = button('Bulk Actions') as HTMLButtonElement;
    expect(trigger.disabled).toBe(false);
    expect(trigger.getAttribute('aria-describedby')).toBe('bulk-note');
    await openBulk();
    for (const label of [
      'Update device',
      'Send command',
      'Change status',
      'Export',
      'Reports',
      'Import',
    ]) {
      const item = menuItem(label);
      expect(item?.disabled).toBe(true);
      const id = item?.getAttribute('aria-describedby');
      expect(id).not.toBeNull();
      expect(element.querySelector(`[id="${id}"]`)).not.toBeNull();
    }
  });

  it('keeps the six permission lines for a person who holds devices:export', async () => {
    const { element, fixture, button, menuItem } = setup({
      sync: ready(),
      page: counted,
      actions: ['devices:read', 'devices:export'],
    });
    for (const text of [
      DEVICE_UPDATE_PERMISSION_MESSAGE,
      SEND_COMMAND_PERMISSION_MESSAGE,
      CHANGE_STATUS_PERMISSION_MESSAGE,
      EXPORT_PERMISSION_MESSAGE,
      REPORT_PERMISSION_MESSAGE,
      IMPORT_PERMISSION_MESSAGE,
    ])
      expect(element.textContent).toContain(text);
    // The missing Bulk Actions permission disables the trigger. Open the menu through the
    // directive, so each entry's described-by target can be checked.
    const triggerButton = button('Bulk Actions');
    const trigger = fixture.debugElement
      .queryAll(By.css('button'))
      .find((node) => node.nativeElement === triggerButton)
      ?.injector.get(MatMenuTrigger);
    expect(trigger).toBeDefined();
    trigger?.openMenu();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    for (const label of [
      'Update device',
      'Send command',
      'Change status',
      'Export',
      'Reports',
      'Import',
    ]) {
      const item = menuItem(label);
      expect(item?.disabled).toBe(true);
      const id = item?.getAttribute('aria-describedby');
      expect(id).not.toBeNull();
      expect(element.querySelector(`[id="${id}"]`)).not.toBeNull();
    }
    // The trigger names the same rendered group as before (built behavior).
    expect(button('Bulk Actions')?.getAttribute('aria-describedby')).toBe(
      'bulk-note',
    );
    expect(element.querySelector('#bulk-note')).not.toBeNull();
  });

  it('keeps the Export and Reports permission notes at an empty selection', async () => {
    const { element, openBulk, menuItem } = setup({
      sync: ready(),
      page: counted,
      selectionCount: 0,
      actions: allActions.filter((action) => action !== 'devices:export'),
    });
    expect(element.textContent).toContain(EXPORT_PERMISSION_MESSAGE);
    expect(element.textContent).toContain(REPORT_PERMISSION_MESSAGE);
    await openBulk();
    expect(menuItem('Export')?.disabled).toBe(true);
    expect(menuItem('Reports')?.disabled).toBe(true);
  });

  it('opens the command sheet from Send command', async () => {
    const { openBulk, menuItem, fixture, actionSheet } = setup({
      sync: ready(),
      page: counted,
    });
    await openBulk();
    expect(menuItem('Send command')?.disabled).toBe(false);
    menuItem('Send command')?.click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    const panel = actionSheet('command')?.querySelector(
      'section[role="dialog"]',
    );
    expect(panel?.classList.contains('is-open')).toBe(true);
    expect(panel?.querySelector('h1')?.textContent?.trim()).toBe(
      'Choose a device command',
    );
  });

  it('opens the status sheet from Change status', async () => {
    const { openBulk, menuItem, fixture, actionSheet } = setup({
      sync: ready(),
      page: counted,
    });
    await openBulk();
    expect(menuItem('Change status')?.disabled).toBe(false);
    menuItem('Change status')?.click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    const panel = actionSheet('status')?.querySelector(
      'section[role="dialog"]',
    );
    expect(panel?.classList.contains('is-open')).toBe(true);
    expect(panel?.querySelector('h1')?.textContent?.trim()).toBe(
      'Change device status',
    );
  });

  it('disables Send command without devices:commands and names the permission', async () => {
    const { element, openBulk, menuItem } = setup({
      sync: ready(),
      page: counted,
      actions: allActions.filter((action) => action !== 'devices:commands'),
    });
    expect(element.textContent).toContain(SEND_COMMAND_PERMISSION_MESSAGE);
    await openBulk();
    expect(menuItem('Send command')?.disabled).toBe(true);
    expect(menuItem('Change status')?.disabled).toBe(false);
  });

  it('disables Change status without devices:status and names the permission', async () => {
    const { element, openBulk, menuItem } = setup({
      sync: ready(),
      page: counted,
      actions: allActions.filter((action) => action !== 'devices:status'),
    });
    expect(element.textContent).toContain(CHANGE_STATUS_PERMISSION_MESSAGE);
    await openBulk();
    expect(menuItem('Change status')?.disabled).toBe(true);
    expect(menuItem('Send command')?.disabled).toBe(false);
  });

  it('names both action permissions while devices:bulk-actions is missing', async () => {
    const { element, button } = setup({
      sync: ready(),
      page: counted,
      actions: allActions.filter((action) => action !== 'devices:bulk-actions'),
    });
    expect(element.textContent).toContain(SEND_COMMAND_PERMISSION_MESSAGE);
    expect(element.textContent).toContain(CHANGE_STATUS_PERMISSION_MESSAGE);
    expect(button('Bulk Actions')).toMatchObject({ disabled: true });
  });

  it('enables Send command with devices:wipe alone (D2)', async () => {
    const { openBulk, menuItem } = setup({
      sync: ready(),
      page: counted,
      actions: ['devices:read', 'devices:wipe', 'devices:bulk-actions'],
    });
    await openBulk();
    expect(menuItem('Send command')?.disabled).toBe(false);
    expect(menuItem('Change status')?.disabled).toBe(true);
  });

  it('enables Change status with devices:deprovision alone (D2)', async () => {
    const { openBulk, menuItem } = setup({
      sync: ready(),
      page: counted,
      actions: ['devices:read', 'devices:deprovision', 'devices:bulk-actions'],
    });
    await openBulk();
    expect(menuItem('Change status')?.disabled).toBe(false);
    expect(menuItem('Send command')?.disabled).toBe(true);
  });

  it('reads the write access state when only devices:commands is held', () => {
    const { writeAccess } = setup({
      sync: ready(),
      page: counted,
      actions: allActions.filter(
        (action) =>
          ['devices:read', 'devices:commands', 'devices:bulk-actions'].includes(
            action,
          ) === true,
      ),
    });
    expect(writeAccess.load).toHaveBeenCalled();
  });

  it.each(['devices:read', 'devices:write'])(
    'disables Update device without %s',
    async (missing) => {
      const { element, openBulk, menuItem } = setup({
        sync: ready(),
        page: counted,
        actions: allActions.filter((action) => action !== missing),
      });
      expect(element.textContent).toContain(DEVICE_UPDATE_PERMISSION_MESSAGE);
      await openBulk();
      expect(menuItem('Update device')?.disabled).toBe(true);
    },
  );

  it('disables Bulk Actions without devices:bulk-actions', () => {
    const { button, element } = setup({
      sync: ready(),
      page: counted,
      actions: allActions.filter((action) => action !== 'devices:bulk-actions'),
    });
    expect(button('Bulk Actions')).toMatchObject({ disabled: true });
    expect(element.textContent).toContain(DEVICE_UPDATE_PERMISSION_MESSAGE);
  });

  it('disables Update device when the app is offline', async () => {
    const { element, openBulk, menuItem } = setup({
      sync: ready(),
      page: counted,
      offline: true,
    });
    expect(element.textContent).toContain(
      'Update device is unavailable while you are offline.',
    );
    await openBulk();
    expect(menuItem('Update device')?.disabled).toBe(true);
  });

  it('disables Update device while the write access is unchecked', async () => {
    const { element, openBulk, menuItem } = setup({
      sync: ready(),
      page: counted,
      access: { ...grantedAccess, state: 'unchecked', failure: null },
    });
    expect(element.textContent).toContain(
      'Campus Commander has not checked Google write access.',
    );
    await openBulk();
    expect(menuItem('Update device')?.disabled).toBe(true);
  });

  it('shows the scope-named message and copies the scope when denied', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const { element, button, fixture } = setup({
      sync: ready(),
      page: counted,
      access: { ...grantedAccess, state: 'denied', failure: 'scope-mismatch' },
    });
    expect(element.textContent).toContain(DEVICE_WRITE_ACCESS_DENIED_MESSAGE);
    button('Copy scope')?.click();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(writeText).toHaveBeenCalledWith(grantedAccess.scope);
      expect(element.textContent).toContain(
        'Copied the Google device changes scope.',
      );
    });
  });

  it('offers Recheck beside Copy scope when denied', () => {
    const { element, button, writeAccess } = setup({
      sync: ready(),
      page: counted,
      access: { ...grantedAccess, state: 'denied', failure: 'scope-mismatch' },
    });
    expect(element.textContent).toContain(DEVICE_WRITE_ACCESS_DENIED_MESSAGE);
    expect(button('Copy scope')).toBeDefined();
    expect(button('Recheck')).toBeDefined();
    button('Recheck')?.click();
    expect(writeAccess.check).toHaveBeenCalled();
  });

  const DELEGATION_LINK_TEXT =
    'Open domain-wide delegation in the Google Admin console';

  it('shows the pre-filled delegation link after Copy scope when denied', () => {
    const href = buildDelegationLink({
      clientId: '123456789',
      requested: GOOGLE_SETUP_SCOPES,
      verified: GOOGLE_CAPABILITIES.map((capability) => capability.scope),
      domain: 'example.org',
    })!;
    const { element, button } = setup({
      sync: ready(),
      page: counted,
      access: { ...grantedAccess, state: 'denied', failure: 'scope-mismatch' },
      delegationHref: href,
    });
    const note = element.querySelector('#bulk-note')!.parentElement!;
    const link = note.querySelector<HTMLAnchorElement>('a');
    expect(link).not.toBeNull();
    expect(link!.textContent?.trim()).toBe(DELEGATION_LINK_TEXT);
    expect(link!.getAttribute('href')).toBe(href);
    expect(link!.getAttribute('target')).toBe('_blank');
    expect(link!.getAttribute('rel')).toBe('noopener noreferrer');
    expect(
      button('Copy scope')!.compareDocumentPosition(link!) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('shows no delegation link when the page cannot read the client ID', () => {
    const { element, button } = setup({
      sync: ready(),
      page: counted,
      access: { ...grantedAccess, state: 'denied', failure: 'scope-mismatch' },
    });
    expect(element.textContent).toContain(DEVICE_WRITE_ACCESS_DENIED_MESSAGE);
    expect(button('Copy scope')).toBeDefined();
    expect(
      element.querySelector('#bulk-note')!.parentElement!.querySelector('a'),
    ).toBeNull();
  });

  it('shows the busy answer after Recheck', async () => {
    const { element, button, writeAccess, fixture } = setup({
      sync: ready(),
      page: counted,
      access: { ...grantedAccess, state: 'unchecked', failure: null },
    });
    button('Recheck')?.click();
    expect(writeAccess.check).toHaveBeenCalled();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.textContent).toContain(DEVICE_WRITE_ACCESS_BUSY_MESSAGE);
    });
  });

  it('keeps Update device disabled while the first check runs', async () => {
    const { element, openBulk, menuItem } = setup({
      sync: ready(),
      page: counted,
      access: null,
      accessLoading: true,
    });
    expect(element.textContent).toContain('Checking Google write access…');
    await openBulk();
    expect(menuItem('Update device')?.disabled).toBe(true);
  });

  it('reads the access state again when the page activates again', async () => {
    let state: DeviceWriteAccess['state'] = 'granted';
    const request = vi.fn(async () =>
      Response.json({
        ...grantedAccess,
        state,
        failure: state === 'denied' ? 'scope-mismatch' : null,
      }),
    );
    const { fixture } = setup({
      sync: ready(),
      page: counted,
      realAccess: true,
      request,
    });
    const access = TestBed.inject(DeviceWriteAccessStore);
    await vi.waitFor(() => expect(access.state()).toBe('granted'));

    state = 'denied';
    fixture.destroy();
    const second = TestBed.createComponent(DevicesPage);
    second.detectChanges();
    await vi.waitFor(() => expect(access.state()).toBe('denied'));
    second.detectChanges();
    const element: HTMLElement = second.nativeElement;
    expect(element.textContent).toContain(DEVICE_WRITE_ACCESS_DENIED_MESSAGE);
    const names = [...element.querySelectorAll('button')].map((candidate) =>
      candidate.textContent?.trim(),
    );
    expect(names).toContain('Copy scope');
    expect(names).toContain('Recheck');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('reads the access state again after a denial becomes a grant', async () => {
    let state: DeviceWriteAccess['state'] = 'denied';
    const request = vi.fn(async () =>
      Response.json({
        ...grantedAccess,
        state,
        failure: state === 'denied' ? 'scope-mismatch' : null,
      }),
    );
    const { fixture } = setup({
      sync: ready(),
      page: counted,
      realAccess: true,
      request,
    });
    const access = TestBed.inject(DeviceWriteAccessStore);
    await vi.waitFor(() => expect(access.state()).toBe('denied'));

    state = 'granted';
    fixture.destroy();
    const second = TestBed.createComponent(DevicesPage);
    second.detectChanges();
    await vi.waitFor(() => expect(access.state()).toBe('granted'));
    second.detectChanges();
    const element: HTMLElement = second.nativeElement;
    expect(element.textContent).not.toContain(
      DEVICE_WRITE_ACCESS_DENIED_MESSAGE,
    );
    expect(element.querySelector('#bulk-note')).toBeNull();
    const bulk = [...element.querySelectorAll('button')].find(
      (candidate) =>
        candidate.textContent
          ?.replace('arrow_drop_down', '')
          .replace(/\s+/g, ' ')
          .trim() === 'Bulk Actions',
    );
    bulk?.click();
    second.detectChanges();
    await second.whenStable();
    second.detectChanges();
    const item = [
      ...document.querySelectorAll<HTMLButtonElement>('button[mat-menu-item]'),
    ].find((candidate) => candidate.textContent?.trim() === 'Update device');
    expect(item?.disabled).toBe(false);
    expect(request).toHaveBeenCalledTimes(2);
  });
});

describe('Export, Reports, and Import', () => {
  const panelOf = (element: HTMLElement) =>
    element.querySelector<HTMLElement>(
      'app-device-export-import-dialog section[role="dialog"]',
    );
  /** Opens the Bulk Actions entry and returns the open dialog. */
  const openEntry = async (entry: string, selectionCount = 6) => {
    const context = setup({
      sync: ready(),
      page: counted,
      selectionCount,
    });
    await context.openBulk();
    expect(context.menuItem(entry)?.disabled).toBe(false);
    context.menuItem(entry)?.click();
    context.fixture.detectChanges();
    await context.fixture.whenStable();
    context.fixture.detectChanges();
    return { ...context, panel: panelOf(context.element) };
  };

  it('opens Export at the configure step with the selected count', async () => {
    const { panel } = await openEntry('Export');
    expect(panel?.querySelector('h2')?.textContent?.trim()).toBe(
      'Export devices',
    );
    expect(panel?.textContent).toContain('6 selected devices · Not submitted');
    expect(panel?.textContent).toContain('CSV file');
    expect(
      panel
        ?.querySelector('.export-actions button[mat-flat-button]')
        ?.textContent?.trim(),
    ).toBe('Export 6 devices');
  });

  it('opens Reports at the configure step with the column label', async () => {
    const { panel } = await openEntry('Reports');
    expect(panel?.querySelector('h2')?.textContent?.trim()).toBe(
      'Create a report',
    );
    expect(panel?.textContent).toContain('Visible grid columns');
    expect(
      panel
        ?.querySelector('.export-actions button[mat-flat-button]')
        ?.textContent?.trim(),
    ).toBe('Create report');
  });

  it('opens Import at the import step without a selection', async () => {
    const { panel } = await openEntry('Import', 0);
    expect(panel?.querySelector('h2')?.textContent?.trim()).toBe(
      'Import devices',
    );
  });

  it('returns focus to Bulk Actions after the dialog closes', async () => {
    const { panel, button, fixture } = await openEntry('Export');
    panel
      ?.querySelector<HTMLButtonElement>('button[aria-label="Close"]')
      ?.click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(panelOf(fixture.nativeElement)).toBeNull();
    expect(document.activeElement).toBe(button('Bulk Actions'));
  });
});

describe('pending view', () => {
  const stageAssetTag = (draft: DeviceGridDraftStore) =>
    draft.stage({
      deviceId: 'd1',
      serialNumber: 'C0A1-0001',
      field: 'annotatedAssetId',
      mode: 'replace',
      value: 'HS-NEW',
      baseline: 'HS-0001',
      orgUnitId: null,
    });

  it('shows no view toggle without a pending change', () => {
    const { button } = setup({ sync: ready() });
    expect(button('Show pending changes')).toBeUndefined();
    expect(button('Show all devices')).toBeUndefined();
  });

  it('switches the grid to the draft devices and restores the person query', () => {
    const predicates: DevicePredicate[] = [
      { field: 'serialNumber', operator: 'contains', value: 'C0A1-0001' },
    ];
    const { element, fixture, button, store } = setup({
      sync: ready(),
      predicates,
    });
    const draft = TestBed.inject(DeviceGridDraftStore);
    stageAssetTag(draft);
    fixture.detectChanges();
    const grid = () =>
      fixture.debugElement.query(By.directive(GridStub))
        .componentInstance as GridStub | null;

    expect(grid()?.pendingIds()).toBeNull();
    const toggle = button('Show pending changes');
    expect(toggle?.getAttribute('aria-pressed')).toBe('false');
    toggle?.click();
    fixture.detectChanges();

    // The pending view lists the changed device, whatever the person's filter is.
    expect(grid()?.pendingIds()).toEqual(['d1']);
    expect(button('Show all devices')?.getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(element.querySelector('#draft-count')?.textContent?.trim()).toBe(
      '1 pending change · 1 device',
    );
    expect(element.querySelector('.draft-line')?.textContent?.trim()).toBe(
      PENDING_VIEW_LINE,
    );
    expect(store.setPredicates).not.toHaveBeenCalled();

    button('Show all devices')?.click();
    fixture.detectChanges();
    expect(grid()?.pendingIds()).toBeNull();
    expect(button('Show pending changes')?.getAttribute('aria-pressed')).toBe(
      'false',
    );
    // The view boundary clears the pending count, whatever row model returns.
    expect(store.clearPending).toHaveBeenCalledTimes(1);
    // Neither switch changes the draft.
    expect(draft.counts().changes).toBe(1);
    expect(element.querySelector('#draft-count')?.textContent?.trim()).toBe(
      '1 pending change · 1 device',
    );
  });

  it('keeps a blocked save reason above the pending view line', () => {
    const { element, fixture, button } = setup({ sync: ready() });
    const draft = TestBed.inject(DeviceGridDraftStore);
    draft.stage({
      deviceId: 'd1',
      serialNumber: 'C0A1-0001',
      field: 'annotatedAssetId',
      mode: 'replace',
      value: '',
      baseline: 'HS-0001',
      orgUnitId: null,
    });
    fixture.detectChanges();
    button('Show pending changes')?.click();
    fixture.detectChanges();
    expect(element.querySelector('.draft-line')?.textContent).toContain(
      '1 change cannot be saved. C0A1-0001 · Asset tag holds 1 to 256 characters.',
    );
    expect(element.querySelector('.draft-line')?.textContent).not.toContain(
      PENDING_VIEW_LINE,
    );
  });

  it('returns to the person query when the draft empties', () => {
    const { fixture, button } = setup({ sync: ready() });
    const draft = TestBed.inject(DeviceGridDraftStore);
    stageAssetTag(draft);
    fixture.detectChanges();
    button('Show pending changes')?.click();
    fixture.detectChanges();
    const grid = () =>
      fixture.debugElement.query(By.directive(GridStub))
        .componentInstance as GridStub | null;
    expect(grid()?.pendingIds()).toEqual(['d1']);

    draft.revertAll();
    fixture.detectChanges();
    expect(grid()?.pendingIds()).toBeNull();
    expect(button('Show all devices')).toBeUndefined();
  });

  it('names a failed pending read and retries it', () => {
    const { element, fixture, button, store } = setup({ sync: ready() });
    const draft = TestBed.inject(DeviceGridDraftStore);
    stageAssetTag(draft);
    store.pendingFailure.set(true);
    fixture.detectChanges();
    button('Show pending changes')?.click();
    fixture.detectChanges();

    const message = element.querySelector('.grid-message[role="alert"]');
    expect(message?.textContent).toContain('The pending devices did not load');
    expect(message?.textContent).toContain(
      'Show all devices returns to your filters.',
    );
    expect(element.querySelector('app-device-grid')?.className).toContain(
      'hidden',
    );

    button('Try again')?.click();
    fixture.detectChanges();
    const grid = fixture.debugElement.query(By.directive(GridStub))
      .componentInstance as GridStub;
    expect(grid.pendingRevision()).toBe(1);
    expect(draft.counts().changes).toBe(1);
  });

  it('names an empty pending read and returns to the query', () => {
    const { element, fixture, button, store } = setup({ sync: ready() });
    const draft = TestBed.inject(DeviceGridDraftStore);
    stageAssetTag(draft);
    store.pendingMatching.set(0);
    fixture.detectChanges();
    button('Show pending changes')?.click();
    fixture.detectChanges();

    expect(element.querySelector('.grid-message')?.textContent).toContain(
      'No pending devices were found',
    );
    button('Show all devices')?.click();
    fixture.detectChanges();
    expect(button('Show pending changes')).toBeDefined();
    expect(element.querySelector('.grid-message')).toBeNull();
  });
});

const INVALID_LINK_TEXT =
  'This Fleet Status link is not valid. The filters did not change.';

const filtersUrl = (entries: unknown[]) =>
  '/devices?filters=' + encodeURIComponent(JSON.stringify(entries));

/** The count answer that a subtree landing expands. */
const fleetAnswer = (
  rows: { path: string; own: number; total: number }[],
): DeviceFleetStatus => ({
  sync: ready(),
  readAt: '2026-11-30T14:15:00.000Z',
  timeZone: 'America/New_York',
  cutoffs: {
    contact7: '2026-11-23T05:00:00.000Z',
    contact28: '2026-11-02T05:00:00.000Z',
    contact90: '2026-09-01T04:00:00.000Z',
    today: '2026-11-30',
    expirationLater: '2027-11-30',
  },
  devices: {
    population: 3415,
    total: 3415,
    active: 3415,
    disabled: 0,
    deprovisioned: 0,
    otherStatus: 0,
  },
  orgUnits: { rows, truncated: false },
  contact: null,
  battery: null,
  autoUpdate: null,
});

const studentsAnswer = () =>
  fleetAnswer([
    { path: '/', own: 0, total: 3415 },
    { path: '/Students', own: 0, total: 3415 },
    { path: '/Students/High School', own: 1904, total: 1904 },
    { path: '/Students/Middle School', own: 1511, total: 1511 },
  ]);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

const subtreeLink = [
  { field: 'orgUnitPath', operator: 'within', path: '/Students' },
];
const batteryLink = [
  { field: 'battery', operator: 'is', values: ['replace-now'] },
];
const contactLink = [{ field: 'lastContact', operator: 'isEmpty' }];

it('keeps the newest landing when an older count read answers last', async () => {
  const { store, router, fixture, fleet } = setup({ sync: ready() });
  const gate = deferred<void>();
  fleet.init = vi.fn(async () => {
    await gate.promise;
    fleet.answer.set(studentsAnswer());
  });
  await router.navigateByUrl(filtersUrl(subtreeLink));
  expect(fleet.init).toHaveBeenCalledTimes(1);
  const navigate = vi.spyOn(router, 'navigate');
  await router.navigateByUrl(filtersUrl(batteryLink));
  expect(store.setPredicates).toHaveBeenCalledTimes(1);
  gate.resolve();
  await vi.waitFor(() => expect(fleet.leave).toHaveBeenCalledTimes(1));
  fixture.detectChanges();
  expect(store.setPredicates).toHaveBeenCalledTimes(1);
  expect(store.setPredicates).toHaveBeenCalledWith(
    expect.arrayContaining([
      expect.objectContaining({ field: 'battery', operator: 'is' }),
    ]),
  );
  expect(navigate).toHaveBeenCalledTimes(1);
});

it('keeps the newest invalid landing when the older read answers last', async () => {
  const { store, router, element, fixture, fleet } = setup({ sync: ready() });
  const gate = deferred<void>();
  fleet.init = vi.fn(async () => {
    await gate.promise;
    fleet.answer.set(studentsAnswer());
  });
  await router.navigateByUrl(filtersUrl(subtreeLink));
  const navigate = vi.spyOn(router, 'navigate');
  await router.navigateByUrl('/devices?filters=not-json');
  fixture.detectChanges();
  expect(element.textContent).toContain(INVALID_LINK_TEXT);
  gate.resolve();
  await vi.waitFor(() => expect(fleet.leave).toHaveBeenCalledTimes(1));
  fixture.detectChanges();
  expect(store.setPredicates).not.toHaveBeenCalled();
  expect(navigate).not.toHaveBeenCalled();
});

it('treats an empty filters value as invalid and keeps the parameter', async () => {
  const { store, router, element, fixture } = setup({ sync: ready() });
  const navigate = vi.spyOn(router, 'navigate');
  await router.navigateByUrl('/devices?filters=');
  fixture.detectChanges();
  expect(router.url).toContain('filters=');
  expect(element.textContent).toContain(INVALID_LINK_TEXT);
  expect(store.setPredicates).not.toHaveBeenCalled();
  expect(navigate).not.toHaveBeenCalled();
});

it('ends the temporary count lifetime when the page leaves', async () => {
  const { store, router, fixture, fleet } = setup({ sync: ready() });
  const gate = deferred<void>();
  fleet.init = vi.fn(async () => {
    await gate.promise;
    fleet.answer.set(studentsAnswer());
  });
  await router.navigateByUrl(filtersUrl(subtreeLink));
  const navigate = vi.spyOn(router, 'navigate');
  fixture.destroy();
  // The page owns the temporary store lifetime, so it ends with the page, not with the answer.
  expect(fleet.leave).toHaveBeenCalledTimes(1);
  gate.resolve();
  await vi.waitFor(() => expect(fleet.answer()).not.toBeNull());
  expect(fleet.leave).toHaveBeenCalledTimes(1);
  expect(store.setPredicates).not.toHaveBeenCalled();
  expect(navigate).not.toHaveBeenCalled();
});

it('keeps the chips and parameter when the count read fails', async () => {
  const { store, router, element, fixture, fleet } = setup({ sync: ready() });
  fleet.init = vi.fn().mockResolvedValue(undefined);
  const navigate = vi.spyOn(router, 'navigate');
  await router.navigateByUrl(filtersUrl(subtreeLink));
  await vi.waitFor(() =>
    expect(element.textContent).toContain(INVALID_LINK_TEXT),
  );
  fixture.detectChanges();
  expect(router.url).toContain('filters=');
  expect(store.setPredicates).not.toHaveBeenCalled();
  expect(navigate).not.toHaveBeenCalled();
  expect(fleet.leave).toHaveBeenCalledTimes(1);
});

it('keeps the chips and parameter when the answer holds no OU tree', async () => {
  const answer = studentsAnswer();
  answer.orgUnits = null;
  const { store, router, element, fixture } = setup({
    sync: ready(),
    fleetAnswer: answer,
  });
  const navigate = vi.spyOn(router, 'navigate');
  await router.navigateByUrl(filtersUrl(subtreeLink));
  await vi.waitFor(() =>
    expect(element.textContent).toContain(INVALID_LINK_TEXT),
  );
  fixture.detectChanges();
  expect(router.url).toContain('filters=');
  expect(store.setPredicates).not.toHaveBeenCalled();
  expect(navigate).not.toHaveBeenCalled();
});

it('keeps the chips and parameter when the answer holds no row for the subtree', async () => {
  const { store, router, element, fixture } = setup({
    sync: ready(),
    fleetAnswer: fleetAnswer([
      { path: '/', own: 0, total: 3415 },
      { path: '/Staff', own: 3415, total: 3415 },
    ]),
  });
  const navigate = vi.spyOn(router, 'navigate');
  await router.navigateByUrl(filtersUrl(subtreeLink));
  await vi.waitFor(() =>
    expect(element.textContent).toContain(INVALID_LINK_TEXT),
  );
  fixture.detectChanges();
  expect(router.url).toContain('filters=');
  expect(store.setPredicates).not.toHaveBeenCalled();
  expect(navigate).not.toHaveBeenCalled();
});

it('uses the stored count answer without a read', async () => {
  const { store, router, fleet } = setup({
    sync: ready(),
    fleetAnswer: studentsAnswer(),
  });
  await router.navigateByUrl(filtersUrl(subtreeLink));
  expect(fleet.init).not.toHaveBeenCalled();
  expect(fleet.leave).not.toHaveBeenCalled();
  await vi.waitFor(() =>
    expect(store.setPredicates).toHaveBeenCalledWith([
      {
        field: 'orgUnitPath',
        operator: 'in',
        values: [
          '/Students',
          '/Students/High School',
          '/Students/Middle School',
        ],
      },
    ]),
  );
  await vi.waitFor(() => expect(router.url).not.toContain('filters='));
});

it('reads the count answer once when it holds none', async () => {
  const { store, router, fixture, fleet } = setup({ sync: ready() });
  fleet.init = vi.fn(async () => fleet.answer.set(studentsAnswer()));
  await router.navigateByUrl(filtersUrl(subtreeLink));
  fixture.detectChanges();
  expect(fleet.init).toHaveBeenCalledTimes(1);
  expect(fleet.leave).toHaveBeenCalledTimes(1);
  await vi.waitFor(() =>
    expect(store.setPredicates).toHaveBeenCalledWith([
      {
        field: 'orgUnitPath',
        operator: 'in',
        values: [
          '/Students',
          '/Students/High School',
          '/Students/Middle School',
        ],
      },
    ]),
  );
  await vi.waitFor(() => expect(router.url).not.toContain('filters='));
});

it('lands a link without a subtree without reading the count answer', async () => {
  const { store, router, fleet } = setup({ sync: ready() });
  fleet.init = vi.fn().mockResolvedValue(undefined);
  await router.navigateByUrl(filtersUrl(batteryLink));
  expect(fleet.init).not.toHaveBeenCalled();
  expect(store.setPredicates).toHaveBeenCalledTimes(1);
});

it('lands a second link after the first and drops each parameter', async () => {
  const { store, router, fixture } = setup({ sync: ready() });
  await router.navigateByUrl(filtersUrl(batteryLink));
  await vi.waitFor(() => expect(router.url).not.toContain('filters='));
  await router.navigateByUrl(filtersUrl(contactLink));
  fixture.detectChanges();
  expect(store.setPredicates).toHaveBeenCalledTimes(2);
  expect(store.setPredicates).toHaveBeenLastCalledWith(
    expect.arrayContaining([
      expect.objectContaining({ field: 'lastContact', operator: 'isEmpty' }),
    ]),
  );
  await vi.waitFor(() => expect(router.url).not.toContain('filters='));
});

describe('a spent parameter beside another navigation', () => {
  /** Lets the timers, the router, and the page answer. */
  async function flush(): Promise<void> {
    for (let index = 0; index < 20; index += 1)
      await new Promise((resolve) => setTimeout(resolve, 0));
  }

  /** Adds a page that opens only when the answer runs. */
  function slowPage(router: Router): () => void {
    const gate = deferred<boolean>();
    router.resetConfig([
      { path: 'devices', children: [] },
      { path: 'jobs', canActivate: [() => gate.promise], children: [] },
    ]);
    return () => gate.resolve(true);
  }

  it.each([
    ['the same link', filtersUrl(batteryLink), '/devices'],
    [
      'a link that keeps the filters',
      `${filtersUrl(batteryLink)}&view=all`,
      '/devices?view=all',
    ],
  ])(
    'drops the parameter when %s cancels its removal',
    async (_, next, end) => {
      const { store, router } = setup({ sync: ready() });
      const cancelled: string[] = [];
      router.events.subscribe((event) => {
        if (event instanceof NavigationCancel) cancelled.push(event.url);
      });
      // The next link arrives while the navigation that drops the parameter runs.
      router.events
        .pipe(
          filter(
            (event) =>
              event instanceof NavigationStart && event.url === '/devices',
          ),
          take(1),
        )
        .subscribe(() => queueMicrotask(() => void router.navigateByUrl(next)));
      await router.navigateByUrl(filtersUrl(batteryLink));
      await flush();
      expect(cancelled).toContain('/devices');
      expect(store.setPredicates).toHaveBeenCalledTimes(1);
      expect(router.url).toBe(end);
    },
  );

  it('lets the person leave when the count answers on the way', async () => {
    const { store, router, fleet } = setup({ sync: ready() });
    const count = deferred<void>();
    fleet.init = vi.fn(async () => {
      await count.promise;
      fleet.answer.set(studentsAnswer());
    });
    const open = slowPage(router);
    await router.navigateByUrl(filtersUrl(subtreeLink));
    const left = router.navigateByUrl('/jobs');
    count.resolve();
    await flush();
    expect(store.setPredicates).toHaveBeenCalledTimes(1);
    open();
    expect(await left).toBe(true);
    await flush();
    expect(router.url).toBe('/jobs');
  });

  it('lets the person leave when the export dialog closes on the way', async () => {
    const { router, fixture } = setup({ sync: ready() });
    const openJob = vi
      .spyOn(TestBed.inject(DeviceExportImportStore), 'openJob')
      .mockReturnValue();
    const open = slowPage(router);
    await router.navigateByUrl('/devices?job=EXP-001');
    expect(openJob).toHaveBeenCalledWith('EXP-001');
    const left = router.navigateByUrl('/jobs');
    fixture.debugElement
      .query(By.css('app-device-export-import-dialog'))
      .triggerEventHandler('closed');
    await flush();
    open();
    expect(await left).toBe(true);
    await flush();
    expect(router.url).toBe('/jobs');
  });

  it('drops the job of a closed export dialog and keeps the other parameters', async () => {
    const { router, fixture } = setup({ sync: ready() });
    const openJob = vi
      .spyOn(TestBed.inject(DeviceExportImportStore), 'openJob')
      .mockReturnValue();
    await router.navigateByUrl('/devices?job=EXP-001&view=all');
    fixture.debugElement
      .query(By.css('app-device-export-import-dialog'))
      .triggerEventHandler('closed');
    await flush();
    expect(router.url).toBe('/devices?view=all');
    // The same row opens the dialog again (R3).
    await router.navigateByUrl('/devices?job=EXP-001');
    expect(openJob).toHaveBeenCalledTimes(2);
  });

  /**
   * The page beside a second page that opens only when `open` runs. A router outlet shows
   * them, so a navigation destroys the page that it leaves.
   */
  async function besideSlowPage() {
    const { store, router, fleet, fixture } = setup({ sync: ready() });
    fixture.destroy();
    store.leave.mockClear();
    store.setPredicates.mockImplementation((next: DevicePredicate[]) =>
      store.predicates.set(next),
    );
    const openJob = vi
      .spyOn(TestBed.inject(DeviceExportImportStore), 'openJob')
      .mockReturnValue();
    const count = deferred<void>();
    fleet.init = vi.fn(async () => {
      await count.promise;
      fleet.answer.set(studentsAnswer());
    });
    const gate = deferred<boolean>();
    let slow = false;
    router.resetConfig([
      { path: 'devices', component: DevicesPage },
      {
        path: 'jobs',
        canActivate: [() => !slow || gate.promise],
        component: OtherPage,
      },
    ]);
    router.setUpLocationChangeListener();
    const harness = await RouterTestingHarness.create('/jobs');
    return {
      store,
      router,
      openJob,
      location: TestBed.inject(Location),
      open: () => gate.resolve(true),
      hold: () => (slow = true),
      answerCount: () => count.resolve(),
      clearFilters: () =>
        [...harness.fixture.nativeElement.querySelectorAll('button')]
          .find((button) => button.textContent.trim() === 'Clear filters')
          .click(),
      closeDialog: () =>
        harness.fixture.debugElement
          .query(By.css('app-device-export-import-dialog'))
          .triggerEventHandler('closed'),
    };
  }

  type SlowPage = Awaited<ReturnType<typeof besideSlowPage>>;
  /** How the person leaves, the URL that the browser shows on the way, and how they return. */
  const departures: [
    string,
    string,
    (page: SlowPage) => unknown,
    (page: SlowPage) => void,
  ][] = [
    [
      'a link',
      '/devices?view=all',
      (page) => page.router.navigateByUrl('/jobs'),
      (page) => page.location.back(),
    ],
    [
      'browser Back',
      '/jobs',
      (page) => page.location.back(),
      (page) => page.location.forward(),
    ],
  ];

  it.each(departures)(
    'keeps the cleared chips when the person left by %s and returns',
    async (_, shown, leave, comeBack) => {
      const page = await besideSlowPage();
      await page.router.navigateByUrl(`${filtersUrl(subtreeLink)}&view=all`);
      await flush();
      page.hold();
      void leave(page);
      await flush();
      page.answerCount();
      await flush();
      expect(page.store.predicates()).toHaveLength(1);
      expect(page.location.path()).toBe(shown);
      page.clearFilters();
      page.open();
      await flush();
      expect(page.router.url).toBe('/jobs');
      expect(page.store.leave).toHaveBeenCalledTimes(1);
      comeBack(page);
      await flush();
      expect(page.router.url).toBe('/devices?view=all');
      expect(page.location.path()).toBe('/devices?view=all');
      expect(page.store.predicates()).toEqual([]);
    },
  );

  it.each(departures)(
    'keeps the export dialog closed when the person left by %s and returns',
    async (_, shown, leave, comeBack) => {
      const page = await besideSlowPage();
      await page.router.navigateByUrl('/devices?job=EXP-001&view=all');
      await flush();
      page.hold();
      void leave(page);
      await flush();
      page.closeDialog();
      expect(page.location.path()).toBe(shown);
      page.open();
      await flush();
      expect(page.router.url).toBe('/jobs');
      expect(page.store.leave).toHaveBeenCalledTimes(1);
      comeBack(page);
      await flush();
      expect(page.router.url).toBe('/devices?view=all');
      expect(page.location.path()).toBe('/devices?view=all');
      expect(page.openJob).toHaveBeenCalledTimes(1);
      // The same row opens the dialog again (R3).
      await page.router.navigateByUrl('/devices?job=EXP-001');
      await flush();
      expect(page.openJob).toHaveBeenCalledTimes(2);
    },
  );
});
