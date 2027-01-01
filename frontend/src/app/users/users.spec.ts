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
import { filter, take } from 'rxjs';
import { vi } from 'vitest';
import {
  jobDetailSchema,
  type UserAttributeCategory,
  UserAttributeEdit,
  UserAttributeField,
  UserFleetStatus,
  UserPredicate,
  UserRow,
  UserSelectionSpec,
  UserSyncState,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { AccessMeStore } from '../access-scope/access-me.store';
import { UsersPage } from './users';
import { UsersStore } from './users.store';
import { ConnectionStore } from '../google-connection/connection.store';
import { UserExportStore } from './user-export.store';
import {
  USER_IMPORT_CONNECT_TEXT,
  USER_IMPORT_NEEDS_WRITE,
  USER_IMPORT_OFFLINE_TEXT,
} from './user-import-messages';
import { UserGrid } from './user-grid';
import { UserAccountBulkDialog } from './user-account-bulk-dialog';
import {
  ACCOUNT_CONFIRMATION_PREFIX,
  UserAccountConfirmationStore,
} from './user-account-confirmation.store';
import type { AccountBulkAction } from './user-account-messages';
import { UserAttributeBulkDialog } from './user-attribute-bulk-dialog';
import {
  USER_ATTRIBUTE_CONFIRMATION_PREFIX,
  UserAttributeConfirmationStore,
} from './user-attribute-confirmation';
import { UserAttributeEditFlow } from './user-attribute-edit-flow';
import { UserAttributeGridDraft } from './user-attribute-grid-draft';
import type { UserAttributeColumn } from './user-fields';

/** Another page of the app, for a test that leaves the Users page. */
@Component({ template: '' })
class OtherPage {}

@Component({
  selector: 'app-user-attribute-bulk-dialog',
  template: '<p class="dialog-stub">{{ prepared()?.previewId }}</p>',
})
class BulkDialogStub {
  readonly selection = input<unknown>();
  readonly selected = input(0);
  readonly categories = input<unknown>();
  readonly categoriesLoading = input(false);
  readonly categoriesError = input('');
  readonly prepared = input<{ previewId: string } | null>(null);
  readonly confirmationScope = input<string | null>(null);
  readonly closed = output<void>();
  readonly accepted = output<string>();
  readonly scopeChanged = output<string>();
  readonly categoriesRetry = output<void>();
}

@Component({
  selector: 'app-user-account-bulk-dialog',
  template: '<p class="account-dialog-stub">{{ action() }}</p>',
})
class AccountDialogStub {
  readonly action = input<AccountBulkAction>();
  readonly selection = input<unknown>();
  readonly selected = input(0);
  readonly closed = output<void>();
  readonly accepted = output<string>();
}

@Component({
  selector: 'app-user-grid',
  template: '<p class="grid-stub">grid</p>',
})
class GridStub {
  readonly endEdit = vi.fn();
  readonly load = input<unknown>();
  readonly revision = input(0);
  readonly selectionRevision = input(0);
  readonly state = input<unknown>();
  readonly saveState = input<unknown>();
  readonly selectedView = input(false);
  readonly predicates = input<unknown>();
  readonly attributes = input<unknown>();
  readonly orgUnits = input<unknown>();
  readonly selection = input<unknown>();
  readonly rowRefresh = input<unknown>();
  readonly focusIndex = input<number | null>(null);
  readonly focusScroll = input<number | null>(null);
  readonly editable = input(false);
  readonly pendingIds = input<readonly string[] | null>(null);
  readonly loadPending = input<unknown>();
  readonly pendingRevision = input(0);
  readonly filtersChange = output<unknown>();
  readonly details = output<{ row: unknown; index: number }>();
  readonly opened = output<{ row: unknown; index: number }>();
  /** The visible columns in grid order that a user report sends. */
  readonly reportColumns = vi.fn(() => [] as string[]);
}

const ready = (extra: Partial<UserSyncState> = {}): UserSyncState => ({
  customerId: 'C0123456',
  generation: 1,
  status: 'ready',
  observedAt: '2026-11-16T12:00:00.000Z',
  userCount: 450,
  failure: null,
  startedAt: null,
  checkedAt: null,
  stale: false,
  ...extra,
});

const selectionSpec: UserSelectionSpec = {
  terms: [{ type: 'all', predicates: [] }],
  added: 0,
  excluded: 0,
  selectedCount: 0,
  expiredAt: null,
};

function setup(options: {
  sync: UserSyncState | null;
  syncLoaded?: boolean;
  statusError?: string;
  statusRetryable?: boolean;
  predicates?: UserPredicate[];
  page?: { matching: number; total: number; observedAt: string | null } | null;
  emptyFilter?: boolean;
  offline?: boolean;
  freshness?: { stale: number; refreshing: boolean } | null;
  actions?: string[];
  /** The coverage list of the asset actions. The default follows `actions`. */
  coverage?: string[];
  /** The grant list that `auth.can` answers. The default follows `actions`. */
  grants?: string[];
  selectedCount?: number;
  categories?: UserAttributeCategory[] | null;
  request?: ReturnType<typeof vi.fn>;
  /** The signed-in person, for a spec that seeds a retained confirmation. */
  principal?: string;
  /** The coverage of `users:read`, and whether the person holds the whole domain (S1-F3a). */
  scoped?: boolean;
  fullSync?: boolean;
  /** Whether the customer holds a Google connection (S5-F3). */
  connected?: boolean;
}) {
  const sync = signal(options.sync);
  const predicates = signal<UserPredicate[]>(options.predicates ?? []);
  const emptyFilter = signal(options.emptyFilter ?? false);
  const grants = new Set(options.grants ?? options.actions ?? ['users:read']);
  const coverage = new Set(
    options.coverage ?? options.actions ?? ['users:read'],
  );
  const assetCoverage = [...coverage].map((action) => ({
    action,
    coverage: 'scoped' as const,
  }));
  /** The signed-in person. A spec may change it to model a sign-in. */
  const authSession = signal<{
    identity: {
      id: string;
      permissionVersion: number;
      assetCoverage: { action: string; coverage: 'scoped' }[];
      grants: unknown[];
    };
  } | null>({
    identity: {
      id: options.principal ?? 'local-test-principal',
      permissionVersion: 1,
      assetCoverage,
      grants: [],
    },
  });
  const store = {
    session: authSession,
    sync,
    syncLoaded: signal(options.syncLoaded ?? true),
    statusError: signal(options.statusError ?? ''),
    statusRetryable: signal(options.statusRetryable ?? false),
    predicates,
    view: signal({
      predicates: options.predicates ?? [],
      sort: { field: 'fullName', direction: 'asc' },
      selection: null,
    }),
    gridState: signal(null),
    selectedView: signal(false),
    position: signal(null),
    cursor: signal(null),
    emptyFilter,
    setEmptyFilter: vi.fn((empty: boolean) => emptyFilter.set(empty)),
    setView: vi.fn(),
    page: signal(options.page ?? null),
    orgUnits: signal([]),
    attributes: signal([]),
    categoriesError: signal(''),
    categoriesRecovery: signal(false),
    categories: signal(options.categories ?? null),
    categoriesLoading: signal(false),
    categoriesRefreshing: signal(false),
    categoriesFailure: signal(null),
    loadCategories: vi.fn().mockResolvedValue(undefined),
    refreshCategories: vi.fn().mockResolvedValue(undefined),
    offline: signal(options.offline ?? false),
    error: signal(''),
    revision: signal(0),
    selection: {
      spec: signal(selectionSpec),
      revision: vi.fn(() => 0),
      getSpec: vi.fn().mockResolvedValue({
        terms: [],
        added: 0,
        excluded: 0,
        selectedCount: 0,
        expiredAt: null,
      }),
      applyOps: vi.fn().mockResolvedValue(undefined),
      resolveSelected: vi.fn().mockResolvedValue({}),
    },
    selectionTab: '6f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
    selectionRevision: signal(0),
    refreshing: computed(() => sync()?.status === 'running'),
    refreshStatus: signal(''),
    refreshPending: signal(false),
    scoped: signal(options.scoped ?? false),
    fullSync: signal(options.fullSync ?? true),
    selectedCount: signal(options.selectedCount ?? 0),
    init: vi.fn().mockResolvedValue(undefined),
    leave: vi.fn(),
    rowRefresh: {
      attach: vi.fn(),
      detach: vi.fn(),
      onApply: vi.fn(() => () => undefined),
    },
    freshness: signal(options.freshness ?? null),
    jobFailure: signal(null),
    jobSettlements: signal({ revision: 0, failed: false }),
    readRowsByIds: vi.fn().mockResolvedValue([]),
    refreshHeldRows: vi.fn().mockResolvedValue(undefined),
    refreshHeldRowsOnScreen: vi.fn().mockResolvedValue(undefined),
    refreshAll: vi.fn().mockResolvedValue(undefined),
    refreshSelection: vi.fn().mockResolvedValue(undefined),
    refreshDomain: vi.fn().mockResolvedValue(undefined),
    reconnect: vi.fn().mockResolvedValue(undefined),
    setPredicates: vi.fn((next: UserPredicate[]) => predicates.set(next)),
    clearFilters: vi.fn(() => {
      predicates.set([]);
      emptyFilter.set(false);
    }),
    rows: vi.fn().mockResolvedValue({
      rows: [],
      matching: 0,
      total: 0,
      observedAt: '2026-11-16T12:00:00.000Z',
      refreshJobId: null,
    }),
  };
  TestBed.configureTestingModule({
    providers: [
      provideRouter([{ path: 'users', children: [] }]),
      { provide: UsersStore, useValue: store },
      { provide: UserGrid, useClass: GridStub },
      {
        provide: ConnectionStore,
        useValue: {
          connection: () =>
            options.connected === false ? null : { id: 'example-connection' },
        },
      },
      {
        provide: AccessMeStore,
        useValue: { ensure: vi.fn(), names: signal<string[]>([]) },
      },
      {
        provide: AuthStore,
        useValue: {
          session: authSession,
          metadata: signal({ phase: 3 }),
          can: (action: string) => grants.has(action),
          request: options.request ?? vi.fn(),
          interrupted: () => false,
          interruptedPrincipalId: () => null,
        },
      },
    ],
  });
  TestBed.overrideComponent(UsersPage, {
    remove: { imports: [UserAccountBulkDialog, UserAttributeBulkDialog] },
    add: { imports: [AccountDialogStub, BulkDialogStub] },
  });
  return store;
}

function render() {
  const fixture = TestBed.createComponent(UsersPage);
  fixture.detectChanges();
  return fixture;
}

const text = (fixture: ReturnType<typeof render>) =>
  (fixture.nativeElement as HTMLElement).textContent ?? '';

const button = (fixture: ReturnType<typeof render>, label: string) =>
  [...(fixture.nativeElement as HTMLElement).querySelectorAll('button')].find(
    (element) => element.textContent?.includes(label),
  );

/** The one empty or no-match card of the grid region. */
const messageBlock = (fixture: ReturnType<typeof render>) =>
  (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>(
    '.grid-message',
  )!;

/** The two view tabs of the page. */
const viewTabs = (fixture: ReturnType<typeof render>) =>
  [
    ...(fixture.nativeElement as HTMLElement).querySelectorAll(
      'nav[aria-label="Users views"] [mat-tab-link]',
    ),
  ] as HTMLElement[];

describe('the Users page', () => {
  it('shows the loading line before the status read answers', () => {
    setup({ sync: null, syncLoaded: false });
    const fixture = render();
    expect(text(fixture)).toContain('Loading users…');
  });

  it('names the Google connection when the customer has no directory', () => {
    setup({ sync: null });
    const fixture = render();
    const element = fixture.nativeElement as HTMLElement;
    expect(
      element.querySelector('#users-connect-title')?.textContent,
    ).toContain('Connect Google Workspace');
    expect(
      element.querySelector('a[href="/google-connection"]'),
    ).not.toBeNull();
  });

  it('names the first refresh when the directory has no observation', () => {
    setup({ sync: ready({ status: 'never', observedAt: null }) });
    const fixture = render();
    expect(text(fixture)).toContain('No user directory yet');
    expect(button(fixture, 'Refresh users')).toBeTruthy();
  });

  it('keeps the Users tab above the grid', () => {
    setup({
      sync: ready(),
      page: { matching: 12, total: 450, observedAt: null },
    });
    const fixture = render();
    const element = fixture.nativeElement as HTMLElement;
    const tab = element.querySelector(
      'nav[aria-label="Users views"] [mat-tab-link]',
    );
    expect(tab?.textContent?.trim()).toBe('Users');
    expect(tab?.getAttribute('aria-selected')).toBe('true');
    expect(element.querySelector('app-user-grid')).not.toBeNull();
  });

  it('shows the Custom attributes tab beside Users (U2)', () => {
    setup({
      sync: ready(),
      page: { matching: 12, total: 450, observedAt: null },
    });
    const fixture = render();
    const element = fixture.nativeElement as HTMLElement;
    const tabs = [
      ...element.querySelectorAll(
        'nav[aria-label="Users views"] [mat-tab-link]',
      ),
    ].map((tab) => tab.textContent?.trim());
    expect(tabs).toEqual(['Users', 'Custom attributes']);
  });

  it('swaps the grid for the category tab and back', () => {
    setup({
      sync: ready(),
      page: { matching: 12, total: 450, observedAt: null },
    });
    const fixture = render();
    const element = fixture.nativeElement as HTMLElement;
    const tabs = element.querySelectorAll(
      'nav[aria-label="Users views"] [mat-tab-link]',
    );
    (tabs[1] as HTMLElement).click();
    fixture.detectChanges();
    expect(
      element.querySelector('app-user-attribute-categories'),
    ).not.toBeNull();
    expect(element.querySelector('app-user-grid')).toBeNull();
    expect(element.textContent).toContain('Loading custom attributes…');
    expect(tabs[1].getAttribute('aria-selected')).toBe('true');
    expect(tabs[0].getAttribute('aria-selected')).toBe('false');
    (tabs[0] as HTMLElement).click();
    fixture.detectChanges();
    expect(element.querySelector('app-user-grid')).not.toBeNull();
    expect(element.querySelector('app-user-attribute-categories')).toBeNull();
  });

  it('keeps both tabs while the directory has no observation (R1)', () => {
    setup({ sync: ready({ status: 'never', observedAt: null }) });
    const fixture = render();
    const element = fixture.nativeElement as HTMLElement;
    expect(viewTabs(fixture).map((tab) => tab.textContent?.trim())).toEqual([
      'Users',
      'Custom attributes',
    ]);
    expect(text(fixture)).toContain('No user directory yet');
    viewTabs(fixture)[1].click();
    fixture.detectChanges();
    expect(
      element.querySelector('app-user-attribute-categories'),
    ).not.toBeNull();
  });

  it('keeps both tabs when the directory status read failed (R1)', () => {
    setup({ sync: null, statusError: 'User directory status is unavailable.' });
    const fixture = render();
    const element = fixture.nativeElement as HTMLElement;
    expect(viewTabs(fixture).map((tab) => tab.textContent?.trim())).toEqual([
      'Users',
      'Custom attributes',
    ]);
    viewTabs(fixture)[1].click();
    fixture.detectChanges();
    expect(
      element.querySelector('app-user-attribute-categories'),
    ).not.toBeNull();
  });

  it('says no user matches the filters and clears them', () => {
    const store = setup({
      sync: ready(),
      predicates: [{ field: 'fullName', operator: 'contains', value: 'zz' }],
      page: { matching: 0, total: 450, observedAt: null },
    });
    const fixture = render();
    expect(text(fixture)).toContain('No users match these filters');
    button(fixture, 'Clear filters')?.click();
    expect(store.clearFilters).toHaveBeenCalled();
  });

  it('shows the empty result of a filter that matches no row (R6)', () => {
    // An empty BOOLEAN set filter has no chip and no query. The grid shows no row.
    const store = setup({
      sync: ready(),
      page: { matching: 0, total: 450, observedAt: null },
      emptyFilter: true,
    });
    const fixture = render();
    expect(text(fixture)).toContain('No users match these filters');
    const clear = button(fixture, 'Clear filters') as HTMLButtonElement;
    expect(clear.disabled).toBe(false);
    clear.click();
    expect(store.clearFilters).toHaveBeenCalled();
  });

  it('keeps the empty filter recovery apart from an empty directory (R6)', () => {
    setup({
      sync: ready(),
      page: { matching: 0, total: 0, observedAt: null },
      emptyFilter: true,
    });
    const fixture = render();
    expect(text(fixture)).not.toContain('No users in this directory');
    expect(text(fixture)).toContain('No users match these filters');
  });

  it('says the directory holds no users', () => {
    setup({ sync: ready(), page: { matching: 0, total: 0, observedAt: null } });
    const fixture = render();
    expect(text(fixture)).toContain('No users in this directory');
  });

  it('shows the whole-domain empty directory text and Google sentence (S1-F4 guard)', () => {
    setup({
      sync: ready(),
      fullSync: true,
      page: { matching: 0, total: 0, observedAt: null },
    });
    const fixture = render();
    const message = messageBlock(fixture);
    expect(message.querySelector('h2')?.textContent?.trim()).toBe(
      'No users in this directory',
    );
    expect(message.querySelector('p')?.textContent?.trim()).toBe(
      'Google Workspace returned no users for this customer.',
    );
  });

  it('shows the whole-domain no-match text (S1-F4 guard)', () => {
    setup({
      sync: ready(),
      fullSync: true,
      predicates: [{ field: 'fullName', operator: 'contains', value: 'zz' }],
      page: { matching: 0, total: 450, observedAt: null },
    });
    const fixture = render();
    const message = messageBlock(fixture);
    expect(message.querySelector('h2')?.textContent?.trim()).toBe(
      'No users match these filters',
    );
    expect(message.querySelector('p')?.textContent?.trim()).toBe(
      'Check the name or email, or clear the current filters.',
    );
  });

  it('names the assigned organization units in a limited person empty directory (S1-F4)', () => {
    setup({
      sync: ready(),
      fullSync: false,
      page: { matching: 0, total: 0, observedAt: null },
    });
    const fixture = render();
    const message = messageBlock(fixture);
    expect(message.querySelector('h2')?.textContent?.trim()).toBe(
      'No users in your assigned organization units.',
    );
    expect(message.querySelector('p')).toBeNull();
  });

  it('names the assigned organization units when a limited person has no match (S1-F4)', () => {
    setup({
      sync: ready(),
      fullSync: false,
      predicates: [{ field: 'fullName', operator: 'contains', value: 'zz' }],
      page: { matching: 0, total: 450, observedAt: null },
    });
    const fixture = render();
    const message = messageBlock(fixture);
    expect(message.querySelector('h2')?.textContent?.trim()).toBe(
      'No matching users in your assigned organization units.',
    );
    expect(message.querySelector('p')?.textContent?.trim()).toBe(
      'Check the name or email, or clear the current filters.',
    );
    expect(button(fixture, 'Clear filters')).toBeDefined();
  });

  it('shows one chip for each filter and removes it', () => {
    const store = setup({
      sync: ready(),
      predicates: [{ field: 'status', operator: 'is', values: ['active'] }],
      page: { matching: 12, total: 450, observedAt: null },
    });
    const fixture = render();
    expect(text(fixture)).toContain('Status · Active');
    const remove = (fixture.nativeElement as HTMLElement).querySelector(
      '.chip-remove',
    ) as HTMLButtonElement;
    remove.click();
    expect(store.setPredicates).toHaveBeenCalledWith([]);
  });

  it('names the Admin role chip and its remove button', () => {
    setup({
      sync: ready(),
      predicates: [
        { field: 'adminRole', operator: 'is', values: ['super', 'delegated'] },
      ],
      page: { matching: 9, total: 6240, observedAt: null },
    });
    const fixture = render();
    const chips = (fixture.nativeElement as HTMLElement).querySelectorAll(
      '.chip-body',
    );
    expect(chips).toHaveLength(1);
    expect(chips[0].textContent?.trim()).toBe(
      'Admin role · Super admin, Delegated admin',
    );
    const remove = (fixture.nativeElement as HTMLElement).querySelector(
      '.chip-remove',
    );
    expect(remove?.getAttribute('aria-label')).toBe(
      'Remove filter Admin role · Super admin, Delegated admin',
    );
  });

  it('announces a stale directory with the stale user count', () => {
    setup({
      sync: ready(),
      page: { matching: 12, total: 450, observedAt: null },
      freshness: { stale: 2, refreshing: false },
    });
    const fixture = render();
    const id = (fixture.nativeElement as HTMLElement).querySelector(
      '#users-stale-title',
    );
    expect(id?.textContent).toContain('Directory observation is stale');
    expect(text(fixture)).toContain('2 of 12 users');
  });

  it('reports an offline Campus Commander and keeps the cached directory', () => {
    setup({
      sync: ready(),
      offline: true,
      page: { matching: 12, total: 450, observedAt: null },
    });
    const fixture = render();
    expect(text(fixture)).toContain('Cannot reach Campus Commander');
    expect(text(fixture)).toContain('Cached directory remains visible.');
  });

  it('returns focus to Add a filter when the editor closes with Escape (UI-09)', async () => {
    setup({
      sync: ready(),
      page: { matching: 12, total: 450, observedAt: null },
    });
    const fixture = render();
    const add = button(fixture, 'Add a filter') as HTMLButtonElement;
    add.click();
    fixture.detectChanges();
    const input = (fixture.nativeElement as HTMLElement).querySelector(
      'input[role="combobox"]',
    ) as HTMLInputElement;
    expect(document.activeElement).toBe(input);
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
    fixture.detectChanges();
    await fixture.whenStable();
    const trigger = (fixture.nativeElement as HTMLElement).querySelector(
      'button.add-filter',
    );
    expect(document.activeElement).toBe(trigger);
  });

  it('offers a retry when the status read fails (R11)', () => {
    const store = setup({
      sync: null,
      syncLoaded: false,
      statusError: 'User directory status is unavailable.',
      statusRetryable: true,
    });
    const fixture = render();
    expect(text(fixture)).toContain('User directory status is unavailable.');
    // The failed read is not still shown as a loading page.
    expect(text(fixture)).not.toContain('Loading users…');
    (button(fixture, 'Retry') as HTMLButtonElement).click();
    expect(store.init).toHaveBeenCalled();
  });

  it('names a denied status read without a retry that cannot help', () => {
    setup({
      sync: null,
      syncLoaded: false,
      statusError:
        'You do not have permission to read users for this customer.',
    });
    const fixture = render();
    expect(text(fixture)).toContain(
      'You do not have permission to read users for this customer.',
    );
    expect(button(fixture, 'Retry')).toBeUndefined();
  });

  it('keeps the cached grid when a later status read fails (R11)', () => {
    setup({
      sync: ready(),
      statusError: 'User directory status is unavailable.',
      statusRetryable: true,
      page: { matching: 12, total: 450, observedAt: null },
    });
    const fixture = render();
    const element = fixture.nativeElement as HTMLElement;
    expect(element.querySelector('app-user-grid')).not.toBeNull();
    expect(text(fixture)).toContain('User directory status is unavailable.');
  });

  it('opens Bulk Actions with no selection and disables every entry (S5-F2)', () => {
    setup({
      sync: ready(),
      page: { matching: 25, total: 25, observedAt: null },
      actions: ['users:read', 'users:write', 'users:bulk-actions'],
    });
    const fixture = render();
    const bulk = button(fixture, 'Bulk Actions') as HTMLButtonElement;
    expect(bulk).toBeTruthy();
    expect(bulk.disabled).toBe(false);
    bulk.click();
    fixture.detectChanges();
    const entries = [
      ...document.querySelectorAll<HTMLButtonElement>(
        '.mat-mdc-menu-panel [mat-menu-item]',
      ),
    ];
    expect(entries.map((entry) => entry.textContent?.trim())).toEqual([
      'Set attributes',
      'Suspend',
      'Reactivate',
      'Move to OU',
      'Sign out',
      'Require password change',
      'ExportRequires User Export',
      'ReportsRequires User Export',
      'Import',
    ]);
    for (const entry of entries.slice(0, 8)) expect(entry.disabled).toBe(true);
    expect(entries[8].disabled).toBe(false);
    expect(
      document.querySelectorAll('.mat-mdc-menu-panel .user-menu-support')
        .length,
    ).toBe(2);
  });

  it('enables Bulk Actions with a selection and drops the hint (K27)', () => {
    setup({
      sync: ready(),
      page: { matching: 25, total: 25, observedAt: null },
      actions: ['users:read', 'users:write', 'users:bulk-actions'],
      selectedCount: 25,
    });
    const fixture = render();
    const bulk = button(fixture, 'Bulk Actions') as HTMLButtonElement;
    expect(bulk.disabled).toBe(false);
    expect(bulk.getAttribute('aria-describedby')).toBeNull();
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('#bulk-note'),
    ).toBeNull();
  });

  it('hides Bulk Actions without users:bulk-actions (B section 11)', () => {
    setup({
      sync: ready(),
      page: { matching: 25, total: 25, observedAt: null },
      actions: ['users:read', 'users:write'],
      selectedCount: 25,
    });
    const fixture = render();
    expect(button(fixture, 'Bulk Actions')).toBeUndefined();
    expect(text(fixture)).not.toContain('Set attributes');
  });

  it('shows two disabled entries for Read and Bulk Actions alone (S5-F2)', () => {
    setup({
      sync: ready(),
      page: { matching: 25, total: 25, observedAt: null },
      actions: ['users:read', 'users:bulk-actions'],
      selectedCount: 25,
    });
    const fixture = render();
    const bulk = button(fixture, 'Bulk Actions') as HTMLButtonElement;
    expect(bulk.disabled).toBe(false);
    bulk.click();
    fixture.detectChanges();
    const entries = [
      ...document.querySelectorAll<HTMLButtonElement>(
        '.mat-mdc-menu-panel [mat-menu-item]',
      ),
    ];
    expect(entries).toHaveLength(3);
    expect(entries.map((entry) => entry.disabled)).toEqual([true, true, true]);
    expect(
      [
        ...document.querySelectorAll('.mat-mdc-menu-panel .user-menu-label'),
      ].map((label) => label.textContent?.trim()),
    ).toEqual(['Export', 'Reports', 'Import']);
    expect(
      [
        ...document.querySelectorAll('.mat-mdc-menu-panel .user-menu-support'),
      ].map((label) => label.textContent?.trim()),
    ).toEqual([
      'Requires User Export',
      'Requires User Export',
      'Requires User Write',
    ]);
    for (const entry of entries) {
      const reason = entry.getAttribute('aria-describedby');
      expect(reason).toBeTruthy();
      expect(
        document.getElementById(reason!)?.textContent?.trim(),
      ).toBeTruthy();
    }
    expect(
      [
        ...document.querySelectorAll('.mat-mdc-menu-panel .user-menu-label'),
      ].map((label) => label.textContent?.trim()),
    ).toEqual(['Export', 'Reports', 'Import']);
    expect(text(fixture)).not.toContain('Reset password');
  });

  it('lets an exporter without User Write open both entries and no write action (S5-F2)', () => {
    setup({
      sync: ready(),
      page: { matching: 25, total: 25, observedAt: null },
      actions: ['users:read', 'users:bulk-actions', 'users:export'],
      selectedCount: 25,
    });
    const fixture = render();
    const bulk = button(fixture, 'Bulk Actions') as HTMLButtonElement;
    expect(bulk.disabled).toBe(false);
    bulk.click();
    fixture.detectChanges();
    const entries = [
      ...document.querySelectorAll<HTMLButtonElement>(
        '.mat-mdc-menu-panel [mat-menu-item]',
      ),
    ];
    expect(entries.map((entry) => entry.textContent?.trim())).toEqual([
      'Export',
      'Reports',
      'ImportRequires User Write',
    ]);
    expect(entries.map((entry) => entry.disabled)).toEqual([
      false,
      false,
      true,
    ]);
    expect(text(fixture)).not.toContain('Set attributes');
  });

  it('shows Bulk Actions with coverage of Read and Bulk Actions and no grant (S2-F2, S5-F2)', () => {
    setup({
      sync: ready(),
      page: { matching: 25, total: 25, observedAt: null },
      grants: ['connection:diagnose'],
      coverage: ['users:read', 'users:write', 'users:bulk-actions'],
      selectedCount: 25,
    });
    const fixture = render();
    const bulk = button(fixture, 'Bulk Actions') as HTMLButtonElement;
    expect(bulk).toBeTruthy();
    expect(bulk.disabled).toBe(false);
  });

  it.each([
    ['users:read', ['users:write', 'users:bulk-actions']],
    ['users:bulk-actions', ['users:read', 'users:write']],
  ] as const)(
    'hides Bulk Actions without coverage of %s (S5-F2)',
    (missing, rest) => {
      setup({
        sync: ready(),
        page: { matching: 25, total: 25, observedAt: null },
        grants: ['users:read', 'users:write', 'users:bulk-actions'],
        coverage: [...rest],
        selectedCount: 25,
      });
      const fixture = render();
      expect(button(fixture, 'Bulk Actions')).toBeUndefined();
      expect(text(fixture)).not.toContain('Set attributes');
    },
  );

  it('keeps Bulk Actions without write coverage and omits the six write entries (S5-F2)', () => {
    setup({
      sync: ready(),
      page: { matching: 25, total: 25, observedAt: null },
      grants: ['users:read', 'users:write', 'users:bulk-actions'],
      coverage: ['users:read', 'users:bulk-actions'],
      selectedCount: 25,
    });
    const fixture = render();
    const bulk = button(fixture, 'Bulk Actions') as HTMLButtonElement;
    expect(bulk).toBeTruthy();
    expect(bulk.disabled).toBe(false);
    bulk.click();
    fixture.detectChanges();
    const entries = [
      ...document.querySelectorAll<HTMLButtonElement>(
        '.mat-mdc-menu-panel [mat-menu-item]',
      ),
    ];
    expect(entries.map((entry) => entry.textContent?.trim())).toEqual([
      'ExportRequires User Export',
      'ReportsRequires User Export',
      'ImportRequires User Write',
    ]);
    expect(text(fixture)).not.toContain('Set attributes');
  });
});

const previewId = '11111111-1111-4111-8111-111111111111';
const secondPreviewId = '33333333-3333-4333-8333-333333333333';
const manifestDigest = 'a'.repeat(64);

function previewAnswer(extra: Record<string, unknown> = {}) {
  return {
    previewId,
    source: 'edit-list',
    changes: null,
    attributeChanges: 1,
    selected: 1,
    eligible: 1,
    unchanged: 0,
    conflicts: 0,
    excluded: 0,
    oldestObservedAt: '2026-11-16T12:00:00.000Z',
    stale: false,
    preparedAt: '2026-11-16T12:00:00.000Z',
    expiresAt: '2026-11-16T12:10:00.000Z',
    manifestDigest,
    ...extra,
  };
}

const receiptAnswer = {
  jobId: '22222222-2222-4222-8222-222222222222',
  displayId: 'UAT-014',
  status: 'accepted',
  userCount: 1,
  changeCount: 1,
};

/** The routes of one save. The first match answers. */
function routes(
  table: Record<string, () => Response | Promise<Response>>,
): ReturnType<typeof vi.fn> {
  return vi.fn((path: string) => {
    const route = Object.keys(table)
      .sort((left, right) => right.length - left.length)
      .find((candidate) => path.startsWith(candidate));
    return Promise.resolve(
      route
        ? table[route]!()
        : Response.json({ code: 'not-found' }, { status: 404 }),
    );
  });
}

function attributeField(
  overrides: Partial<UserAttributeField> = {},
): UserAttributeField {
  return {
    fieldId: 'Student.grade_level',
    fieldName: 'grade_level',
    displayName: 'Grade level',
    fieldType: 'INT64',
    multiValued: false,
    indexed: true,
    readAccessType: 'ADMINS_AND_SELF',
    numericIndexingSpec: { minValue: 0, maxValue: 12 },
    holders: 0,
    ...overrides,
  };
}

function attributeColumn(
  overrides: Partial<UserAttributeColumn> = {},
): UserAttributeColumn {
  const attribute = attributeField(overrides.field);
  return {
    id: `attr:Student.${attribute.fieldName}`,
    schemaName: 'Student',
    fieldName: attribute.fieldName,
    schemaDisplayName: 'Student information',
    field: attribute,
    label: attribute.displayName,
    ...overrides,
  };
}

function userRow(extra: Partial<UserRow> = {}): UserRow {
  return {
    userId: '1100000000000000001',
    primaryEmail: 'amara.okafor@example.org',
    orgUnitPath: '/Students/High School',
    givenName: 'Amara',
    familyName: 'Okafor',
    fullName: 'Amara Okafor',
    suspended: false,
    suspensionReason: null,
    archived: false,
    lastLoginTime: null,
    creationTime: '2026-09-01T00:00:00.000Z',
    twoStepEnrolled: true,
    isAdmin: false,
    isDelegatedAdmin: false,
    department: null,
    title: null,
    aliases: [],
    customSchemas: { Student: { grade_level: 9 } },
    lastEntitySync: '2026-11-16T12:00:00.000Z',
    stale: false,
    recordVersion: 1,
    ...extra,
  };
}

/** Seed two pending cells of the grid draft. */
function stageTwo(draft: UserAttributeGridDraft) {
  const column = attributeColumn();
  draft.stageText(userRow(), column, '11');
  draft.stageText(
    userRow({
      userId: '1100000000000000002',
      fullName: 'Aaron Whitfield',
      primaryEmail: 'aaron.whitfield@example.org',
      customSchemas: { Student: { grade_level: 7 } },
    }),
    column,
    '10',
  );
}

async function settle(fixture: ReturnType<typeof render>): Promise<void> {
  for (let index = 0; index < 30; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    fixture.detectChanges();
  }
}

/** Let the job of one hidden receipt answer at once, without its one-second poll. */
function jobSettles(status = 'completed') {
  const flow = TestBed.inject(UserAttributeEditFlow);
  return vi
    .spyOn(flow, 'waitForJob')
    .mockResolvedValue({ ok: true, value: { status } as never });
}

describe('the account actions of Bulk Actions (S4 state 01)', () => {
  const principal = 'local-test-principal';
  const storageKey = `${ACCOUNT_CONFIRMATION_PREFIX}${principal}`;
  const operator = {
    sync: ready(),
    page: { matching: 25, total: 25, observedAt: null },
    actions: ['users:read', 'users:write', 'users:bulk-actions'],
    selectedCount: 25,
  };
  /** The record that an account confirm leaves in the tab. */
  const record = (displayId: string | null) =>
    JSON.stringify({
      preview: {
        previewId,
        source: 'selection',
        action: 'suspend',
        destination: null,
        preparedAt: '2026-11-16T12:00:00.000Z',
        expiresAt: '2026-11-16T12:15:00.000Z',
        digest: manifestDigest,
        selected: 25,
        proposed: 20,
        excluded: 5,
        outside: 2,
        googleAdministrators: 1,
      },
      typedPhrase: 'SUSPEND',
      displayId,
    });
  const dialog = (fixture: ReturnType<typeof render>) =>
    fixture.debugElement.query(By.directive(AccountDialogStub))
      ?.componentInstance as AccountDialogStub | undefined;
  const items = () =>
    [
      ...document.querySelectorAll<HTMLButtonElement>(
        '.mat-mdc-menu-panel [mat-menu-item]',
      ),
    ].map((item) => ({ item, label: item.textContent?.trim() }));
  /** Open Bulk Actions and choose one entry. */
  const choose = async (fixture: ReturnType<typeof render>, label: string) => {
    button(fixture, 'Bulk Actions')!.click();
    fixture.detectChanges();
    items()
      .find((entry) => entry.label === label)!
      .item.click();
    await settle(fixture);
  };

  beforeEach(() => sessionStorage.clear());
  afterEach(() => {
    vi.restoreAllMocks();
    sessionStorage.clear();
  });

  it('holds the six entries in the approved order, then Export, Reports and Import (S5-F2)', () => {
    setup(operator);
    const fixture = render();
    button(fixture, 'Bulk Actions')!.click();
    fixture.detectChanges();
    const entries = items();
    expect(entries.map(({ label }) => label)).toEqual([
      'Set attributes',
      'Suspend',
      'Reactivate',
      'Move to OU',
      'Sign out',
      'Require password change',
      'ExportRequires User Export',
      'ReportsRequires User Export',
      'Import',
    ]);
    expect(entries.slice(0, 6).map(({ item }) => item.disabled)).toEqual([
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
    expect(entries.slice(6).map(({ item }) => item.disabled)).toEqual([
      true,
      true,
      false,
    ]);
    void fixture;
  });

  it.each([
    ['Suspend', 'suspend'],
    ['Reactivate', 'reactivate'],
    ['Move to OU', 'move-org-unit'],
    ['Sign out', 'sign-out'],
    ['Require password change', 'require-password-change'],
  ])('opens the dialog of %s for the selection', async (label, action) => {
    const store = setup(operator);
    const fixture = render();
    expect(dialog(fixture)).toBeUndefined();
    await choose(fixture, label);
    expect(dialog(fixture)?.action()).toBe(action);
    expect(dialog(fixture)?.selection()).toEqual({
      gridId: 'users',
      tabId: store.selectionTab,
    });
    expect(dialog(fixture)?.selected()).toBe(25);

    dialog(fixture)!.closed.emit();
    await settle(fixture);
    expect(dialog(fixture)).toBeUndefined();
    expect(document.activeElement).toBe(button(fixture, 'Bulk Actions'));
  });

  it('opens Bulk Actions for an empty selection with every entry disabled (S5-F2)', () => {
    setup({ ...operator, selectedCount: 0 });
    const fixture = render();
    const bulk = button(fixture, 'Bulk Actions') as HTMLButtonElement;
    expect(bulk.disabled).toBe(false);
    bulk.click();
    fixture.detectChanges();
    const entries = items();
    expect(entries).toHaveLength(9);
    for (const entry of entries.slice(0, 8))
      expect(entry.item.disabled).toBe(true);
    expect(entries[8].label).toBe('Import');
    expect(entries[8].item.disabled).toBe(false);
    expect(
      document.querySelectorAll('.mat-mdc-menu-panel .user-menu-support')
        .length,
    ).toBe(2);
  });

  it('opens Export and Reports and disables Import without users:write (S5-F2)', () => {
    setup({
      ...operator,
      actions: ['users:read', 'users:bulk-actions'],
    });
    const fixture = render();
    const bulk = button(fixture, 'Bulk Actions') as HTMLButtonElement;
    expect(bulk).toBeTruthy();
    expect(bulk.disabled).toBe(false);
    bulk.click();
    fixture.detectChanges();
    expect(items().map(({ label }) => label)).toEqual([
      'ExportRequires User Export',
      'ReportsRequires User Export',
      'ImportRequires User Write',
    ]);
    expect(items().every(({ item }) => item.disabled)).toBe(true);
  });

  it('offers no Bulk Actions without users:bulk-actions', () => {
    setup({
      ...operator,
      actions: operator.actions.filter(
        (action) => action !== 'users:bulk-actions',
      ),
    });
    const fixture = render();
    expect(button(fixture, 'Bulk Actions')).toBeUndefined();
    expect(items()).toEqual([]);
  });

  it('reads the rows on screen after the job, also after Close', async () => {
    const store = setup(operator);
    const fixture = render();
    let end: () => void = () => undefined;
    const follow = vi
      .spyOn(TestBed.inject(UserAttributeEditFlow), 'waitForJob')
      .mockReturnValue(
        new Promise((resolve) => {
          end = () =>
            resolve({ ok: true, value: { status: 'needs-review' } as never });
        }),
      );
    await choose(fixture, 'Suspend');
    dialog(fixture)!.accepted.emit('UAC-001');
    dialog(fixture)!.closed.emit();
    await settle(fixture);
    expect(follow).toHaveBeenCalledOnce();
    expect(follow.mock.calls[0].slice(0, 3)).toEqual(['UAC-001', 600, 1000]);
    expect(store.refreshHeldRowsOnScreen).not.toHaveBeenCalled();

    end();
    await settle(fixture);
    expect(store.refreshHeldRowsOnScreen).toHaveBeenCalledOnce();
    // The selection stays.
    expect(store.selection.applyOps).not.toHaveBeenCalled();
    expect(button(fixture, 'Bulk Actions')?.disabled).toBe(false);
  });

  it('follows a job that a reload left behind, then releases its record', async () => {
    sessionStorage.setItem(storageKey, record('UAC-001'));
    const store = setup(operator);
    const follow = jobSettles();
    const fixture = render();
    await settle(fixture);
    expect(follow).toHaveBeenCalledOnce();
    expect(follow.mock.calls[0][0]).toBe('UAC-001');
    expect(store.refreshHeldRowsOnScreen).toHaveBeenCalledOnce();
    expect(sessionStorage.getItem(storageKey)).toBeNull();
  });

  it('follows the job for its own person alone', async () => {
    sessionStorage.setItem(storageKey, record('UAC-001'));
    const store = setup(operator);
    let end: () => void = () => undefined;
    const follow = vi
      .spyOn(TestBed.inject(UserAttributeEditFlow), 'waitForJob')
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            end = () =>
              resolve({ ok: true, value: { status: 'completed' } as never });
          }),
      );
    const fixture = render();
    await settle(fixture);
    expect(follow).toHaveBeenCalledOnce();
    const cancelled = follow.mock.calls[0][3]!;
    const { identity } = store.session()!;
    // The same person with a new access still follows the job.
    store.session.set({ identity: { ...identity, permissionVersion: 2 } });
    expect(cancelled()).toBe(false);

    store.session.set({ identity: { ...identity, id: 'other-principal' } });
    expect(cancelled()).toBe(true);
    end();
    await settle(fixture);
    expect(store.refreshHeldRowsOnScreen).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(storageKey)).not.toBeNull();

    store.session.set({ identity });
    await settle(fixture);
    expect(follow).toHaveBeenCalledTimes(2);
    end();
    await settle(fixture);
    expect(store.refreshHeldRowsOnScreen).toHaveBeenCalledOnce();
    expect(sessionStorage.getItem(storageKey)).toBeNull();
  });

  it('focuses the page heading when Bulk Actions is gone after Close', async () => {
    const store = setup(operator);
    const fixture = render();
    await choose(fixture, 'Suspend');
    // The store starts again for another person, so the toolbar is gone.
    store.sync.set(null);
    store.syncLoaded.set(false);
    dialog(fixture)!.closed.emit();
    await settle(fixture);
    expect(button(fixture, 'Bulk Actions')).toBeUndefined();
    expect(document.activeElement?.tagName).toBe('H1');
    expect(document.activeElement?.textContent).toBe('Users');
  });

  it('focuses Bulk Actions when the selection is empty after Close (S5-F2)', async () => {
    const store = setup(operator);
    const fixture = render();
    await choose(fixture, 'Suspend');
    store.selectedCount.set(0);
    dialog(fixture)!.closed.emit();
    await settle(fixture);
    const bulk = button(fixture, 'Bulk Actions') as HTMLButtonElement;
    expect(bulk.disabled).toBe(false);
    expect(document.activeElement).toBe(bulk);
  });

  it('leaves an unclear confirm to the next account action', async () => {
    sessionStorage.setItem(storageKey, record(null));
    const request = vi.fn();
    setup({ ...operator, request });
    const follow = jobSettles();
    const fixture = render();
    await settle(fixture);
    expect(follow).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(TestBed.inject(UserAccountConfirmationStore).pending()?.phase).toBe(
      'unclear',
    );
  });
});

