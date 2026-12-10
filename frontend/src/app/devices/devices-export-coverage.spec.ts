import { Component, computed, input, output, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';
import { MatMenuTrigger } from '@angular/material/menu';
import { vi } from 'vitest';
import type {
  AssetAction,
  AssetCoverage,
  DeviceRow,
  DeviceSelectionSpec,
  DeviceSyncState,
} from '@campus/application-contracts';
import { DevicesPage } from './devices';
import { DevicesStore } from './devices.store';
import { DeviceGrid } from './device-grid';
import { FleetStatusStore } from '../fleet-status/fleet-status.store';
import { DeviceWriteAccessStore } from './device-write-access.store';
import { GoogleHealthStore } from '../google-connection/health.store';
import { AuthStore } from '../auth.store';

/**
 * The entry gates that read coverage instead of a grant (S1 design :135, :183).
 *
 * Only the Bulk Actions trigger and the Export and Reports entries read coverage. The write
 * entries keep their grant checks until S2, so a scoped person without a grant can open the menu
 * and find every write entry disabled with no note box.
 */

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

type Entry = { action: AssetAction; coverage: AssetCoverage };

const sync: DeviceSyncState = {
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
};

const page = {
  matching: 450,
  total: 455,
  observedAt: '2026-10-05T12:00:00.000Z',
};

/** The three entries of this card: read, bulk-actions, and export. */
const THREE: Entry[] = [
  { action: 'devices:read', coverage: 'scoped' },
  { action: 'devices:bulk-actions', coverage: 'scoped' },
  { action: 'devices:export', coverage: 'scoped' },
];

/**
 * Mount the Devices page with a session that answers the listed grants and the listed coverage.
 * The two lists are independent, so a check proves which one an entry reads.
 */
function setup(options: {
  grants?: string[];
  coverage?: Entry[];
  selectionCount?: number;
}) {
  const selectionSpec: DeviceSelectionSpec = {
    terms: [],
    groups: [],
    added: options.selectionCount ?? 6,
    excluded: 0,
    selectedCount: options.selectionCount ?? 6,
    expiredAt: null,
  };
  const syncState = signal(sync);
  const store = {
    sync: syncState,
    syncLoaded: signal(true),
    predicates: signal([]),
    view: signal({
      predicates: [],
      sort: { field: 'serialNumber', direction: 'asc' },
      selection: null as unknown,
    }),
    gridState: signal(null),
    selectedView: signal(false),
    resumeRevision: signal(0),
    setView: vi.fn(),
    page: signal(page),
    orgUnits: signal<{ path: string }[]>([]),
    offline: signal(false),
    error: signal(''),
    revision: signal(0),
    position: signal<number | null>(null),
    selection: {
      spec: signal(selectionSpec),
      revision: signal(0),
      getSpec: vi.fn(),
    },
    selectionTab: '6f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
    refreshing: computed(() => syncState()?.status === 'running'),
    refreshStatus: signal(''),
    refreshPending: signal(false),
    scoped: signal(true),
    fullSync: signal(false),
    init: vi.fn().mockResolvedValue(undefined),
    leave: vi.fn(),
    gridRows: {},
    freshness: signal(null),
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
  const fleet = {
    answer: signal(null),
    init: vi.fn().mockResolvedValue(undefined),
    leave: vi.fn(),
  };
  const writeAccess = {
    access: signal({
      state: 'granted',
      scope: 'https://www.googleapis.com/auth/admin.directory.device.chromeos',
      failure: null,
      checkedAt: '2026-10-19T12:00:00.000Z',
    }),
    loading: signal(false),
    checking: signal(false),
    message: signal(''),
    check: vi.fn(),
    load: vi.fn().mockResolvedValue(undefined),
  };
  TestBed.configureTestingModule({
    providers: [
      provideRouter([{ path: 'devices', children: [] }]),
      { provide: DevicesStore, useValue: store },
      { provide: FleetStatusStore, useValue: fleet },
      {
        provide: AuthStore,
        useValue: {
          session: signal({
            identity: {
              id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
              permissionVersion: 1,
              scopeRevision: 1,
              grants: (options.grants ?? []).map((action) => ({ action })),
              assetCoverage: options.coverage ?? [],
            },
            csrfToken: 'a'.repeat(64),
          }),
          metadata: signal({ phase: 3 }),
          interrupted: () => false,
          can: (action: string) => (options.grants ?? []).includes(action),
          // The scope caption of the page reads its collection names once.
          request: vi.fn(
            async () =>
              new Response(
                JSON.stringify({
                  assetCoverage: [],
                  scopeRevision: 1,
                  assignments: [],
                }),
                { status: 200 },
              ),
          ),
        },
      },
      {
        provide: GoogleHealthStore,
        useValue: { delegationHref: signal(null) },
      },
      { provide: DeviceWriteAccessStore, useValue: writeAccess },
    ],
  });
  TestBed.overrideComponent(DevicesPage, {
    remove: { imports: [DeviceGrid] },
    add: { imports: [GridStub] },
  });
  const fixture = TestBed.createComponent(DevicesPage);
  fixture.detectChanges();
  const element: HTMLElement = fixture.nativeElement;
  /** The expand icon is part of the button text, so the label excludes it. */
  const button = (name: string) =>
    [...element.querySelectorAll('button')].find(
      (candidate) =>
        candidate.textContent
          ?.replace('arrow_drop_down', '')
          .replace(/\s+/g, ' ')
          .trim() === name,
    );
  const menuItem = (name: string) =>
    [
      ...document.querySelectorAll<HTMLButtonElement>('button[mat-menu-item]'),
    ].find((candidate) => candidate.textContent?.trim() === name);
  /**
   * Open the Bulk Actions menu. A disabled trigger drops its click, so a check that asserts the
   * entries of a disabled trigger opens the menu through its trigger directive, as the built
   * page does for a keyboard user whose trigger is enabled.
   */
  const openBulk = async () => {
    const triggerButton = button('Bulk Actions');
    const debug = fixture.debugElement
      .queryAll(By.css('button'))
      .find((node) => node.nativeElement === triggerButton);
    debug?.injector.get(MatMenuTrigger).openMenu();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };
  return { element, button, menuItem, openBulk, fixture };
}

describe('the Export and Reports entries read coverage', () => {
  it('enables both entries for coverage scoped and no grant (U1)', async () => {
    const { menuItem, openBulk } = setup({ coverage: THREE });
    await openBulk();
    expect(menuItem('Export')?.disabled).toBe(false);
    expect(menuItem('Reports')?.disabled).toBe(false);
  });

  it('enables both entries for coverage all and no grant (U1)', async () => {
    const { menuItem, openBulk } = setup({
      coverage: THREE.map((entry) => ({ ...entry, coverage: 'all' as const })),
    });
    await openBulk();
    expect(menuItem('Export')?.disabled).toBe(false);
    expect(menuItem('Reports')?.disabled).toBe(false);
  });

  it.each(['devices:read', 'devices:bulk-actions', 'devices:export'] as const)(
    'disables both entries without coverage of %s, with all three grants (U2)',
    async (missing) => {
      const { menuItem, openBulk } = setup({
        grants: ['devices:read', 'devices:bulk-actions', 'devices:export'],
        coverage: THREE.filter((entry) => entry.action !== missing),
      });
      await openBulk();
      expect(menuItem('Export')?.disabled).toBe(true);
      expect(menuItem('Reports')?.disabled).toBe(true);
    },
  );

  it('disables both entries for a grant of devices:export without coverage (U2)', async () => {
    const { menuItem, openBulk } = setup({
      grants: ['devices:read', 'devices:bulk-actions', 'devices:export'],
    });
    await openBulk();
    expect(menuItem('Export')?.disabled).toBe(true);
    expect(menuItem('Reports')?.disabled).toBe(true);
  });
});

describe('the Bulk Actions trigger reads coverage', () => {
  it('enables the trigger for coverage of devices:bulk-actions without a grant (U3)', () => {
    const { button } = setup({
      coverage: [{ action: 'devices:bulk-actions', coverage: 'scoped' }],
    });
    expect(button('Bulk Actions')).toMatchObject({ disabled: false });
  });

  it('disables the trigger for a devices:bulk-actions grant without coverage (U3)', () => {
    const { button } = setup({ grants: ['devices:bulk-actions'] });
    expect(button('Bulk Actions')).toMatchObject({ disabled: true });
  });
});

describe('the write entries keep their grants', () => {
  it('keeps Update device, Send command, Change status, and Import disabled for coverage without a grant (U4)', async () => {
    const { element, menuItem, openBulk } = setup({
      // The write coverage of a scoped person, plus the bulk coverage that opens the menu.
      coverage: [
        { action: 'devices:read', coverage: 'scoped' },
        { action: 'devices:bulk-actions', coverage: 'scoped' },
        { action: 'devices:write', coverage: 'scoped' },
        { action: 'devices:commands', coverage: 'scoped' },
        { action: 'devices:status', coverage: 'scoped' },
        { action: 'devices:export', coverage: 'scoped' },
      ],
    });
    await openBulk();
    expect(menuItem('Update device')?.disabled).toBe(true);
    expect(menuItem('Send command')?.disabled).toBe(true);
    expect(menuItem('Change status')?.disabled).toBe(true);
    expect(menuItem('Import')?.disabled).toBe(true);
    // No note box renders for a person who holds no grant (state 17).
    expect(element.querySelector('.action-note')).toBeNull();
  });

  /**
   * The isolated cases of U4: the read and bulk grants open the menu and satisfy the shared
   * prerequisites, so only the write grant of the named entry can refuse it. Each case also
   * carries the target's scoped coverage, so a grant-to-coverage substitution in the caller
   * enables the entry and fails this check (S1 design :183). Each target gate has its own
   * check, because a combined drop can fail through another entry.
   */
  it.each([
    { name: 'Update device', action: 'devices:write' },
    { name: 'Send command', action: 'devices:commands' },
    { name: 'Change status', action: 'devices:status' },
    { name: 'Import', action: 'devices:write' },
  ] as const)(
    'keeps $name disabled when only its own write grant is missing (U4)',
    async ({ name, action }) => {
      const { menuItem, openBulk } = setup({
        grants: ['devices:read', 'devices:bulk-actions'],
        coverage: [
          { action: 'devices:read', coverage: 'scoped' },
          { action: 'devices:bulk-actions', coverage: 'scoped' },
          { action, coverage: 'scoped' },
        ],
      });
      await openBulk();
      expect(menuItem(name)?.disabled).toBe(true);
    },
  );
});