/** Flush pending promises without touching a fixture that navigation destroyed. */
async function flush(): Promise<void> {
  for (let index = 0; index < 20; index += 1)
    await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('the in-grid attribute draft (design K26)', () => {
  beforeEach(() => sessionStorage.clear());

  function page(options: Parameters<typeof setup>[0]) {
    const store = setup({ ...options, actions: ['users:read', 'users:write'] });
    const draft = TestBed.inject(UserAttributeGridDraft);
    return { store, draft, session: store.session };
  }

  it('shows the ruling 14 count line and its three actions', () => {
    const { draft } = page({ sync: ready() });
    stageTwo(draft);
    const fixture = render();
    const element = fixture.nativeElement as HTMLElement;
    expect(element.querySelector('.draft-count')?.textContent?.trim()).toBe(
      '2 pending changes · 2 users',
    );
    expect(button(fixture, 'Show pending changes')).toBeDefined();
    expect(button(fixture, 'Revert all changes')).toBeDefined();
    expect(button(fixture, 'Save changes')).toBeDefined();
  });

  it('keeps Save changes disabled while a conflict cell waits', () => {
    const { draft } = page({ sync: ready() });
    const column = attributeColumn();
    stageTwo(draft);
    draft.markConflict('1100000000000000001', column.id, 10);
    const fixture = render();
    const save = button(fixture, 'Save changes') as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(text(fixture)).toContain('changed in Google');
  });

  it('marks a single-change conflict and keeps Save changes disabled (acceptance 3)', async () => {
    const request = routes({
      '/api/users/attribute-previews': () =>
        Response.json(
          previewAnswer({
            attributeChanges: 0,
            selected: 1,
            eligible: 0,
            unchanged: 0,
            conflicts: 1,
            excluded: 0,
          }),
        ),
      [`/api/users/attribute-previews/${previewId}/targets`]: () =>
        Response.json({
          targets: [
            {
              userId: '1100000000000000001',
              userName: 'Amara Okafor',
              primaryEmail: 'amara.okafor@example.org',
              attribute: 'attr:Student.grade_level',
              currentValue: 10,
              newValue: [11],
              disposition: 'conflict',
              observedAt: '2026-11-16T12:00:00.000Z',
            },
          ],
          nextCursor: null,
        }),
    });
    const { draft } = page({ sync: ready(), request });
    const column = attributeColumn();
    draft.stageText(userRow(), column, '11');
    const fixture = render();
    button(fixture, 'Save changes')!.click();
    await settle(fixture);
    // The frozen row marks the one cell, and no confirmation was sent.
    expect(draft.entryFor('1100000000000000001', column.id)?.state).toBe(
      'conflict',
    );
    expect(button(fixture, 'Save changes')!.disabled).toBe(true);
    expect(fixture.nativeElement.querySelector('.dialog-stub')).toBeNull();
    expect(
      request.mock.calls.filter(([path]) => String(path).endsWith('/confirm')),
    ).toHaveLength(0);
  });

  it('shows no bar and no editors without users:write', () => {
    const store = setup({
      sync: ready(),
      actions: ['users:read'],
    });
    const draft = TestBed.inject(UserAttributeGridDraft);
    stageTwo(draft);
    const fixture = render();
    // A restored draft stays visible, and only Revert all clears it.
    expect(text(fixture)).toContain('2 pending changes · 2 users');
    const save = button(fixture, 'Save changes') as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(store).toBeDefined();
  });

  it('enables cell editing with coverage of users:write and no grant (S2-F2)', () => {
    setup({
      sync: ready(),
      grants: ['connection:diagnose'],
      coverage: ['users:write'],
      page: { matching: 20, total: 20, observedAt: null },
    });
    const fixture = render();
    const page = fixture.componentInstance as unknown as {
      editable: () => boolean;
    };
    expect(page.editable()).toBe(true);
  });

  it('keeps cell editing read-only without coverage of users:write with its grant, and when offline (S2-F2)', () => {
    setup({
      sync: ready(),
      grants: ['users:write'],
      coverage: [],
      page: { matching: 20, total: 20, observedAt: null },
    });
    const offline = render();
    expect(
      (
        offline.componentInstance as unknown as {
          editable: () => boolean;
        }
      ).editable(),
    ).toBe(false);
    TestBed.resetTestingModule();
    setup({
      sync: ready(),
      grants: ['connection:diagnose'],
      coverage: ['users:write'],
      offline: true,
      page: { matching: 20, total: 20, observedAt: null },
    });
    const fixture = render();
    expect(
      (
        fixture.componentInstance as unknown as {
          editable: () => boolean;
        }
      ).editable(),
    ).toBe(false);
  });

  it('saves one pending change in one step', async () => {
    const request = routes({
      '/api/users/attribute-previews': () => Response.json(previewAnswer()),
      [`/api/users/attribute-previews/${previewId}/confirm`]: () =>
        Response.json(receiptAnswer),
    });
    const { draft, store } = page({ sync: ready(), request });
    const job = jobSettles();
    draft.stageText(userRow(), attributeColumn(), '11');
    const fixture = render();
    const save = button(fixture, 'Save changes') as HTMLButtonElement;
    expect({ disabled: save.disabled, text: save.textContent?.trim() }).toEqual(
      {
        disabled: false,
        text: 'Save changes',
      },
    );
    save.click();
    await settle(fixture);
    expect(job).toHaveBeenCalled();
    expect(draft.entries()).toEqual([]);
    expect(store.refreshHeldRows).toHaveBeenCalledWith(['1100000000000000001']);
    // One change confirms without the Set attributes dialog.
    expect(fixture.nativeElement.querySelector('.dialog-stub')).toBeNull();
  });

  it('opens the Set attributes dialog at Review for two changes', async () => {
    const request = routes({
      '/api/users/attribute-previews': () =>
        Response.json(
          previewAnswer({
            attributeChanges: 2,
            selected: 2,
            eligible: 2,
          }),
        ),
      [`/api/users/attribute-previews/${previewId}/targets`]: () =>
        Response.json({
          targets: [],
          nextCursor: null,
        }),
    });
    const { draft } = page({ sync: ready(), request });
    stageTwo(draft);
    const fixture = render();
    button(fixture, 'Save changes')!.click();
    await settle(fixture);
    const dialog = fixture.nativeElement.querySelector('.dialog-stub');
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain(previewId);
    // The draft stays until the dialog confirms the job.
    expect(draft.counts().changes).toBe(2);
  });

  it('keeps the draft when the preview answers 413', async () => {
    const request = routes({
      '/api/users/attribute-previews': () =>
        Response.json({ code: 'payload-too-large' }, { status: 413 }),
    });
    const { draft } = page({ sync: ready(), request });
    stageTwo(draft);
    const fixture = render();
    button(fixture, 'Save changes')!.click();
    await settle(fixture);
    expect(draft.counts().changes).toBe(2);
    expect(
      fixture.nativeElement.querySelector('.draft-line')?.textContent,
    ).toContain('The request exceeds the size limit.');
  });

  it('names the Google values when the preview finds nothing to update (W1)', async () => {
    const request = routes({
      '/api/users/attribute-previews': () =>
        Response.json({ reason: 'nothing-to-update' }, { status: 422 }),
    });
    const { draft } = page({ sync: ready(), request });
    draft.stageText(userRow(), attributeColumn(), '11');
    const fixture = render();
    button(fixture, 'Save changes')!.click();
    await settle(fixture);
    expect(draft.counts().changes).toBe(1);
    expect(
      fixture.nativeElement.querySelector('.draft-line')?.textContent,
    ).toContain('No change needed. Google already holds these values.');
  });

  it('names the users when a Google read fails without a cause (W2)', async () => {
    const request = routes({
      '/api/users/attribute-previews': () =>
        Response.json({ reason: 'user-read-failed' }, { status: 503 }),
    });
    const { draft } = page({ sync: ready(), request });
    draft.stageText(userRow(), attributeColumn(), '11');
    const fixture = render();
    button(fixture, 'Save changes')!.click();
    await settle(fixture);
    expect(draft.counts().changes).toBe(1);
    expect(
      fixture.nativeElement.querySelector('.draft-line')?.textContent,
    ).toContain(
      'Campus Commander could not read the users from Google. Your changes are still here.',
    );
  });

  it('asks for Retry when the preview is unreadable (W3)', async () => {
    const request = routes({
      '/api/users/attribute-previews': () =>
        Response.json(
          previewAnswer({
            attributeChanges: 2,
            selected: 2,
            eligible: 2,
          }),
        ),
      [`/api/users/attribute-previews/${previewId}/targets`]: () =>
        Response.json({ reason: 'unavailable' }, { status: 404 }),
    });
    const { draft } = page({ sync: ready(), request });
    stageTwo(draft);
    const fixture = render();
    button(fixture, 'Save changes')!.click();
    await settle(fixture);
    expect(draft.counts().changes).toBe(2);
    expect(
      fixture.nativeElement.querySelector('.draft-line')?.textContent,
    ).toContain('Campus Commander could not read the preview. Select Retry.');
  });

  it('shows the offline sentence when the save never reaches the server (W4)', async () => {
    const request = vi.fn((path: string) =>
      path === '/api/users/attribute-previews'
        ? Promise.reject(new Error('offline'))
        : Promise.resolve(Response.json({}, { status: 404 })),
    );
    const { draft } = page({ sync: ready(), request });
    draft.stageText(userRow(), attributeColumn(), '11');
    const fixture = render();
    button(fixture, 'Save changes')!.click();
    await settle(fixture);
    expect(draft.counts().changes).toBe(1);
    expect(
      fixture.nativeElement.querySelector('.draft-line')?.textContent,
    ).toContain('Cannot reach Campus Commander. Your changes are still here.');
  });

  it('keeps the draft when the confirmation answers 503', async () => {
    const request = routes({
      '/api/users/attribute-previews': () => Response.json(previewAnswer()),
      [`/api/users/attribute-previews/${previewId}/confirm`]: () =>
        Response.json({ reason: 'unavailable' }, { status: 503 }),
    });
    const { draft } = page({ sync: ready(), request });
    draft.stageText(userRow(), attributeColumn(), '11');
    const fixture = render();
    const save = button(fixture, 'Save changes') as HTMLButtonElement;
    expect({ disabled: save.disabled, text: save.textContent?.trim() }).toEqual(
      {
        disabled: false,
        text: 'Save changes',
      },
    );
    save.click();
    await settle(fixture);
    expect(draft.counts().changes).toBe(1);
    expect(fixture.nativeElement.querySelector('.draft-line')).not.toBeNull();
  });

  it('replays the same preview when a confirmation answer is uncertain (R1-B)', async () => {
    const request = routes({
      '/api/users/attribute-previews': () => Response.json(previewAnswer()),
      [`/api/users/attribute-previews/${previewId}/confirm`]: () =>
        Response.json({ reason: 'unavailable' }, { status: 503 }),
    });
    const { draft } = page({ sync: ready(), request });
    draft.stageText(userRow(), attributeColumn(), '11');
    const fixture = render();
    button(fixture, 'Save changes')!.click();
    await settle(fixture);
    // The second Save replays the frozen preview instead of preparing another one.
    button(fixture, 'Save changes')!.click();
    await settle(fixture);
    const paths = request.mock.calls.map(([path]) => path);
    expect(
      paths.filter((path) => path === '/api/users/attribute-previews'),
    ).toHaveLength(1);
    expect(
      paths.filter(
        (path) => path === `/api/users/attribute-previews/${previewId}/confirm`,
      ),
    ).toHaveLength(2);
    expect(draft.counts().changes).toBe(1);
  });

  it('replays a restored confirmation after a page reload (K26)', async () => {
    const principal = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const request = routes({
      [`/api/users/attribute-previews/${previewId}/confirm`]: () =>
        Response.json(receiptAnswer),
    });
    const { draft, store } = page({ sync: ready(), request, principal });
    jobSettles();
    draft.stageText(userRow(), attributeColumn(), '11');
    const scope = `grid:${store.selectionTab}`;
    // A reload keeps the frozen confirmation in this tab. Save resumes it.
    sessionStorage.setItem(
      `${USER_ATTRIBUTE_CONFIRMATION_PREFIX}${principal}.${scope}`,
      JSON.stringify({
        userId: scope,
        submittedBy: principal,
        preview: previewAnswer(),
        attributeNames: ['Grade level'],
        edits: draft.edits(),
        message: '',
        phase: 'confirming',
        displayId: null,
      }),
    );
    const fixture = render();
    button(fixture, 'Save changes')!.click();
    await settle(fixture);
    const paths = request.mock.calls.map(([path]) => path);
    // The replay prepared no second preview and sent the one confirmation.
    expect(paths).not.toContain('/api/users/attribute-previews');
    expect(
      paths.filter(
        (path) => path === `/api/users/attribute-previews/${previewId}/confirm`,
      ),
    ).toHaveLength(1);
    expect(draft.counts().changes).toBe(0);
  });

  /** Save one staged change and hold its confirmation answer for the test. */
  async function heldSave(first: string, second: string) {
    let release: (answer: Response) => void = () => undefined;
    const request = routes({
      '/api/users/attribute-previews': () => Response.json(previewAnswer()),
      [`/api/users/attribute-previews/${previewId}/confirm`]: () =>
        new Promise<Response>((resolve) => (release = resolve)),
    });
    const { draft, store, session } = page({
      sync: ready(),
      request,
      principal: first,
    });
    draft.stageText(userRow(), attributeColumn(), '11');
    const scope = `grid:${store.selectionTab}`;
    const fixture = render();
    button(fixture, 'Save changes')!.click();
    await vi.waitFor(() =>
      expect(
        request.mock.calls.some(([path]) =>
          String(path).endsWith(`/${previewId}/confirm`),
        ),
      ).toBe(true),
    );
    // The page navigates away before the answer arrives, and another person signs in.
    fixture.destroy();
    session.set({
      identity: {
        id: second,
        permissionVersion: 1,
        assetCoverage: [],
        grants: [],
      },
    });
    const confirmations = TestBed.inject(UserAttributeConfirmationStore);
    confirmations.restore();
    return { release, confirmations, scope };
  }

  it('never stores a late uncertain answer under the person who signed in next (K26)', async () => {
    const first = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const second = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const { release, confirmations, scope } = await heldSave(first, second);
    const uncertain = vi.spyOn(confirmations, 'uncertain');
    release(Response.json({ reason: 'unavailable' }, { status: 503 }));
    await vi.waitFor(() => expect(uncertain).toHaveBeenCalled());

    expect(confirmations.pending(scope)).toBeNull();
    expect(
      sessionStorage.getItem(
        `${USER_ATTRIBUTE_CONFIRMATION_PREFIX}${second}.${scope}`,
      ),
    ).toBeNull();
    // A fresh store of the second person restores nothing.
    const fresh = TestBed.runInInjectionContext(
      () => new UserAttributeConfirmationStore(),
    );
    expect(fresh.pending(scope)).toBeNull();
    vi.restoreAllMocks();
  });

  it('never stores a late accepted receipt under the person who signed in next (K26)', async () => {
    const first = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const second = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const { release, confirmations, scope } = await heldSave(first, second);
    const accept = vi.spyOn(confirmations, 'accept');
    release(Response.json(receiptAnswer));
    await vi.waitFor(() => expect(accept).toHaveBeenCalled());

    expect(confirmations.pending(scope)).toBeNull();
    expect(
      sessionStorage.getItem(
        `${USER_ATTRIBUTE_CONFIRMATION_PREFIX}${second}.${scope}`,
      ),
    ).toBeNull();
    const fresh = TestBed.runInInjectionContext(
      () => new UserAttributeConfirmationStore(),
    );
    expect(fresh.pending(scope)).toBeNull();
    vi.restoreAllMocks();
  });

  it('keeps the draft when the target read is refused (R1-J)', async () => {
    const request = routes({
      '/api/users/attribute-previews': () =>
        Response.json(
          previewAnswer({
            attributeChanges: 2,
            selected: 2,
            eligible: 2,
          }),
        ),
      [`/api/users/attribute-previews/${previewId}/targets`]: () =>
        Response.json({ reason: 'unavailable' }, { status: 503 }),
    });
    const { draft } = page({ sync: ready(), request });
    stageTwo(draft);
    const fixture = render();
    button(fixture, 'Save changes')!.click();
    await settle(fixture);
    expect(draft.counts().changes).toBe(2);
    expect(
      fixture.nativeElement.querySelector('.draft-line')?.textContent,
    ).toContain('refused the save');
    expect(fixture.nativeElement.querySelector('.dialog-stub')).toBeNull();
    // The abandoned preview released its frozen edit list (R3-B).
    expect(
      TestBed.inject(UserAttributeConfirmationStore).editsFor(previewId),
    ).toEqual([]);
  });

  it('keeps the accepted receipt while its job does not answer (R1-C)', async () => {
    const request = routes({
      '/api/users/attribute-previews': () => Response.json(previewAnswer()),
      [`/api/users/attribute-previews/${previewId}/confirm`]: () =>
        Response.json(receiptAnswer),
    });
    const { draft, store } = page({ sync: ready(), request });
    const flow = TestBed.inject(UserAttributeEditFlow);
    vi.spyOn(flow, 'waitForJob').mockResolvedValue({
      ok: false,
      message: 'The job is still running.',
    });
    draft.stageText(userRow(), attributeColumn(), '11');
    const fixture = render();
    button(fixture, 'Save changes')!.click();
    await settle(fixture);
    expect(store.refreshHeldRows).not.toHaveBeenCalled();
    const receipt = TestBed.inject(UserAttributeConfirmationStore).pending(
      `grid:${store.selectionTab}`,
    );
    expect(receipt?.phase).toBe('accepted');
    expect(receipt?.displayId).toBe('UAT-014');
  });

  it('records an accepted answer after navigation and applies it on return (R2-A)', async () => {
    let releaseConfirm: ((response: Response) => void) | null = null;
    const request = vi.fn((path: string) => {
      if (path === '/api/users/attribute-previews')
        return Promise.resolve(Response.json(previewAnswer()));
      if (path === `/api/users/attribute-previews/${previewId}/confirm`)
        return new Promise<Response>((resolve) => {
          releaseConfirm = resolve;
        });
      return Promise.resolve(Response.json({}, { status: 404 }));
    });
    const { draft, store } = page({ sync: ready(), request });
    jobSettles();
    draft.stageText(userRow(), attributeColumn(), '11');
    const first = render();
    button(first, 'Save changes')!.click();
    await flush();
    const key = `grid:${store.selectionTab}`;
    const confirmations = TestBed.inject(UserAttributeConfirmationStore);
    expect(releaseConfirm).not.toBeNull();
    expect(confirmations.pending(key)?.phase).toBe('confirming');
    // Navigation destroys the page while its confirmation answer is in flight.
    first.destroy();
    releaseConfirm!(Response.json(receiptAnswer));
    await flush();
    expect(confirmations.pending(key)?.phase).toBe('accepted');
    // Back to Users: the accepted receipt removes the submitted entry and reads the row.
    const second = render();
    await settle(second);
    expect(draft.entries()).toEqual([]);
    expect(store.refreshHeldRows).toHaveBeenCalledWith(['1100000000000000001']);
    expect(second.nativeElement.querySelector('#draft-count')).toBeNull();
  });

  it('records an uncertain answer after navigation and replays it on return (R2-A)', async () => {
    let confirms = 0;
    let releaseConfirm: ((response: Response) => void) | null = null;
    const request = vi.fn((path: string) => {
      if (path === '/api/users/attribute-previews')
        return Promise.resolve(Response.json(previewAnswer()));
      if (path === `/api/users/attribute-previews/${previewId}/confirm`) {
        confirms += 1;
        if (confirms === 1)
          return new Promise<Response>((resolve) => {
            releaseConfirm = resolve;
          });
        return Promise.resolve(Response.json(receiptAnswer));
      }
      return Promise.resolve(Response.json({}, { status: 404 }));
    });
    const { draft, store } = page({ sync: ready(), request });
    jobSettles();
    draft.stageText(userRow(), attributeColumn(), '11');
    const first = render();
    button(first, 'Save changes')!.click();
    await flush();
    const key = `grid:${store.selectionTab}`;
    const confirmations = TestBed.inject(UserAttributeConfirmationStore);
    first.destroy();
    releaseConfirm!(Response.json({ reason: 'unavailable' }, { status: 503 }));
    await flush();
    expect(confirmations.pending(key)?.phase).toBe('uncertain');
    // The unresolved confirmation still owns its frozen edit list (R3-B).
    expect(confirmations.pending(key)?.edits).toHaveLength(1);
    expect(confirmations.editsFor(previewId)).toEqual([]);

    const second = render();
    await settle(second);
    expect(
      second.nativeElement.querySelector('.draft-line')?.textContent,
    ).toContain('Campus Commander refused the save.');
    expect(draft.counts().changes).toBe(1);
    // The next Save replays the same preview instead of preparing another.
    button(second, 'Save changes')!.click();
    await settle(second);
    expect(
      request.mock.calls.filter(
        ([path]) => path === '/api/users/attribute-previews',
      ),
    ).toHaveLength(1);
    expect(confirms).toBe(2);
    expect(draft.entries()).toEqual([]);
  });

  it('records a definite refusal after navigation for the next page (R2-A)', async () => {
    let releaseConfirm: ((response: Response) => void) | null = null;
    const request = vi.fn((path: string) => {
      if (path === '/api/users/attribute-previews')
        return Promise.resolve(Response.json(previewAnswer()));
      if (path === `/api/users/attribute-previews/${previewId}/confirm`)
        return new Promise<Response>((resolve) => {
          releaseConfirm = resolve;
        });
      return Promise.resolve(Response.json({}, { status: 404 }));
    });
    const { draft, store } = page({ sync: ready(), request });
    draft.stageText(userRow(), attributeColumn(), '11');
    const first = render();
    button(first, 'Save changes')!.click();
    await flush();
    const key = `grid:${store.selectionTab}`;
    const confirmations = TestBed.inject(UserAttributeConfirmationStore);
    first.destroy();
    releaseConfirm!(
      Response.json({ reason: 'preview-changed' }, { status: 409 }),
    );
    await flush();
    expect(confirmations.pending(key)?.phase).toBe('refused');

    const second = render();
    await settle(second);
    expect(
      second.nativeElement.querySelector('.draft-line')?.textContent,
    ).toContain('The preview changed. Save the changes again.');
    expect(draft.counts().changes).toBe(1);
    expect(confirmations.pending(key)).toBeNull();
  });

  it('keeps an earlier uncertainty through a later definite refusal (R2-D)', async () => {
    let confirms = 0;
    const request = vi.fn((path: string) => {
      if (path === '/api/users/attribute-previews')
        return Promise.resolve(Response.json(previewAnswer()));
      if (path === `/api/users/attribute-previews/${previewId}/confirm`) {
        confirms += 1;
        if (confirms === 1)
          return Promise.resolve(
            Response.json({ reason: 'unavailable' }, { status: 503 }),
          );
        if (confirms === 2)
          return Promise.resolve(
            Response.json({ reason: 'preview-changed' }, { status: 409 }),
          );
        return Promise.resolve(Response.json(receiptAnswer));
      }
      return Promise.resolve(Response.json({}, { status: 404 }));
    });
    const { draft, store } = page({ sync: ready(), request });
    jobSettles();
    draft.stageText(userRow(), attributeColumn(), '11');
    const fixture = render();
    button(fixture, 'Save changes')!.click();
    await settle(fixture);
    const key = `grid:${store.selectionTab}`;
    const confirmations = TestBed.inject(UserAttributeConfirmationStore);
    expect(confirmations.pending(key)?.phase).toBe('uncertain');
    // The replay answers a definite refusal, but the first send remains unknown.
    button(fixture, 'Save changes')!.click();
    await settle(fixture);
    expect(confirms).toBe(2);
    expect(confirmations.pending(key)?.phase).toBe('uncertain');
    expect(
      request.mock.calls.filter(
        ([path]) => path === '/api/users/attribute-previews',
      ),
    ).toHaveLength(1);
    // A third Save replays the same identity and settles on its receipt.
    button(fixture, 'Save changes')!.click();
    await settle(fixture);
    expect(confirms).toBe(3);
    expect(draft.entries()).toEqual([]);
  });

  it('keeps a later value and an added entry after uncertain recovery (R2-B)', async () => {
    let confirms = 0;
    const request = vi.fn((path: string) => {
      if (path === '/api/users/attribute-previews')
        return Promise.resolve(Response.json(previewAnswer()));
      if (path === `/api/users/attribute-previews/${previewId}/confirm`) {
        confirms += 1;
        if (confirms === 1)
          return Promise.resolve(
            Response.json({ reason: 'unavailable' }, { status: 503 }),
          );
        return Promise.resolve(Response.json(receiptAnswer));
      }
      if (
        path === `/api/users/attribute-previews/${previewId}/targets?limit=1000`
      )
        return Promise.resolve(
          Response.json({ targets: [], nextCursor: null }),
        );
      return Promise.resolve(Response.json({}, { status: 404 }));
    });
    const { draft, store } = page({ sync: ready(), request });
    jobSettles();
    const column = attributeColumn();
    draft.stageText(userRow(), column, '11');
    const fixture = render();
    button(fixture, 'Save changes')!.click();
    await settle(fixture);
    // While the first send is unknown, change the same cell and add another entry.
    draft.stageText(userRow(), column, '12');
    draft.stageText(
      userRow({
        userId: '1100000000000000002',
        fullName: 'Aaron Whitfield',
        primaryEmail: 'aaron.whitfield@example.org',
        customSchemas: { Student: { grade_level: 7 } },
      }),
      column,
      '10',
    );
    button(fixture, 'Save changes')!.click();
    await settle(fixture);
    // The replayed preview still submitted 11. The later 12 and the added row stay.
    expect(draft.entryFor('1100000000000000001', column.id)?.value).toBe('12');
    expect(draft.entryFor('1100000000000000002', column.id)?.value).toBe('10');
    expect(draft.settledFor('1100000000000000001', column.id)).toBeNull();
    expect(draft.counts().changes).toBe(2);
    // A third Save prepares a new preview from the two remaining entries.
    button(fixture, 'Save changes')!.click();
    await settle(fixture);
    const previews = request.mock.calls.filter(
      ([path]) => path === '/api/users/attribute-previews',
    );
    expect(previews).toHaveLength(2);
    const secondCall = previews[1] as unknown as [
      string,
      { edits: { values: unknown[] }[] },
    ];
    const body = secondCall[1].edits;
    expect(body).toHaveLength(2);
    expect(
      body.some((edit) => edit.values.length === 1 && edit.values[0] === 12),
    ).toBe(true);
    expect(store.refreshHeldRows).toHaveBeenCalled();
  });

  it('opens Review for two pending edits when the preview holds one row (R2-E)', async () => {
    const request = routes({
      '/api/users/attribute-previews': () =>
        Response.json(
          previewAnswer({
            attributeChanges: 1,
            selected: 2,
            eligible: 1,
            unchanged: 1,
          }),
        ),
      [`/api/users/attribute-previews/${previewId}/targets`]: () =>
        Response.json({
          targets: [
            {
              userId: '1100000000000000001',
              userName: 'Amara Okafor',
              primaryEmail: 'amara.okafor@example.org',
              attribute: 'attr:Student.grade_level',
              currentValue: 11,
              newValue: [11],
              disposition: 'unchanged',
              observedAt: '2026-11-16T12:00:00.000Z',
            },
            {
              userId: '1100000000000000002',
              userName: 'Aaron Whitfield',
              primaryEmail: 'aaron.whitfield@example.org',
              attribute: 'attr:Student.grade_level',
              currentValue: 7,
              newValue: [10],
              disposition: 'eligible',
              observedAt: '2026-11-16T12:00:00.000Z',
            },
          ],
          nextCursor: null,
        }),
    });
    const { draft } = page({ sync: ready(), request });
    stageTwo(draft);
    const fixture = render();
    button(fixture, 'Save changes')!.click();
    await settle(fixture);
    // Two pending edits must open the dialog even when one row is Unchanged.
    expect(fixture.nativeElement.querySelector('.dialog-stub')).not.toBeNull();
    expect(
      request.mock.calls.filter(([path]) => String(path).endsWith('/confirm')),
    ).toHaveLength(0);
    expect(draft.counts().changes).toBe(1);
  });

  it('resumes an exhausted accepted receipt on the next Save (R3-A)', async () => {
    let previewCalls = 0;
    let confirms = 0;
    const request = vi.fn((path: string) => {
      if (path === '/api/users/attribute-previews') {
        previewCalls += 1;
        const id = previewCalls === 1 ? previewId : secondPreviewId;
        return Promise.resolve(Response.json(previewAnswer({ previewId: id })));
      }
      if (path.endsWith('/confirm')) {
        confirms += 1;
        return Promise.resolve(
          Response.json({
            ...receiptAnswer,
            displayId: confirms === 1 ? 'UAT-014' : 'UAT-015',
          }),
        );
      }
      return Promise.resolve(Response.json({}, { status: 404 }));
    });
    const { draft, store } = page({ sync: ready(), request });
    const flow = TestBed.inject(UserAttributeEditFlow);
    type JobAnswer = Awaited<ReturnType<UserAttributeEditFlow['waitForJob']>>;
    let releaseWait: ((answer: JobAnswer) => void) | null = null;
    const wait = vi
      .spyOn(flow, 'waitForJob')
      .mockImplementationOnce(
        () =>
          new Promise<JobAnswer>((resolve) => {
            releaseWait = resolve;
          }),
      )
      .mockResolvedValue({
        ok: true,
        value: { status: 'completed' } as never,
      });
    const column = attributeColumn();
    draft.stageText(userRow(), column, '11');
    const fixture = render();
    button(fixture, 'Save changes')!.click();
    await flush();
    // The effect applied the acceptance while the one reader was in flight.
    expect(wait).toHaveBeenCalledTimes(1);
    // The reader exhausts its polling window without a terminal answer.
    releaseWait!({ ok: false, message: 'The job is still running.' });
    await settle(fixture);
    const key = `grid:${store.selectionTab}`;
    const confirmations = TestBed.inject(UserAttributeConfirmationStore);
    expect(wait).toHaveBeenCalledTimes(1);
    expect(confirmations.pending(key)?.phase).toBe('accepted');
    // A later edit remains in the draft while the receipt waits.
    draft.stageText(userRow(), column, '8');
    fixture.detectChanges();
    expect(draft.counts().changes).toBe(1);
    // Save resumes the same receipt. It prepares no second preview and sends no confirm.
    button(fixture, 'Save changes')!.click();
    await settle(fixture);
    expect(wait).toHaveBeenCalledTimes(2);
    expect(wait.mock.calls[1]?.[0]).toBe('UAT-014');
    expect(previewCalls).toBe(1);
    expect(confirms).toBe(1);
    expect(confirmations.pending(key)).toBeNull();
    expect(draft.entryFor(userRow().userId, column.id)?.value).toBe('8');
    // After settlement the later edit saves through a new preview.
    button(fixture, 'Save changes')!.click();
    await settle(fixture);
    expect(previewCalls).toBe(2);
    expect(confirms).toBe(2);
  });

  it('releases the frozen edit list when Review closes without a confirmation (R3-B)', async () => {
    const request = routes({
      '/api/users/attribute-previews': () =>
        Response.json(
          previewAnswer({
            attributeChanges: 2,
            selected: 2,
            eligible: 2,
          }),
        ),
      [`/api/users/attribute-previews/${previewId}/targets`]: () =>
        Response.json({
          targets: [
            {
              userId: '1100000000000000001',
              userName: 'Amara Okafor',
              primaryEmail: 'amara.okafor@example.org',
              attribute: 'attr:Student.grade_level',
              currentValue: 9,
              newValue: [11],
              disposition: 'eligible',
              observedAt: '2026-11-16T12:00:00.000Z',
            },
            {
              userId: '1100000000000000002',
              userName: 'Aaron Whitfield',
              primaryEmail: 'aaron.whitfield@example.org',
              attribute: 'attr:Student.grade_level',
              currentValue: 7,
              newValue: [10],
              disposition: 'eligible',
              observedAt: '2026-11-16T12:00:00.000Z',
            },
          ],
          nextCursor: null,
        }),
    });
    const { draft, store } = page({ sync: ready(), request });
    stageTwo(draft);
    const fixture = render();
    button(fixture, 'Save changes')!.click();
    await settle(fixture);
    const confirmations = TestBed.inject(UserAttributeConfirmationStore);
    expect(confirmations.editsFor(previewId)).toHaveLength(2);
    // Dismiss Review without confirming, through the dialog's closed output.
    const dialog = fixture.debugElement.query(By.directive(BulkDialogStub));
    dialog.componentInstance.closed.emit();
    fixture.detectChanges();
    expect(confirmations.editsFor(previewId)).toEqual([]);
    expect(confirmations.pending(`grid:${store.selectionTab}`)).toBeNull();
    expect(fixture.nativeElement.querySelector('.dialog-stub')).toBeNull();
    // The draft keeps both changes for a later Save.
    expect(draft.counts().changes).toBe(2);
  });

  it('releases an unchanged-only preview and leaves the draft (R3-B)', async () => {
    const request = routes({
      '/api/users/attribute-previews': () =>
        Response.json(
          previewAnswer({
            attributeChanges: 0,
            selected: 1,
            eligible: 0,
            unchanged: 1,
          }),
        ),
      [`/api/users/attribute-previews/${previewId}/targets`]: () =>
        Response.json({
          targets: [
            {
              userId: '1100000000000000001',
              userName: 'Amara Okafor',
              primaryEmail: 'amara.okafor@example.org',
              attribute: 'attr:Student.grade_level',
              currentValue: 11,
              newValue: [11],
              disposition: 'unchanged',
              observedAt: '2026-11-16T12:00:00.000Z',
            },
          ],
          nextCursor: null,
        }),
    });
    const { draft, store } = page({ sync: ready(), request });
    draft.stageText(userRow(), attributeColumn(), '11');
    const fixture = render();
    button(fixture, 'Save changes')!.click();
    await settle(fixture);
    expect(draft.entries()).toEqual([]);
    expect(store.refreshHeldRows).toHaveBeenCalledWith(['1100000000000000001']);
    expect(
      TestBed.inject(UserAttributeConfirmationStore).editsFor(previewId),
    ).toEqual([]);
  });

  it('opens Review for one excluded edit (S2-F2)', async () => {
    const request = routes({
      '/api/users/attribute-previews': () =>
        Response.json(
          previewAnswer({
            attributeChanges: 0,
            selected: 1,
            eligible: 0,
            unchanged: 0,
            conflicts: 0,
            excluded: 1,
          }),
        ),
      [`/api/users/attribute-previews/${previewId}/targets`]: () =>
        Response.json({
          targets: [
            {
              userId: '1100000000000000001',
              userName: 'Amara Okafor',
              primaryEmail: 'amara.okafor@example.org',
              attribute: 'attr:Student.grade_level',
              currentValue: 9,
              newValue: null,
              disposition: 'excluded',
              observedAt: '2026-11-16T12:00:00.000Z',
            },
          ],
          nextCursor: null,
        }),
    });
    const { draft } = page({ sync: ready(), request });
    draft.stageText(userRow(), attributeColumn(), '11');
    const fixture = render();
    button(fixture, 'Save changes')!.click();
    await settle(fixture);
    const dialog = fixture.nativeElement.querySelector('.dialog-stub');
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain(previewId);
    // The excluded edit stays in the draft while Review shows it.
    expect(draft.counts().changes).toBe(1);
    expect(
      TestBed.inject(UserAttributeConfirmationStore).editsFor(previewId),
    ).toEqual([]);
  });

  /** The two target rows of a save of two edits: the first eligible, the second excluded. */
  const mixedTargets = {
    targets: [
      {
        userId: '1100000000000000001',
        userName: 'Amara Okafor',
        primaryEmail: 'amara.okafor@example.org',
        attribute: 'attr:Student.grade_level',
        currentValue: 9,
        newValue: [11],
        disposition: 'eligible',
        observedAt: '2026-11-16T12:00:00.000Z',
      },
      {
        userId: '1100000000000000002',
        userName: 'Aaron Whitfield',
        primaryEmail: 'aaron.whitfield@example.org',
        attribute: 'attr:Student.grade_level',
        currentValue: 7,
        newValue: null,
        disposition: 'excluded',
        observedAt: '2026-11-16T12:00:00.000Z',
      },
    ],
    nextCursor: null,
  };

  it('settles only the eligible edit of a mixed save and keeps the excluded edit (S2-F2)', async () => {
    const principal = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const mixed = previewAnswer({
      attributeChanges: 1,
      selected: 2,
      eligible: 1,
      unchanged: 0,
      conflicts: 0,
      excluded: 1,
    });
    const request = routes({
      '/api/users/attribute-previews': () => Response.json(mixed),
      [`/api/users/attribute-previews/${previewId}/targets`]: () =>
        Response.json(mixedTargets),
    });
    const { draft, store } = page({ sync: ready(), request, principal });
    stageTwo(draft);
    const fixture = render();
    button(fixture, 'Save changes')!.click();
    await settle(fixture);
    const confirmations = TestBed.inject(UserAttributeConfirmationStore);
    // Only the eligible edit is retained for the confirmation and its recovery.
    const retained = confirmations.editsFor(previewId);
    expect(retained).toHaveLength(1);
    expect(retained[0]?.userId).toBe('1100000000000000001');
    const scope = `grid:${store.selectionTab}`;
    expect(confirmations.begin(scope, mixed as never, ['Grade level'])).toBe(
      principal,
    );
    confirmations.accept(
      principal,
      scope,
      mixed as never,
      ['Grade level'],
      'UAT-014',
    );
    const dialog = fixture.debugElement.query(By.directive(BulkDialogStub));
    dialog.componentInstance.accepted.emit('UAT-014');
    jobSettles();
    fixture.detectChanges();
    await settle(fixture);
    expect(draft.entries().map((entry) => entry.userId)).toEqual([
      '1100000000000000002',
    ]);
    expect(draft.settledUserIds()).toEqual(['1100000000000000001']);
  });

  it('keeps the excluded edit when a reload recovers the accepted receipt (S2-F2)', async () => {
    const principal = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const mixed = previewAnswer({
      attributeChanges: 1,
      selected: 2,
      eligible: 1,
      unchanged: 0,
      conflicts: 0,
      excluded: 1,
    });
    const request = routes({
      '/api/users/attribute-previews': () => Response.json(mixed),
      [`/api/users/attribute-previews/${previewId}/targets`]: () =>
        Response.json(mixedTargets),
    });
    const first = page({ sync: ready(), request, principal });
    stageTwo(first.draft);
    const firstFixture = render();
    button(firstFixture, 'Save changes')!.click();
    await settle(firstFixture);
    const confirmations = TestBed.inject(UserAttributeConfirmationStore);
    const retained = confirmations.editsFor(previewId);
    expect(retained).toHaveLength(1);
    const scope = `grid:${first.store.selectionTab}`;
    // The dialog accepted the job, and the page reloaded before its job answered.
    sessionStorage.setItem(
      `${USER_ATTRIBUTE_CONFIRMATION_PREFIX}${principal}.${scope}`,
      JSON.stringify({
        userId: scope,
        submittedBy: principal,
        preview: mixed,
        attributeNames: ['Grade level'],
        edits: retained,
        message: '',
        phase: 'accepted',
        displayId: 'UAT-014',
      }),
    );
    firstFixture.destroy();
    TestBed.resetTestingModule();
    const second = page({ sync: ready(), request: routes({}), principal });
    const job = jobSettles();
    const secondFixture = render();
    await settle(secondFixture);
    expect(job).toHaveBeenCalled();
    expect(second.draft.entries().map((entry) => entry.userId)).toEqual([
      '1100000000000000002',
    ]);
    expect(second.draft.settledUserIds()).toEqual(['1100000000000000001']);
    expect(
      second.draft.valueFor(
        userRow({ userId: '1100000000000000002' }),
        attributeColumn(),
      ),
    ).toBe('10');
  });

  /** The one target row of a count-only mixed save: the excluded user has no row (rule M2). */
  const countOnlyTargets = {
    targets: [mixedTargets.targets[0]],
    nextCursor: null,
  };

  it('keeps a count-only excluded edit out of the confirmation and in the draft (S2-F2)', async () => {
    const principal = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const mixed = previewAnswer({
      attributeChanges: 1,
      selected: 2,
      eligible: 1,
      unchanged: 0,
      conflicts: 0,
      excluded: 1,
    });
    const request = routes({
      '/api/users/attribute-previews': () => Response.json(mixed),
      [`/api/users/attribute-previews/${previewId}/targets`]: () =>
        Response.json(countOnlyTargets),
    });
    const { draft, store } = page({ sync: ready(), request, principal });
    stageTwo(draft);
    const fixture = render();
    button(fixture, 'Save changes')!.click();
    await settle(fixture);
    const confirmations = TestBed.inject(UserAttributeConfirmationStore);
    // The excluded edit has no target row, so the confirmation holds the eligible edit only.
    const retained = confirmations.editsFor(previewId);
    expect(retained).toHaveLength(1);
    expect(retained[0]?.userId).toBe('1100000000000000001');
    const scope = `grid:${store.selectionTab}`;
    expect(confirmations.begin(scope, mixed as never, ['Grade level'])).toBe(
      principal,
    );
    confirmations.accept(
      principal,
      scope,
      mixed as never,
      ['Grade level'],
      'UAT-014',
    );
    const dialog = fixture.debugElement.query(By.directive(BulkDialogStub));
    dialog.componentInstance.accepted.emit('UAT-014');
    jobSettles();
    fixture.detectChanges();
    await settle(fixture);
    // The excluded edit stays pending in the draft and shows its staged value.
    expect(draft.entries().map((entry) => entry.userId)).toEqual([
      '1100000000000000002',
    ]);
    expect(draft.entries()[0]?.state).toBe('pending');
    expect(draft.settledUserIds()).toEqual(['1100000000000000001']);
    expect(
      draft.settledFor('1100000000000000002', attributeColumn().id),
    ).toBeNull();
    expect(
      draft.valueFor(
        userRow({ userId: '1100000000000000002' }),
        attributeColumn(),
      ),
    ).toBe('10');
  });

  it('keeps a count-only excluded edit when a reload recovers the accepted receipt (S2-F2)', async () => {
    const principal = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const mixed = previewAnswer({
      attributeChanges: 1,
      selected: 2,
      eligible: 1,
      unchanged: 0,
      conflicts: 0,
      excluded: 1,
    });
    const request = routes({
      '/api/users/attribute-previews': () => Response.json(mixed),
      [`/api/users/attribute-previews/${previewId}/targets`]: () =>
        Response.json(countOnlyTargets),
    });
    const first = page({ sync: ready(), request, principal });
    stageTwo(first.draft);
    const firstFixture = render();
    button(firstFixture, 'Save changes')!.click();
    await settle(firstFixture);
    const confirmations = TestBed.inject(UserAttributeConfirmationStore);
    const retained = confirmations.editsFor(previewId);
    expect(retained).toHaveLength(1);
    const scope = `grid:${first.store.selectionTab}`;
    // The dialog accepted the job, and the page reloaded before its job answered.
    sessionStorage.setItem(
      `${USER_ATTRIBUTE_CONFIRMATION_PREFIX}${principal}.${scope}`,
      JSON.stringify({
        userId: scope,
        submittedBy: principal,
        preview: mixed,
        attributeNames: ['Grade level'],
        edits: retained,
        message: '',
        phase: 'accepted',
        displayId: 'UAT-014',
      }),
    );
    firstFixture.destroy();
    TestBed.resetTestingModule();
    const second = page({ sync: ready(), request: routes({}), principal });
    const job = jobSettles();
    const secondFixture = render();
    await settle(secondFixture);
    expect(job).toHaveBeenCalled();
    expect(second.draft.entries().map((entry) => entry.userId)).toEqual([
      '1100000000000000002',
    ]);
    expect(second.draft.entries()[0]?.state).toBe('pending');
    expect(second.draft.settledUserIds()).toEqual(['1100000000000000001']);
    expect(
      second.draft.settledFor('1100000000000000002', attributeColumn().id),
    ).toBeNull();
    expect(
      second.draft.valueFor(
        userRow({ userId: '1100000000000000002' }),
        attributeColumn(),
      ),
    ).toBe('10');
  });

  const SCOPE_CHANGED_TEXT =
    'Your access changed after this preview was prepared. Prepare a new preview.';
  const KEPT_SCOPE_TEXT = 'Your access changed. Your changes are still here.';

  it('releases the dead preview and shows text 2 when the first confirm answers scope-changed (S2-F2)', async () => {
    const request = routes({
      '/api/users/attribute-previews': () => Response.json(previewAnswer()),
      [`/api/users/attribute-previews/${previewId}/confirm`]: () =>
        Response.json({ reason: 'scope-changed' }, { status: 409 }),
    });
    const { draft, store } = page({ sync: ready(), request });
    draft.stageText(userRow(), attributeColumn(), '11');
    const fixture = render();
    button(fixture, 'Save changes')!.click();
    await settle(fixture);
    expect(draft.line()).toEqual({
      text: SCOPE_CHANGED_TEXT,
      tone: 'error',
    });
    expect(draft.entries()).toHaveLength(1);
    expect(fixture.nativeElement.querySelector('.dialog-stub')).toBeNull();
    expect(
      TestBed.inject(UserAttributeConfirmationStore).pending(
        `grid:${store.selectionTab}`,
      ),
    ).toBeNull();
    expect(
      request.mock.calls.filter(
        ([path]) => path === '/api/users/attribute-previews',
      ),
    ).toHaveLength(1);
    expect(
      request.mock.calls.filter(([path]) => String(path).endsWith('/targets')),
    ).toHaveLength(0);
  });

  it('releases the dead preview and shows text 2 when the grid row read answers scope-changed (S2-F2)', async () => {
    const preview = previewAnswer({
      attributeChanges: 2,
      selected: 2,
      eligible: 2,
    });
    let targetsReads = 0;
    const request = routes({
      '/api/users/attribute-previews': () => Response.json(preview),
      [`/api/users/attribute-previews/${previewId}/targets`]: () => {
        targetsReads += 1;
        return Response.json({ reason: 'scope-changed' }, { status: 409 });
      },
    });
    const { draft, store } = page({ sync: ready(), request });
    stageTwo(draft);
    const fixture = render();
    button(fixture, 'Save changes')!.click();
    await settle(fixture);
    expect(draft.line()).toEqual({
      text: SCOPE_CHANGED_TEXT,
      tone: 'error',
    });
    expect(draft.entries()).toHaveLength(2);
    expect(targetsReads).toBe(1);
    expect(button(fixture, 'Retry')).toBeUndefined();
    expect(fixture.nativeElement.querySelector('.dialog-stub')).toBeNull();
    expect(
      TestBed.inject(UserAttributeConfirmationStore).pending(
        `grid:${store.selectionTab}`,
      ),
    ).toBeNull();
    expect(
      request.mock.calls.filter(
        ([path]) => path === '/api/users/attribute-previews',
      ),
    ).toHaveLength(1);
  });

  it('closes the grid Review dialog and shows text 2 in the draft bar (S2-F2)', async () => {
    const preview = previewAnswer({
      attributeChanges: 2,
      selected: 2,
      eligible: 2,
    });
    const request = routes({
      '/api/users/attribute-previews': () => Response.json(preview),
      [`/api/users/attribute-previews/${previewId}/targets`]: () =>
        Response.json({
          targets: [
            {
              userId: '1100000000000000001',
              userName: 'Amara Okafor',
              primaryEmail: 'amara.okafor@example.org',
              attribute: 'attr:Student.grade_level',
              currentValue: 9,
              newValue: [11],
              disposition: 'eligible',
              observedAt: '2026-11-16T12:00:00.000Z',
            },
            {
              userId: '1100000000000000002',
              userName: 'Aaron Whitfield',
              primaryEmail: 'aaron.whitfield@example.org',
              attribute: 'attr:Student.grade_level',
              currentValue: 7,
              newValue: [10],
              disposition: 'eligible',
              observedAt: '2026-11-16T12:00:00.000Z',
            },
          ],
          nextCursor: null,
        }),
    });
    const { draft, store } = page({ sync: ready(), request });
    stageTwo(draft);
    const fixture = render();
    button(fixture, 'Save changes')!.click();
    await settle(fixture);
    const dialog = fixture.debugElement.query(By.directive(BulkDialogStub));
    expect(dialog).not.toBeNull();
    dialog.componentInstance.scopeChanged.emit(SCOPE_CHANGED_TEXT);
    dialog.componentInstance.closed.emit();
    fixture.detectChanges();
    await settle(fixture);
    expect(fixture.nativeElement.querySelector('.dialog-stub')).toBeNull();
    expect(draft.line()).toEqual({
      text: SCOPE_CHANGED_TEXT,
      tone: 'error',
    });
    expect(draft.entries()).toHaveLength(2);
    expect(
      TestBed.inject(UserAttributeConfirmationStore).pending(
        `grid:${store.selectionTab}`,
      ),
    ).toBeNull();
  });

  it('keeps the record and shows the built text when the grid replay answers scope-changed (S2-F2)', async () => {
    let confirms = 0;
    const request = routes({
      '/api/users/attribute-previews': () => Response.json(previewAnswer()),
      [`/api/users/attribute-previews/${previewId}/confirm`]: () => {
        confirms += 1;
        return confirms === 1
          ? Response.json({ reason: 'unavailable' }, { status: 503 })
          : Response.json({ reason: 'scope-changed' }, { status: 409 });
      },
    });
    const { draft, store } = page({ sync: ready(), request });
    draft.stageText(userRow(), attributeColumn(), '11');
    const fixture = render();
    button(fixture, 'Save changes')!.click();
    await settle(fixture);
    const scope = `grid:${store.selectionTab}`;
    const confirmations = TestBed.inject(UserAttributeConfirmationStore);
    expect(confirmations.pending(scope)?.phase).toBe('uncertain');
    button(fixture, 'Save changes')!.click();
    await settle(fixture);
    expect(draft.line()).toEqual({
      text: KEPT_SCOPE_TEXT,
      tone: 'error',
    });
    expect(confirmations.pending(scope)?.phase).toBe('uncertain');
    expect(confirmations.pending(scope)?.message).toBe(KEPT_SCOPE_TEXT);
    expect(draft.entries()).toHaveLength(1);
    expect(
      request.mock.calls.filter(
        ([path]) => path === '/api/users/attribute-previews',
      ),
    ).toHaveLength(1);
    expect(confirms).toBe(2);
  });

  it('keeps the record and shows the built text when a reload replay of the grid save answers scope-changed (S2-F2)', async () => {
    const principal = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const request = routes({
      [`/api/users/attribute-previews/${previewId}/confirm`]: () =>
        Response.json({ reason: 'scope-changed' }, { status: 409 }),
    });
    const { draft, store } = page({ sync: ready(), request, principal });
    draft.stageText(userRow(), attributeColumn(), '11');
    const scope = `grid:${store.selectionTab}`;
    sessionStorage.setItem(
      `${USER_ATTRIBUTE_CONFIRMATION_PREFIX}${principal}.${scope}`,
      JSON.stringify({
        userId: scope,
        submittedBy: principal,
        preview: previewAnswer(),
        attributeNames: ['Grade level'],
        edits: draft.edits(),
        message: '',
        phase: 'confirming',
        displayId: null,
      }),
    );
    const fixture = render();
    button(fixture, 'Save changes')!.click();
    await settle(fixture);
    expect(draft.line()).toEqual({
      text: KEPT_SCOPE_TEXT,
      tone: 'error',
    });
    const confirmations = TestBed.inject(UserAttributeConfirmationStore);
    expect(confirmations.pending(scope)?.phase).toBe('uncertain');
    expect(confirmations.pending(scope)?.message).toBe(KEPT_SCOPE_TEXT);
    expect(draft.entries()).toHaveLength(1);
    // The replay after the reload prepared no second preview.
    expect(
      request.mock.calls.filter(
        ([path]) => path === '/api/users/attribute-previews',
      ),
    ).toHaveLength(0);
  });
});

describe('the attribute changes of two persons in one tab', () => {
  const lee = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const kim = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const previews = '/api/users/attribute-previews';
  const two = { attributeChanges: 2, selected: 2, eligible: 2 };

  beforeEach(() => sessionStorage.clear());
  afterEach(() => vi.restoreAllMocks());

  /** The page of Lee. `signIn` changes the person of the tab without a reload. */
  function open(request: ReturnType<typeof vi.fn> = vi.fn()) {
    const store = setup({
      sync: ready(),
      request,
      principal: lee,
      actions: ['users:read', 'users:write', 'users:bulk-actions'],
      selectedCount: 25,
    });
    const { identity } = store.session()!;
    const signIn = (id: string | null) =>
      store.session.set(id ? { identity: { ...identity, id } } : null);
    return {
      store,
      signIn,
      draft: TestBed.inject(UserAttributeGridDraft),
      gridScope: `grid:${store.selectionTab}`,
    };
  }

  /** The confirmation that Lee left in this tab. Returns its storage key. */
  function keep(
    scope: string,
    phase: 'accepted' | 'uncertain',
    edits: UserAttributeEdit[],
  ): string {
    const key = `${USER_ATTRIBUTE_CONFIRMATION_PREFIX}${lee}.${scope}`;
    const kept = {
      userId: scope,
      submittedBy: lee,
      preview: previewAnswer(),
      attributeNames: ['Grade level'],
      edits,
      message: '',
      phase,
      displayId: phase === 'accepted' ? 'UAT-014' : null,
    };
    sessionStorage.setItem(key, JSON.stringify(kept));
    return key;
  }

  /** The dialog of Set attributes or of a review, or undefined. */
  const dialog = (fixture: ReturnType<typeof render>) =>
    fixture.debugElement.query(By.directive(BulkDialogStub))
      ?.componentInstance as BulkDialogStub | undefined;

  it.each([
    ['preview', 2, () => Response.json(previewAnswer(two))],
    ['refused preview', 2, () => Response.json({}, { status: 413 })],
    [
      'row',
      2,
      () =>
        Response.json({
          targets: [
            {
              userId: '1100000000000000001',
              userName: 'Amara Okafor',
              primaryEmail: 'amara.okafor@example.org',
              attribute: 'attr:Student.grade_level',
              currentValue: 8,
              newValue: [11],
              disposition: 'conflict',
              observedAt: '2026-11-16T12:00:00.000Z',
            },
          ],
          nextCursor: null,
        }),
    ],
    ['confirm', 1, () => Response.json(receiptAnswer)],
    ['refused confirm', 1, () => Response.json({}, { status: 422 })],
    ['unclear confirm', 1, () => Response.json({}, { status: 503 })],
  ] as const)(
    'does nothing for another person after a late %s answer of a grid save',
    async (route, changes, answer) => {
      let release: (response: Response) => void = () => undefined;
      const held = () =>
        new Promise<Response>((resolve) => (release = resolve));
      const request = routes({
        [previews]: route.endsWith('preview')
          ? held
          : () => Response.json(previewAnswer(changes === 2 ? two : {})),
        [`${previews}/${previewId}/targets`]: held,
        [`${previews}/${previewId}/confirm`]: held,
      });
      const { store, signIn, draft } = open(request);
      const follow = jobSettles();
      const stage = () =>
        changes === 2
          ? stageTwo(draft)
          : draft.stageText(userRow(), attributeColumn(), '11');
      stage();
      const fixture = render();
      button(fixture, 'Save changes')!.click();
      await settle(fixture);
      const sent = request.mock.calls.length;

      // Kim takes the tab over, and changes the same cells.
      signIn(kim);
      await settle(fixture);
      stage();
      fixture.detectChanges();
      const entries = draft.entries();
      const canSave = () => button(fixture, 'Save changes')?.disabled === false;
      expect(canSave()).toBe(true);
      const field = document.body.appendChild(document.createElement('input'));
      field.focus();
      release(answer());
      await settle(fixture);
      expect(request.mock.calls).toHaveLength(sent);
      expect(dialog(fixture)).toBeUndefined();
      expect(draft.entries()).toEqual(entries);
      expect(draft.line()).toEqual({ text: '', tone: '' });
      expect(store.refreshHeldRows).not.toHaveBeenCalled();
      expect(follow).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(field);
      expect(canSave()).toBe(true);
      field.remove();
    },
  );

  it('goes on with one save when its person returns before the answer', async () => {
    let release: (response: Response) => void = () => undefined;
    const request = routes({
      [previews]: () => new Promise<Response>((resolve) => (release = resolve)),
      [`${previews}/${previewId}/targets`]: () =>
        Response.json({ targets: [], nextCursor: null }),
    });
    const { signIn, draft } = open(request);
    stageTwo(draft);
    const fixture = render();
    button(fixture, 'Save changes')!.click();
    await settle(fixture);
    signIn(kim);
    await settle(fixture);
    signIn(lee);
    await settle(fixture);
    expect(button(fixture, 'Preparing…')!.disabled).toBe(true);
    release(Response.json(previewAnswer(two)));
    await settle(fixture);
    expect(dialog(fixture)?.prepared()?.previewId).toBe(previewId);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('opens the review with its own preview and counts when two persons save in between', async () => {
    const otherPreviewId = '44444444-4444-4444-8444-444444444444';
    const gates = [deferred<Response>(), deferred<Response>()];
    const targetReads: string[] = [];
    let prepares = 0;
    const request = vi.fn((path: string) => {
      if (path === previews) {
        prepares += 1;
        return Promise.resolve(
          Response.json(
            previewAnswer({
              ...two,
              previewId: prepares === 1 ? previewId : otherPreviewId,
            }),
          ),
        );
      }
      if (path.startsWith(`${previews}/${previewId}/targets`)) {
        targetReads.push(previewId);
        return gates[0]!.promise;
      }
      if (path.startsWith(`${previews}/${otherPreviewId}/targets`)) {
        targetReads.push(otherPreviewId);
        return gates[1]!.promise;
      }
      return Promise.resolve(
        Response.json({ code: 'not-found' }, { status: 404 }),
      );
    });
    const { signIn, draft } = open(request);
    const follow = jobSettles();
    stageTwo(draft);
    const fixture = render();
    button(fixture, 'Save changes')!.click();
    await settle(fixture);
    expect(targetReads).toEqual([previewId]);

    // Kim takes the tab over and starts a different save of three users.
    signIn(kim);
    await settle(fixture);
    const column = attributeColumn();
    draft.stageText(userRow(), column, '12');
    draft.stageText(
      userRow({
        userId: '1100000000000000002',
        fullName: 'Aaron Whitfield',
        primaryEmail: 'aaron.whitfield@example.org',
        customSchemas: { Student: { grade_level: 7 } },
      }),
      column,
      '11',
    );
    draft.stageText(
      userRow({
        userId: '1100000000000000003',
        fullName: 'Abigail Chen',
        primaryEmail: 'abigail.chen@example.org',
        customSchemas: { Student: { grade_level: 8 } },
      }),
      column,
      '10',
    );
    fixture.detectChanges();
    expect(button(fixture, 'Save changes')?.disabled).toBe(false);
    button(fixture, 'Save changes')!.click();
    await settle(fixture);
    expect(targetReads).toEqual([previewId, otherPreviewId]);

    // Lee returns before either row answer. Lee's save opens Lee's review only.
    signIn(lee);
    await settle(fixture);
    expect(text(fixture)).toContain('2 pending changes · 2 users');
    expect(dialog(fixture)).toBeUndefined();
    gates[0]!.resolve(Response.json({ targets: [], nextCursor: null }));
    await settle(fixture);
    expect(dialog(fixture)?.prepared()?.previewId).toBe(previewId);
    expect(dialog(fixture)?.selected()).toBe(2);
    expect(text(fixture)).toContain(previewId);
    expect(text(fixture)).not.toContain(otherPreviewId);

    // Kim's late row answer for the other preview changes nothing on screen.
    gates[1]!.resolve(Response.json({ targets: [], nextCursor: null }));
    await settle(fixture);
    expect(dialog(fixture)?.prepared()?.previewId).toBe(previewId);
    expect(dialog(fixture)?.selected()).toBe(2);
    expect(text(fixture)).not.toContain(otherPreviewId);
    expect(targetReads).toEqual([previewId, otherPreviewId]);
    expect(follow).not.toHaveBeenCalled();
  });

  // The session changes some milliseconds before the screen follows it.
  it('saves nothing for a click that meets the new person', async () => {
    const request = vi.fn();
    const { signIn, draft } = open(request);
    stageTwo(draft);
    const fixture = render();
    const save = button(fixture, 'Save changes')!;
    signIn(kim);
    save.click();
    await settle(fixture);
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    ['Set attributes', 'another person'],
    ['Set attributes', 'a failed session read'],
    ['a grid save', 'another person'],
    ['a grid save', 'a failed session read'],
  ])('follows the job of %s again after %s', async (source, absence) => {
    const { store, signIn, draft, gridScope } = open();
    draft.stageText(userRow(), attributeColumn(), '11');
    const [key, rows] =
      source === 'a grid save'
        ? [keep(gridScope, 'accepted', draft.edits()), store.refreshHeldRows]
        : [
            keep(`bulk-selection:users:${store.selectionTab}`, 'accepted', []),
            store.refreshHeldRowsOnScreen,
          ];
    let end: () => void = () => undefined;
    const follow = vi
      .spyOn(TestBed.inject(UserAttributeEditFlow), 'waitForJob')
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            end = () =>
              resolve({ ok: true, value: { status: 'completed' } as never });
          }),
      );
    const fixture = render();
    await settle(fixture);
    expect(follow).toHaveBeenCalledOnce();
    const [job, , , cancelled] = follow.mock.calls[0];
    expect(job).toBe('UAT-014');

    // Only another person stops the job reads. The record of Lee stays in both cases.
    const taken = absence === 'another person';
    signIn(taken ? kim : null);
    expect(cancelled!()).toBe(taken);
    end();
    await settle(fixture);
    expect(rows).toHaveBeenCalledTimes(taken ? 0 : 1);
    expect(sessionStorage.getItem(key)).not.toBeNull();

    rows.mockClear();
    signIn(lee);
    await settle(fixture);
    expect(follow).toHaveBeenCalledTimes(2);
    end();
    await settle(fixture);
    expect(rows).toHaveBeenCalledOnce();
    expect(sessionStorage.getItem(key)).toBeNull();
  });

  it('opens the unclear review of a grid save again when its person returns', async () => {
    const { signIn, draft, gridScope } = open();
    stageTwo(draft);
    keep(gridScope, 'uncertain', draft.edits());
    const fixture = render();
    await settle(fixture);
    signIn(kim);
    dialog(fixture)!.closed.emit();
    await settle(fixture);
    expect(dialog(fixture)).toBeUndefined();

    signIn(lee);
    await settle(fixture);
    expect(dialog(fixture)?.prepared()?.previewId).toBe(previewId);
  });

  it('closes the open Set attributes when the review of the next person starts', async () => {
    const { signIn, draft, gridScope } = open();
    stageTwo(draft);
    keep(gridScope, 'uncertain', draft.edits());
    signIn(kim);
    const fixture = render();
    button(fixture, 'Bulk Actions')!.click();
    fixture.detectChanges();
    [...document.querySelectorAll<HTMLElement>('[mat-menu-item]')]
      .find((item) => item.textContent?.trim() === 'Set attributes')!
      .click();
    await settle(fixture);
    const ofKim = dialog(fixture)!;
    signIn(lee);
    await settle(fixture);
    ofKim.closed.emit();
    await settle(fixture);
    expect(dialog(fixture)).toBeUndefined();
  });

  it.each([
    ['Save changes', 'when it can save', () => undefined],
    [
      'the page heading',
      'when Save changes is gone',
      ({ draft }: ReturnType<typeof open>) => draft.revertAll(),
    ],
    [
      'the page heading',
      'when Save changes is disabled',
      ({ store }: ReturnType<typeof open>) => store.offline.set(true),
    ],
  ])('focuses %s after the review, %s', async (target, _, change) => {
    const tab = open();
    stageTwo(tab.draft);
    keep(tab.gridScope, 'uncertain', tab.draft.edits());
    const fixture = render();
    await settle(fixture);
    change(tab);
    await settle(fixture);
    dialog(fixture)!.closed.emit();
    await settle(fixture);
    expect(document.activeElement).toBe(
      target === 'Save changes'
        ? button(fixture, 'Save changes')
        : fixture.nativeElement.querySelector('h1'),
    );
  });
});

const INVALID_LINK_TEXT =
  'This Fleet Status link is not valid. The filters did not change.';

const filtersUrl = (entries: unknown[]) =>
  '/users?filters=' + encodeURIComponent(JSON.stringify(entries));

/** The count answer that a subtree landing expands. */
const userFleetAnswer = (
  orgUnits: UserFleetStatus['orgUnits'],
): UserFleetStatus => ({
  sync: ready(),
  readAt: '2026-11-30T14:15:00.000Z',
  users: {
    total: 6240,
    active: 5986,
    suspended: 112,
    archived: 142,
    admins: 48,
    adminsWithoutTwoStep: 9,
  },
  orgUnits,
});

const studentsOrgUnits = {
  rows: [
    {
      path: '/',
      ownUsers: 0,
      totalUsers: 6240,
    },
    {
      path: '/Students',
      ownUsers: 0,
      totalUsers: 3415,
    },
    {
      path: '/Students/High School',
      ownUsers: 1904,
      totalUsers: 1904,
    },
    {
      path: '/Students/Middle School',
      ownUsers: 1511,
      totalUsers: 1511,
    },
  ],
  truncated: false,
};

const statusLink = [{ field: 'status', operator: 'is', values: ['suspended'] }];
const staffLink = [
  { field: 'orgUnitPath', operator: 'in', values: ['/Staff'] },
];
const subtreeLink = [
  { field: 'orgUnitPath', operator: 'within', path: '/Students' },
];
/** A valid answer that holds no row for /Students, so the expander returns null. */
const staffOnlyOrgUnits = {
  rows: [
    {
      path: '/',
      ownUsers: 0,
      totalUsers: 6240,
    },
    {
      path: '/Staff',
      ownUsers: 2825,
      totalUsers: 2825,
    },
  ],
  truncated: false,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

/** The red line of a failed landing, with the role and class of the built error. */
const landingLine = (fixture: ReturnType<typeof render>) =>
  [
    ...(fixture.nativeElement as HTMLElement).querySelectorAll(
      'p.error[role="alert"]',
    ),
  ].find((line) => line.textContent?.includes(INVALID_LINK_TEXT));

describe('the Users Fleet Status landing (design section 8.4)', () => {
  it('lands the frame 04 status link as one chip and drops the parameter', async () => {
    const request = vi.fn();
    const store = setup({ sync: ready(), request });
    const fixture = render();
    const router = TestBed.inject(Router);
    await router.navigateByUrl(filtersUrl(statusLink));
    fixture.detectChanges();
    const chips = (fixture.nativeElement as HTMLElement).querySelectorAll(
      '.chip-body',
    );
    expect(chips).toHaveLength(1);
    expect(chips[0].textContent?.trim()).toBe('Status · Suspended');
    expect(store.setPredicates).toHaveBeenCalledTimes(1);
    expect(store.setPredicates).toHaveBeenCalledWith(statusLink);
    expect(request).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(router.url).not.toContain('filters='));
  });

  it('keeps every other parameter when the landing drops filters', async () => {
    const store = setup({ sync: ready() });
    render();
    const router = TestBed.inject(Router);
    await router.navigateByUrl(`${filtersUrl(statusLink)}&job=JOB-1042`);
    await vi.waitFor(() => expect(router.url).not.toContain('filters='));
    expect(store.setPredicates).toHaveBeenCalledWith(statusLink);
    expect(router.url).toContain('job=JOB-1042');
  });

  it('lands a within link after one count read with every answer path', async () => {
    const request = vi
      .fn()
      .mockResolvedValue(Response.json(userFleetAnswer(studentsOrgUnits)));
    const store = setup({ sync: ready(), request });
    render();
    const router = TestBed.inject(Router);
    await router.navigateByUrl(filtersUrl(subtreeLink));
    await vi.waitFor(() => expect(store.setPredicates).toHaveBeenCalled());
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith('/api/users/fleet-status');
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
    ]);
    await vi.waitFor(() => expect(router.url).not.toContain('filters='));
  });

  it('lands a /Staff users row link without reading the count route', async () => {
    const request = vi.fn();
    const store = setup({ sync: ready(), request });
    render();
    const router = TestBed.inject(Router);
    const link = [
      { field: 'status', operator: 'is', values: ['suspended'] },
      { field: 'orgUnitPath', operator: 'in', values: ['/Staff'] },
    ];
    await router.navigateByUrl(filtersUrl(link));
    expect(request).not.toHaveBeenCalled();
    expect(store.setPredicates).toHaveBeenCalledWith(link);
    await vi.waitFor(() => expect(router.url).not.toContain('filters='));
  });

  it('clears every chip for the root link', async () => {
    const request = vi.fn();
    const store = setup({
      sync: ready(),
      request,
      predicates: statusLink as UserPredicate[],
    });
    const fixture = render();
    const element = fixture.nativeElement as HTMLElement;
    expect(element.querySelector('.chip-body')).not.toBeNull();
    const router = TestBed.inject(Router);
    await router.navigateByUrl(filtersUrl([]));
    fixture.detectChanges();
    expect(store.setPredicates).toHaveBeenCalledWith([]);
    expect(element.querySelector('.chip-body')).toBeNull();
    expect(request).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(router.url).not.toContain('filters='));
  });

  it('keeps the chips and the parameter when the filters do not parse', async () => {
    const store = setup({
      sync: ready(),
      predicates: statusLink as UserPredicate[],
    });
    const fixture = render();
    const router = TestBed.inject(Router);
    await router.navigateByUrl('/users?filters=not-json');
    fixture.detectChanges();
    expect(landingLine(fixture)).toBeDefined();
    expect(store.setPredicates).not.toHaveBeenCalled();
    expect(router.url).toContain('filters=not-json');
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('.chip-body')
        ?.textContent,
    ).toContain('Suspended');
  });

  it('keeps the chips and parameter when the count read fails', async () => {
    const request = vi
      .fn()
      .mockResolvedValue(
        Response.json({ code: 'unavailable' }, { status: 503 }),
      );
    const store = setup({
      sync: ready(),
      request,
      predicates: statusLink as UserPredicate[],
    });
    const fixture = render();
    const router = TestBed.inject(Router);
    await router.navigateByUrl(filtersUrl(subtreeLink));
    await vi.waitFor(() => expect(landingLine(fixture)).toBeDefined());
    expect(store.setPredicates).not.toHaveBeenCalled();
    expect(router.url).toContain('filters=');
  });

  it('keeps the chips and parameter when the answer does not parse', async () => {
    const request = vi.fn().mockResolvedValue(Response.json({}));
    const store = setup({
      sync: ready(),
      request,
      predicates: statusLink as UserPredicate[],
    });
    const fixture = render();
    const router = TestBed.inject(Router);
    await router.navigateByUrl(filtersUrl(subtreeLink));
    await vi.waitFor(() => expect(landingLine(fixture)).toBeDefined());
    expect(store.setPredicates).not.toHaveBeenCalled();
    expect(router.url).toContain('filters=');
  });

  it('keeps the chips and parameter when the answer holds no OU tree', async () => {
    const request = vi
      .fn()
      .mockResolvedValue(Response.json(userFleetAnswer(null)));
    const store = setup({
      sync: ready(),
      request,
      predicates: statusLink as UserPredicate[],
    });
    const fixture = render();
    const router = TestBed.inject(Router);
    await router.navigateByUrl(filtersUrl(subtreeLink));
    await vi.waitFor(() => expect(landingLine(fixture)).toBeDefined());
    expect(store.setPredicates).not.toHaveBeenCalled();
    expect(router.url).toContain('filters=');
  });

  it('keeps the chips and parameter when a valid answer cannot expand the subtree', async () => {
    const request = vi
      .fn()
      .mockResolvedValue(Response.json(userFleetAnswer(staffOnlyOrgUnits)));
    const store = setup({
      sync: ready(),
      request,
      predicates: statusLink as UserPredicate[],
    });
    const fixture = render();
    const element = fixture.nativeElement as HTMLElement;
    const router = TestBed.inject(Router);
    const navigate = vi.spyOn(router, 'navigate');
    await router.navigateByUrl(filtersUrl(subtreeLink));
    await vi.waitFor(() => expect(landingLine(fixture)).toBeDefined());
    // The expansion returned null: the chips, the line, and the parameter stay.
    expect(store.setPredicates).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(router.url).toContain('filters=');
    expect(element.querySelector('.chip-body')?.textContent).toContain(
      'Suspended',
    );
  });

  it('replaces the chips when a second link lands', async () => {
    const store = setup({ sync: ready() });
    render();
    const router = TestBed.inject(Router);
    await router.navigateByUrl(filtersUrl(statusLink));
    await vi.waitFor(() => expect(router.url).not.toContain('filters='));
    const second = [
      { field: 'orgUnitPath', operator: 'in', values: ['/Staff'] },
    ];
    await router.navigateByUrl(filtersUrl(second));
    expect(store.setPredicates).toHaveBeenCalledTimes(2);
    expect(store.setPredicates).toHaveBeenLastCalledWith(second);
    await vi.waitFor(() => expect(router.url).not.toContain('filters='));
  });

  it('keeps the newest landing when an older count read answers last', async () => {
    const gate = deferred<Response>();
    const request = vi.fn().mockReturnValueOnce(gate.promise);
    const store = setup({ sync: ready(), request });
    render();
    const router = TestBed.inject(Router);
    await router.navigateByUrl(filtersUrl(subtreeLink));
    expect(request).toHaveBeenCalledTimes(1);
    const navigate = vi.spyOn(router, 'navigate');
    await router.navigateByUrl(filtersUrl(statusLink));
    expect(store.setPredicates).toHaveBeenCalledTimes(1);
    gate.resolve(Response.json(userFleetAnswer(studentsOrgUnits)));
    await flush();
    expect(store.setPredicates).toHaveBeenCalledTimes(1);
    expect(store.setPredicates).toHaveBeenCalledWith(statusLink);
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it('applies nothing when the person signs out before the count answers', async () => {
    const gate = deferred<Response>();
    const request = vi.fn().mockReturnValueOnce(gate.promise);
    const store = setup({
      sync: ready(),
      request,
      principal: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    });
    render();
    const router = TestBed.inject(Router);
    await router.navigateByUrl(filtersUrl(subtreeLink));
    store.session.set(null);
    gate.resolve(Response.json(userFleetAnswer(studentsOrgUnits)));
    await flush();
    expect(store.setPredicates).not.toHaveBeenCalled();
    expect(router.url).toContain('filters=');
  });

  /** Opens the next link while the navigation that drops the parameter runs. */
  function openDuringRemoval(router: Router, next: string): void {
    router.events
      .pipe(
        filter(
          (event) => event instanceof NavigationStart && event.url === '/users',
        ),
        take(1),
      )
      .subscribe(() => queueMicrotask(() => void router.navigateByUrl(next)));
  }

  it.each([
    ['a newer link', filtersUrl(staffLink), [statusLink, staffLink], '/users'],
    ['the same link', filtersUrl(statusLink), [statusLink], '/users'],
    [
      'a link that keeps the filters',
      `${filtersUrl(statusLink)}&job=JOB-1042`,
      [statusLink],
      '/users?job=JOB-1042',
    ],
  ])(
    'drops the parameter when %s cancels its removal',
    async (_, next, chips, end) => {
      const store = setup({ sync: ready() });
      render();
      const router = TestBed.inject(Router);
      const cancelled: string[] = [];
      router.events.subscribe((event) => {
        if (event instanceof NavigationCancel) cancelled.push(event.url);
      });
      openDuringRemoval(router, next);
      await router.navigateByUrl(filtersUrl(statusLink));
      await flush();
      expect(cancelled).toContain('/users');
      expect(store.setPredicates.mock.calls).toEqual(chips.map((one) => [one]));
      expect(router.url).toBe(end);
    },
  );

  /**
   * The page beside a second page that opens only when `open` resolves. A router outlet shows
   * them, so a navigation destroys the page that it leaves.
   */
  async function besideSlowPage() {
    let count = deferred<void>();
    const open = deferred<boolean>();
    const request = vi.fn(async () => {
      await count.promise;
      return Response.json(userFleetAnswer(studentsOrgUnits));
    });
    const store = setup({ sync: ready(), request });
    const router = TestBed.inject(Router);
    let slow = false;
    router.resetConfig([
      { path: 'users', component: UsersPage },
      {
        path: 'fleet-status',
        canActivate: [() => !slow || open.promise],
        component: OtherPage,
      },
    ]);
    router.setUpLocationChangeListener();
    const harness = await RouterTestingHarness.create('/fleet-status');
    return {
      store,
      router,
      request,
      location: TestBed.inject(Location),
      open: () => open.resolve(true),
      hold: () => (slow = true),
      answerCount: () => count.resolve(),
      holdCount: () => (count = deferred<void>()),
      clearFilters: () =>
        [...harness.fixture.nativeElement.querySelectorAll('button')]
          .find((button) => button.textContent.trim() === 'Clear filters')
          .click(),
    };
  }

  it('keeps a newer link in the URL until its count answers', async () => {
    const { store, router, answerCount } = await besideSlowPage();
    openDuringRemoval(router, filtersUrl(subtreeLink));
    await router.navigateByUrl(filtersUrl(statusLink));
    await flush();
    expect(store.setPredicates.mock.calls).toEqual([[statusLink]]);
    expect(router.parseUrl(router.url).queryParams).toEqual({
      filters: JSON.stringify(subtreeLink),
    });
    answerCount();
    await flush();
    expect(store.setPredicates).toHaveBeenCalledTimes(2);
    expect(router.url).toBe('/users');
  });

  it('lands a link that replaces a pending navigation', async () => {
    const page = await besideSlowPage();
    await page.router.navigateByUrl('/users');
    page.hold();
    const left = page.router.navigateByUrl('/fleet-status');
    await page.router.navigateByUrl(filtersUrl(statusLink));
    page.open();
    expect(await left).toBe(false);
    await flush();
    expect(page.store.setPredicates.mock.calls).toEqual([[statusLink]]);
    expect(page.router.url).toBe('/users');
  });

  it('lets the person leave when the count answers on the way', async () => {
    const page = await besideSlowPage();
    await page.router.navigateByUrl(filtersUrl(subtreeLink));
    await flush();
    page.hold();
    const left = page.router.navigateByUrl('/fleet-status');
    const navigate = vi.spyOn(page.router, 'navigate');
    page.answerCount();
    await flush();
    expect(page.store.setPredicates).toHaveBeenCalledTimes(1);
    page.open();
    expect(await left).toBe(true);
    await flush();
    expect(page.router.url).toBe('/fleet-status');
    // The parameter left with the page, so nothing is there to remove.
    expect(navigate).not.toHaveBeenCalled();
  });

  it('lets browser Back end when the count answers on the way', async () => {
    const page = await besideSlowPage();
    await page.router.navigateByUrl(filtersUrl(subtreeLink));
    await flush();
    page.hold();
    page.location.back();
    await flush();
    page.answerCount();
    await flush();
    page.open();
    await flush();
    expect(page.router.url).toBe('/fleet-status');
    expect(page.location.path()).toBe('/fleet-status');
  });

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
      '/users',
      (page) => page.router.navigateByUrl('/fleet-status'),
      (page) => page.location.back(),
    ],
    [
      'browser Back',
      '/fleet-status',
      (page) => page.location.back(),
      (page) => page.location.forward(),
    ],
  ];

  it.each(departures)(
    'keeps the cleared chips when the person left by %s and returns',
    async (_, shown, leave, comeBack) => {
      const page = await besideSlowPage();
      await page.router.navigateByUrl(filtersUrl(subtreeLink));
      await flush();
      page.hold();
      void leave(page);
      await flush();
      const state = page.location.getState();
      page.answerCount();
      await flush();
      expect(page.store.predicates()).toHaveLength(1);
      expect(page.location.path()).toBe(shown);
      // The state names the navigation that wrote the entry, so it stays.
      expect(page.location.getState()).toEqual(state);
      page.clearFilters();
      page.open();
      await flush();
      expect(page.router.url).toBe('/fleet-status');
      expect(page.store.leave).toHaveBeenCalledTimes(1);
      comeBack(page);
      await flush();
      expect(page.router.url).toBe('/users');
      expect(page.location.path()).toBe('/users');
      expect(page.store.predicates()).toEqual([]);
      expect(page.request).toHaveBeenCalledTimes(1);
      // The person opens the same link again, so it lands again.
      await page.router.navigateByUrl(filtersUrl(subtreeLink));
      await flush();
      expect(page.store.predicates()).toHaveLength(1);
      expect(page.router.url).toBe('/users');
    },
  );

  it.each(departures)(
    'lands the link on the return when the person left by %s before the count answered',
    async (_, __, leave, comeBack) => {
      const page = await besideSlowPage();
      await page.router.navigateByUrl(filtersUrl(subtreeLink));
      await flush();
      void leave(page);
      await flush();
      expect(page.store.leave).toHaveBeenCalledTimes(1);
      page.answerCount();
      await flush();
      expect(page.store.setPredicates).not.toHaveBeenCalled();
      comeBack(page);
      await flush();
      expect(page.store.setPredicates).toHaveBeenCalledTimes(1);
      expect(page.router.url).toBe('/users');
      expect(page.location.path()).toBe('/users');
    },
  );

  it('keeps the cleared chips when the landing ended before the person left', async () => {
    const page = await besideSlowPage();
    await page.router.navigateByUrl(filtersUrl(subtreeLink));
    page.answerCount();
    await flush();
    expect(page.router.url).toBe('/users');
    page.clearFilters();
    await page.router.navigateByUrl('/fleet-status');
    await flush();
    expect(page.store.leave).toHaveBeenCalledTimes(1);
    page.location.back();
    await flush();
    expect(page.router.url).toBe('/users');
    expect(page.store.predicates()).toEqual([]);
    expect(page.request).toHaveBeenCalledTimes(1);
  });

  it('lands no older link after browser Back when a newer link cancelled its removal', async () => {
    const page = await besideSlowPage();
    openDuringRemoval(page.router, filtersUrl(staffLink));
    await page.router.navigateByUrl(filtersUrl(statusLink));
    await flush();
    const landings = [[statusLink], [staffLink]];
    expect(page.store.setPredicates.mock.calls).toEqual(landings);
    page.location.back();
    await flush();
    expect(page.location.path()).toBe('/users');
    expect(page.router.url).toBe('/users');
    expect(page.store.setPredicates.mock.calls).toEqual(landings);
  });

  /** Uses the subtree link while browser Back runs. The answer is the ID of its history entry. */
  async function useOnTheWayBack(page: SlowPage): Promise<number> {
    await page.router.navigateByUrl(filtersUrl(subtreeLink));
    await flush();
    const { navigationId } = page.location.getState() as {
      navigationId: number;
    };
    page.hold();
    page.location.back();
    await flush();
    page.answerCount();
    await flush();
    page.clearFilters();
    page.open();
    await flush();
    expect(page.router.url).toBe('/fleet-status');
    return navigationId;
  }

  it('lands the same link from another history entry that nobody used', async () => {
    const page = await besideSlowPage();
    await useOnTheWayBack(page);
    page.holdCount();
    await page.router.navigateByUrl(filtersUrl(subtreeLink));
    await flush();
    await page.router.navigateByUrl('/fleet-status');
    await flush();
    page.answerCount();
    page.location.back();
    await flush();
    expect(page.store.predicates()).toHaveLength(1);
    expect(page.router.url).toBe('/users');
  });

  it('lands another link whose history entry has the same ID from before a reload', async () => {
    const page = await besideSlowPage();
    const navigationId = await useOnTheWayBack(page);
    // A reload starts the IDs of the router again, but the older entries keep theirs.
    page.location.go(filtersUrl(statusLink), '', { navigationId });
    page.location.go('/fleet-status');
    page.location.back();
    await flush();
    expect(page.store.predicates()).toEqual(statusLink);
    expect(page.router.url).toBe('/users');
  });

  it('keeps the newest chips after browser Back', async () => {
    const store = setup({ sync: ready() });
    render();
    const router = TestBed.inject(Router);
    const location = TestBed.inject(Location);
    router.setUpLocationChangeListener();
    await router.navigateByUrl('/users?job=JOB-1042');
    await router.navigateByUrl(filtersUrl(statusLink));
    await flush();
    await router.navigateByUrl(filtersUrl(staffLink));
    await flush();
    for (const path of ['/users', '/users?job=JOB-1042']) {
      location.back();
      await flush();
      expect(location.path()).toBe(path);
      expect(router.url).toBe(path);
    }
    // No entry of the history holds a filter, so Back applies no old one.
    expect(store.setPredicates.mock.calls).toEqual([[statusLink], [staffLink]]);
  });

  it('lands a reloaded link once and leaves a clean URL for the next reload', async () => {
    const store = setup({ sync: ready() });
    const router = TestBed.inject(Router);
    const location = TestBed.inject(Location);
    location.go(filtersUrl(statusLink));
    render();
    router.initialNavigation();
    await flush();
    expect(store.setPredicates.mock.calls).toEqual([[statusLink]]);
    expect(router.url).toBe('/users');
    expect(location.path()).toBe('/users');
  });
});

describe('the direct user export handlers and landing (S5-F2 behaviors 1 and 5)', () => {
  const exportSetup = (options: Parameters<typeof setup>[0]) => {
    const store = setup(options);
    TestBed.inject(UserExportStore).eventSource = () =>
      ({ addEventListener: () => undefined, close: () => undefined }) as never;
    return store;
  };
  const person = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const base = {
    sync: ready(),
    page: { matching: 25, total: 25, observedAt: null },
    actions: ['users:read', 'users:bulk-actions', 'users:export'],
    selectedCount: 25,
    principal: person,
  };
  type ExportPage = {
    openExport(): void;
    openReport(): void;
    openImport(): void;
    exportClosed(): void;
  };
  const page = (fixture: ReturnType<typeof render>) =>
    fixture.componentInstance as unknown as ExportPage;
  const posts = (request: ReturnType<typeof vi.fn>) =>
    request.mock.calls.filter(([path]) => path === '/api/users/exports');
  const landedJob = () =>
    jobDetailSchema.parse({
      jobId: '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
      displayId: 'EXP-001',
      revision: 4,
      action: 'export-users',
      status: 'completed',
      entityType: 'user',
      scope: { kind: 'rows', deviceCount: 48 },
      requestedBy: { id: person, displayName: 'Local Admin' },
      createdAt: '2026-12-24T12:00:00.000Z',
      startedAt: '2026-12-24T12:00:01.000Z',
      finishedAt: '2026-12-24T12:00:05.000Z',
      progress: {
        total: 48,
        succeeded: 48,
        failed: 0,
        unknown: 0,
        skipped: 0,
        expired: 0,
        cancelled: 0,
        pending: 0,
      },
      cancelRequest: null,
      failure: null,
      confirmedBy: null,
      previewDisplayId: null,
      changes: null,
      commandType: null,
      statusAction: null,
      deprovisionReason: null,
      targetOrgUnitPaths: [],
      canCancel: false,
      correlationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      latestActivity: {
        at: '2026-12-24T12:00:05.000Z',
        failed: { count: 0, operations: [] },
        unknown: { count: 0, operations: [] },
      },
      phase: null,
      exportSummary: { purpose: 'edit' },
      importSummary: null,
      exportFile: {
        name: 'users-for-editing-EXP-001.csv',
        format: 'csv',
        sizeBytes: 11400,
        rows: 48,
        columns: 21,
        expiresAt: null,
        sheetUrl: null,
        canDownload: true,
      },
      importSource: null,
      plan: null,
      importDisplayId: null,
      planJobs: null,
      executionCounts: null,
    });

  it('opens both paths without users:write and sends no POST', () => {
    const request = vi.fn();
    const store = exportSetup({ ...base, request: request as never });
    const fixture = render();
    const grid = vi
      .spyOn(UserGrid.prototype, 'reportColumns')
      .mockReturnValue([
        'fullName',
        'primaryEmail',
        'attr:Student.grade_level',
      ]);
    try {
      page(fixture).openExport();
      const exportStore = TestBed.inject(UserExportStore);
      expect(exportStore.open()).toBe(true);
      expect(exportStore.purpose()).toBe('edit');
      expect(exportStore.step()).toBe('configure');
      expect(posts(request)).toHaveLength(0);
      // No write dialog and no editable write request from the exporter.
      expect(
        fixture.nativeElement.querySelector('app-user-account-bulk-dialog'),
      ).toBeNull();
      expect(store.selection.applyOps).not.toHaveBeenCalled();

      exportStore.close();
      page(fixture).openReport();
      expect(exportStore.open()).toBe(true);
      expect(exportStore.purpose()).toBe('report');
      expect(exportStore.step()).toBe('configure');
      expect(exportStore.columns()).toEqual([
        'fullName',
        'primaryEmail',
        'attr:Student.grade_level',
      ]);
      expect(posts(request)).toHaveLength(0);
    } finally {
      grid.mockRestore();
    }
  });

  it('refuses a report from the handler when the grid has no visible columns', () => {
    exportSetup({ ...base });
    const fixture = render();
    const grid = vi
      .spyOn(UserGrid.prototype, 'reportColumns')
      .mockReturnValue([]);
    try {
      page(fixture).openReport();
      expect(TestBed.inject(UserExportStore).open()).toBe(false);
    } finally {
      grid.mockRestore();
    }
  });

  it.each([
    ['offline', { ...base, offline: true }],
    ['an empty selection', { ...base, selectedCount: 0 }],
    ['no connected customer', { ...base, sync: null }],
    [
      'grants without export coverage',
      {
        ...base,
        coverage: ['users:read', 'users:bulk-actions'],
      },
    ],
    [
      'missing Bulk Actions',
      { ...base, actions: ['users:read', 'users:export'] },
    ],
    [
      'missing User Read',
      { ...base, actions: ['users:bulk-actions', 'users:export'] },
    ],
  ])('opens neither path directly with %s', (_, options) => {
    exportSetup(options);
    const fixture = render();
    const grid = vi
      .spyOn(UserGrid.prototype, 'reportColumns')
      .mockReturnValue(['fullName', 'primaryEmail']);
    try {
      page(fixture).openExport();
      page(fixture).openReport();
      const exportStore = TestBed.inject(UserExportStore);
      expect(exportStore.open()).toBe(false);
      expect(exportStore.purpose()).toBe('edit');
    } finally {
      grid.mockRestore();
    }
  });

  it('sends no POST when Users Export coverage is lost while the edit setup is open', async () => {
    const request = vi.fn();
    const store = exportSetup({ ...base, request: request as never });
    const fixture = render();
    page(fixture).openExport();
    const exportStore = TestBed.inject(UserExportStore);
    expect(exportStore.open()).toBe(true);
    store.session.set({
      ...store.session()!,
      identity: {
        ...store.session()!.identity,
        assetCoverage: store
          .session()!
          .identity.assetCoverage.filter(
            (entry) => entry.action !== 'users:export',
          ),
      },
    });
    fixture.detectChanges();
    expect(
      await exportStore.submit({
        gridId: 'users',
        tabId: store.selectionTab,
        purpose: 'edit',
        sort: { field: 'fullName', direction: 'asc' },
        columns: [],
      }),
    ).toBe(false);
    expect(posts(request)).toHaveLength(0);
  });

  const menuEntries = () =>
    [
      ...document.querySelectorAll<HTMLButtonElement>(
        '.mat-mdc-menu-panel [mat-menu-item]',
      ),
    ].map((item) => ({
      item,
      label: item.textContent?.replace(/\s+/g, ' ').trim(),
    }));
  it('opens Import only with User Write, online and a connection, on the menu and the handler (guard 1)', async () => {
    const importActions = ['users:read', 'users:write', 'users:bulk-actions'];
    const failures: [string, Parameters<typeof setup>[0]][] = [
      [
        'missing User Write',
        { ...base, actions: ['users:read', 'users:bulk-actions'] },
      ],
      ['offline', { ...base, actions: importActions, offline: true }],
      ['no connection', { ...base, actions: importActions, connected: false }],
      [
        'no connected customer',
        { ...base, actions: importActions, sync: null },
      ],
      [
        'missing User Read',
        { ...base, actions: ['users:write', 'users:bulk-actions'] },
      ],
      [
        'missing User Bulk Actions',
        { ...base, actions: ['users:read', 'users:write'] },
      ],
    ];
    for (const [name, options] of failures) {
      TestBed.resetTestingModule();
      exportSetup(options);
      const fixture = render();
      page(fixture).openImport();
      expect(TestBed.inject(UserExportStore).open(), name).toBe(false);
      if (
        name === 'missing User Read' ||
        name === 'missing User Bulk Actions'
      ) {
        expect(button(fixture, 'Bulk Actions'), name).toBeUndefined();
      } else {
        const bulk = button(fixture, 'Bulk Actions');
        if (!bulk) {
          expect(name).toBe('no connected customer');
          continue;
        }
        bulk.click();
        fixture.detectChanges();
        const entry = menuEntries().find((item) =>
          item.label?.startsWith('Import'),
        )!;
        expect(entry, name).toBeTruthy();
        expect(entry.item.disabled, name).toBe(true);
        if (name === 'missing User Write')
          expect(entry.label).toContain(USER_IMPORT_NEEDS_WRITE);
        if (name === 'offline')
          expect(entry.label).toContain(USER_IMPORT_OFFLINE_TEXT);
        if (name === 'no connection' || name === 'no connected customer')
          expect(entry.label).toContain(USER_IMPORT_CONNECT_TEXT);
      }
    }
    TestBed.resetTestingModule();
    exportSetup({ ...base, actions: importActions });
    const fixture = render();
    const bulk = button(fixture, 'Bulk Actions')!;
    bulk.click();
    fixture.detectChanges();
    const entry = menuEntries().find((item) => item.label === 'Import')!;
    expect(entry.item.disabled).toBe(false);
    // The handler independently learns the same eligibility from the live state.
    page(fixture).openImport();
    const store = TestBed.inject(UserExportStore);
    expect(store.open()).toBe(true);
    expect(store.step()).toBe('import');
  });

  it('ignores a non-export ?job= value without a request or dialog', async () => {
    const request = vi.fn();
    exportSetup({ ...base, request: request as never });
    const fixture = render();
    const router = TestBed.inject(Router);
    router.setUpLocationChangeListener();
    await router.navigateByUrl('/users?job=JOB-1042');
    await flush();
    fixture.detectChanges();
    expect(request).not.toHaveBeenCalledWith('/api/jobs/JOB-1042');
    expect(TestBed.inject(UserExportStore).open()).toBe(false);
    expect(fixture.nativeElement.querySelector('[role="dialog"]')).toBeNull();
  });

  it('dismisses a pending landing on Back and preserves other parameters (S5-F2 F5)', async () => {
    const gate = deferred<Response>();
    const request = vi.fn((path: string) =>
      path === '/api/jobs/EXP-001'
        ? gate.promise
        : Response.json({}, { status: 404 }),
    );
    exportSetup({ ...base, request: request as never });
    const fixture = render();
    const router = TestBed.inject(Router);
    const location = TestBed.inject(Location);
    router.setUpLocationChangeListener();
    await router.navigateByUrl('/users?keep=1');
    await router.navigateByUrl('/users?keep=1&job=EXP-001');
    expect(request).toHaveBeenCalledWith('/api/jobs/EXP-001');
    expect(TestBed.inject(UserExportStore).open()).toBe(false);
    location.back();
    await flush();
    expect(router.url).toBe('/users?keep=1');
    gate.resolve(Response.json(landedJob()));
    await flush();
    fixture.detectChanges();
    const exportStore = TestBed.inject(UserExportStore);
    expect(exportStore.open()).toBe(false);
    expect(exportStore.job()).toBeNull();
    expect(exportStore.validLanding()).toBeNull();
    expect(exportStore.displayId()).toBeNull();
    expect(fixture.nativeElement.querySelector('[role="dialog"]')).toBeNull();
  });

  it('drops only job on close of a valid landing and reopens the same link (S5-F2 F5)', async () => {
    const request = vi.fn((path: string) =>
      path === '/api/jobs/EXP-001'
        ? Response.json(landedJob())
        : Response.json({}, { status: 404 }),
    );
    exportSetup({ ...base, request: request as never });
    const fixture = render();
    const router = TestBed.inject(Router);
    router.setUpLocationChangeListener();
    await router.navigateByUrl('/users?keep=1&job=EXP-001');
    await flush();
    fixture.detectChanges();
    const exportStore = TestBed.inject(UserExportStore);
    expect(exportStore.open()).toBe(true);
    expect(exportStore.validLanding()).toBe('EXP-001');
    expect(
      fixture.nativeElement.querySelector('[role="dialog"]'),
    ).not.toBeNull();
    exportStore.close();
    page(fixture).exportClosed();
    await vi.waitFor(() => expect(router.url).toBe('/users?keep=1'));
    expect(exportStore.open()).toBe(false);
    expect(exportStore.validLanding()).toBeNull();
    // The same link opens the dialog again.
    await router.navigateByUrl('/users?keep=1&job=EXP-001');
    await flush();
    fixture.detectChanges();
    expect(exportStore.open()).toBe(true);
    expect(exportStore.validLanding()).toBe('EXP-001');
  });

  it('dismisses a pending landing when the page is destroyed (S5-F2 F5)', async () => {
    const gate = deferred<Response>();
    const request = vi.fn(() => gate.promise);
    exportSetup({ ...base, request: request as never });
    const fixture = render();
    const router = TestBed.inject(Router);
    router.setUpLocationChangeListener();
    await router.navigateByUrl('/users?job=EXP-001');
    expect(request).toHaveBeenCalledWith('/api/jobs/EXP-001');
    fixture.destroy();
    gate.resolve(Response.json(landedJob()));
    await flush();
    const exportStore = TestBed.inject(UserExportStore);
    expect(exportStore.open()).toBe(false);
    expect(exportStore.job()).toBeNull();
    expect(exportStore.validLanding()).toBeNull();
    expect(exportStore.activeJobs().edit).toBeNull();
  });

  it.each(['edit', 'report'] as const)(
    'ends a grid-started %s dialog view on page destroy and re-reads on explicit reopen (S5-F2 F5)',
    async (purpose) => {
      const displayId = purpose === 'report' ? 'EXP-002' : 'EXP-001';
      const baseJob = landedJob();
      const detailFor = (canDownload: boolean) =>
        jobDetailSchema.parse({
          ...baseJob,
          displayId,
          exportSummary: { purpose },
          exportFile: {
            ...baseJob.exportFile!,
            name:
              purpose === 'report'
                ? `user-report-${displayId}.csv`
                : `users-for-editing-${displayId}.csv`,
            canDownload,
          },
        });
      const first = deferred<Response>();
      let reads = 0;
      const request = vi.fn((path: string, body?: unknown) => {
        if (path === '/api/users/exports') {
          const sent = (body as { purpose: string }).purpose;
          return Response.json(
            {
              jobId: '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
              displayId: sent === 'report' ? 'EXP-002' : 'EXP-001',
              status: 'accepted',
              rows: 48,
              omittedCount: 2,
            },
            { status: 201 },
          );
        }
        if (path === `/api/jobs/${displayId}`) {
          reads += 1;
          return reads === 1 ? first.promise : Response.json(detailFor(false));
        }
        return Response.json({}, { status: 404 });
      });
      exportSetup({ ...base, request: request as never });
      const fixture = render();
      const grid = vi
        .spyOn(UserGrid.prototype, 'reportColumns')
        .mockReturnValue(['fullName']);
      try {
        if (purpose === 'report') page(fixture).openReport();
        else page(fixture).openExport();
        const exportStore = TestBed.inject(UserExportStore);
        expect(exportStore.open()).toBe(true);
        const body = exportStore.profile.exportRequest(
          {
            gridId: 'users',
            tabId: '6f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
            sort: { field: 'fullName', direction: 'asc' },
          },
          {
            purpose,
            format: 'csv',
            schedule: null,
            columns: purpose === 'report' ? ['fullName'] : [],
          },
        );
        expect(await exportStore.submit(body)).toBe(true);
        await flush();
        expect(exportStore.open()).toBe(true);
        expect(exportStore.displayId()).toBe(displayId);
        expect(exportStore.job()).toBeNull();
        expect(reads).toBe(1);

        // Page destroy ends the grid-started view and fences the held read.
        fixture.destroy();
        await flush();
        expect(exportStore.open()).toBe(false);
        expect(exportStore.job()).toBeNull();
        expect(exportStore.displayId()).toBeNull();
        expect(exportStore.activeJobs()[purpose]?.displayId).toBe(displayId);
        first.resolve(Response.json(detailFor(true)));
        await flush();
        expect(exportStore.open()).toBe(false);
        expect(exportStore.job()).toBeNull();
        expect(exportStore.displayId()).toBeNull();

        // The bare page shows no dialog or link; an explicit reopen reads first.
        const reopened = render();
        reopened.detectChanges();
        expect(
          reopened.nativeElement.querySelector('[role="dialog"]'),
        ).toBeNull();
        expect(reopened.nativeElement.querySelector('a[download]')).toBeNull();
        if (purpose === 'report') page(reopened).openReport();
        else page(reopened).openExport();
        await flush();
        reopened.detectChanges();
        expect(reads).toBe(2);
        expect(exportStore.job()?.displayId).toBe(displayId);
        expect(exportStore.job()?.exportFile?.canDownload).toBe(false);
        expect(reopened.nativeElement.querySelector('a[download]')).toBeNull();
        expect(posts(request)).toHaveLength(1);
      } finally {
        grid.mockRestore();
      }
    },
  );
});
