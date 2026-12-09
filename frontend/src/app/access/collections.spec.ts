import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { AuthStore } from '../auth.store';
import { AccessStore } from './access.store';
import { AccessCollections } from './collections';

/**
 * Guards U3, U4, and U17 of card S1-F2: the manage controls, the list cells, and one list
 * read for any row count.
 */

const collection = (
  n: number,
  name: string,
  entryCount: number,
  paths: string[],
  assignmentCount: number,
) => ({
  collectionId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  name,
  entryCount,
  missingCount: 0,
  paths,
  deviceCount: 455,
  assignmentCount,
  revision: 1,
});

/**
 * The answer order is deliberately not ascending, so a client sort fails U4.
 */
const rows = () => [
  collection(23, 'Smith Elementary', 1, ['/Schools/Smith'], 1),
  collection(21, 'Jones Middle', 1, ['/Schools/Jones'], 0),
  collection(22, 'North Cluster', 2, ['/Schools/Smith', '/Schools/Jones'], 1),
];

function setup(
  items = rows(),
  canManage = true,
): {
  element: HTMLElement;
  request: ReturnType<typeof vi.fn>;
  fixture: ReturnType<typeof TestBed.createComponent<AccessCollections>>;
} {
  const request = vi.fn(async (path: string) => {
    if (path === '/api/access/collections') return Response.json({ items });
    return Response.json({});
  });
  TestBed.configureTestingModule({
    providers: [
      {
        provide: AuthStore,
        useValue: {
          request,
          session: () => ({
            identity: {
              id: 'actor',
              permissionVersion: 1,
              grants: [],
              preferences: { theme: 'light', navigationCollapsed: false },
            },
            csrfToken: 'session',
          }),
          interrupted: () => false,
          metadata: () => ({ phase: 3 }),
          can: (action: string) =>
            canManage || action !== 'platform-users:manage',
        },
      },
    ],
  });
  const store = TestBed.inject(AccessStore);
  expect(store).toBeTruthy();
  const fixture = TestBed.createComponent(AccessCollections);
  fixture.detectChanges();
  return { element: fixture.nativeElement, request, fixture };
}

async function ready(
  fixture: ReturnType<typeof TestBed.createComponent<AccessCollections>>,
): Promise<void> {
  await fixture.whenStable();
  await new Promise((resolve) => setTimeout(resolve, 0));
  TestBed.tick();
  fixture.detectChanges();
}

function tableOf(element: HTMLElement): HTMLElement {
  const table = element.querySelector<HTMLElement>('table.cat-grid');
  if (!table) throw new Error('No table');
  return table;
}

function bodyRows(element: HTMLElement): string[][] {
  return [...tableOf(element).querySelectorAll('tbody tr')].map((row) =>
    [...row.querySelectorAll('td')].map(
      (cell) => cell.textContent?.trim() ?? '',
    ),
  );
}

it('sends one list read for 3 rows', async () => {
  const { element, request, fixture } = setup();
  await ready(fixture);
  expect(
    request.mock.calls.filter(([path]) => path === '/api/access/collections'),
  ).toHaveLength(1);
  expect(bodyRows(element)).toHaveLength(3);
});

it('sends one list read for 500 rows and draws no read per row', async () => {
  const many = Array.from({ length: 500 }, (_, index) =>
    collection(
      1000 + index,
      `Collection ${String(index).padStart(3, '0')}`,
      index % 5,
      ['/Schools/Smith'],
      index % 2,
    ),
  );
  const { element, request, fixture } = setup(many);
  await ready(fixture);
  expect(
    request.mock.calls.filter(([path]) => path === '/api/access/collections'),
  ).toHaveLength(1);
  expect(bodyRows(element)).toHaveLength(500);
});

it('keeps the answer order and joins the paths with a comma and a space', async () => {
  const { element, fixture } = setup();
  await ready(fixture);
  expect(bodyRows(element)).toEqual([
    ['Smith Elementary', '1', '/Schools/Smith', '1', ''],
    ['Jones Middle', '1', '/Schools/Jones', '0', ''],
    ['North Cluster', '2', '/Schools/Smith, /Schools/Jones', '1', ''],
  ]);
});

it('hides the create button and the links without platform-users:manage', async () => {
  const { element, fixture } = setup(rows(), false);
  await ready(fixture);
  expect(element.querySelector('#create-collection-toolbar')).toBeNull();
  expect(element.querySelector('[data-collection-id]')).toBeNull();
  // The names stay as plain text.
  expect(tableOf(element).textContent).toContain('North Cluster');
});

it('shows the create button and one link per row with platform-users:manage', async () => {
  const { element, fixture } = setup();
  await ready(fixture);
  expect(element.querySelector('#create-collection-toolbar')).toBeTruthy();
  const links = [
    ...tableOf(element).querySelectorAll('button[data-collection-id]'),
  ];
  expect(links.map((link) => link.getAttribute('aria-label'))).toEqual([
    'Open collection Smith Elementary',
    'Open collection Jones Middle',
    'Open collection North Cluster',
  ]);
});

it('draws the header row and no body row for an empty list', async () => {
  const { element, fixture } = setup([]);
  await ready(fixture);
  expect(tableOf(element).querySelectorAll('tbody tr')).toHaveLength(0);
  expect(tableOf(element).querySelectorAll('thead th').length).toBeGreaterThan(
    0,
  );
  // No frame draws an empty card, so the page adds none.
  expect(element.textContent).not.toContain(
    'orgunit collections are unavailable',
  );
});

it('shows the error card with Try again in place of the table when the list read fails', async () => {
  const request = vi.fn(async () => Response.json({}, { status: 503 }));
  TestBed.configureTestingModule({
    providers: [
      {
        provide: AuthStore,
        useValue: {
          request,
          session: () => ({
            identity: {
              id: 'actor',
              permissionVersion: 1,
              grants: [],
              preferences: { theme: 'light', navigationCollapsed: false },
            },
            csrfToken: 'session',
          }),
          interrupted: () => false,
          metadata: () => ({ phase: 3 }),
          can: () => true,
        },
      },
    ],
  });
  TestBed.inject(AccessStore);
  const fixture = TestBed.createComponent(AccessCollections);
  fixture.detectChanges();
  await ready(fixture);
  const element: HTMLElement = fixture.nativeElement;
  expect(element.querySelector('table.cat-grid')).toBeNull();
  expect(element.textContent).toContain('OrgUnit collections are unavailable');
  expect(element.textContent).toContain(
    'Access settings are unavailable. Try again.',
  );
  expect(element.querySelector('#collections-retry')).toBeTruthy();
});

/**
 * R2: a closed editor drops its hierarchy, its detail, its reads, and its replays. The tests
 * release the answers of both editor lifetimes in both orders.
 */
const NORTH_ID = `00000000-0000-4000-8000-000000000022`;

interface Held {
  path: string;
  resolve: (response: Response) => void;
}

function deferredSetup(): {
  element: HTMLElement;
  store: InstanceType<typeof AccessStore>;
  fixture: ReturnType<typeof TestBed.createComponent<AccessCollections>>;
  held: Held[];
} {
  const held: Held[] = [];
  const request = vi.fn(
    (path: string) =>
      new Promise<Response>((resolve) => {
        if (path === '/api/access/collections')
          resolve(Response.json({ items: rows() }));
        else held.push({ path, resolve });
      }),
  );
  TestBed.configureTestingModule({
    providers: [
      {
        provide: AuthStore,
        useValue: {
          request,
          session: () => ({
            identity: {
              id: 'actor',
              permissionVersion: 1,
              grants: [],
              preferences: { theme: 'light', navigationCollapsed: false },
            },
            csrfToken: 'session',
          }),
          interrupted: () => false,
          metadata: () => ({ phase: 3 }),
          can: () => true,
        },
      },
    ],
  });
  const store = TestBed.inject(AccessStore);
  const fixture = TestBed.createComponent(AccessCollections);
  fixture.detectChanges();
  return { element: fixture.nativeElement, store, fixture, held };
}

const collectionDetail = (name: string) =>
  Response.json({
    collectionId: NORTH_ID,
    name,
    revision: 1,
    entries: [
      {
        orgUnitId: 'ou-6',
        orgUnitPath: '/Schools/Smith',
        lastKnownPath: '/Schools/Smith',
        includeDescendants: false,
        missing: false,
        coveredUnitCount: 0,
      },
    ],
  });

const collectionUnits = (smith: string) =>
  Response.json({
    hierarchy: {
      revision: 3,
      refreshedAt: '2026-11-30T13:21:00Z',
      unitCount: 3,
      failure: null,
    },
    units: [
      {
        orgUnitId: 'ou-1',
        orgUnitPath: '/',
        name: 'All organization units',
        parentOrgUnitId: null,
      },
      {
        orgUnitId: 'ou-3',
        orgUnitPath: '/Schools',
        name: 'Schools',
        parentOrgUnitId: 'ou-1',
      },
      {
        orgUnitId: 'ou-6',
        orgUnitPath: '/Schools/Smith',
        name: smith,
        parentOrgUnitId: 'ou-3',
      },
    ],
  });

async function openEditor(
  fixture: ReturnType<typeof TestBed.createComponent<AccessCollections>>,
): Promise<HTMLElement> {
  const element: HTMLElement = fixture.nativeElement;
  const opener = element.querySelector<HTMLElement>(
    `[data-collection-id="${NORTH_ID}"]`,
  );
  if (!opener) throw new Error('No collection link');
  opener.click();
  await ready(fixture);
  return opener;
}

async function closeEditor(
  fixture: ReturnType<typeof TestBed.createComponent<AccessCollections>>,
): Promise<void> {
  const element: HTMLElement = fixture.nativeElement;
  const cancel = [...element.querySelectorAll('button')].find(
    (item) => item.textContent?.trim() === 'Cancel',
  );
  if (!cancel) throw new Error('No Cancel button');
  cancel.click();
  await ready(fixture);
}

function nameField(element: HTMLElement): HTMLInputElement {
  const input = element.querySelector<HTMLInputElement>('.name-row input');
  if (!input) throw new Error('No name field');
  return input;
}

it('drops the first editor hierarchy when its answer arrives after a reopen', async () => {
  const { element, store, fixture, held } = deferredSetup();
  await ready(fixture);
  await openEditor(fixture);
  expect(held.map((item) => item.path)).toEqual([
    `/api/access/collections/${NORTH_ID}`,
    '/api/access/org-units',
  ]);
  await closeEditor(fixture);
  // The held data and the reads of the closed editor are gone.
  expect(store.orgUnits()).toBeNull();
  expect(store.collectionDetail()).toBeNull();
  await openEditor(fixture);
  expect(held).toHaveLength(4);
  // The reopened editor answers first.
  held[2].resolve(collectionDetail('Fresh Cluster'));
  held[3].resolve(collectionUnits('Fresh Smith'));
  await ready(fixture);
  expect(nameField(element).value).toBe('Fresh Cluster');
  expect(element.textContent).toContain('Fresh Smith');
  // The first editor answers late and publishes nothing.
  held[0].resolve(collectionDetail('Stale Cluster'));
  held[1].resolve(collectionUnits('Stale Smith'));
  await ready(fixture);
  expect(nameField(element).value).toBe('Fresh Cluster');
  expect(element.textContent).toContain('Fresh Smith');
  expect(element.textContent).not.toContain('Stale');
});

it('drops the first editor hierarchy when its answer arrives before the reopen answer', async () => {
  const { element, store, fixture, held } = deferredSetup();
  await ready(fixture);
  await openEditor(fixture);
  await closeEditor(fixture);
  await openEditor(fixture);
  expect(held).toHaveLength(4);
  // The first editor answers while the reopened editor waits.
  held[0].resolve(collectionDetail('Stale Cluster'));
  held[1].resolve(collectionUnits('Stale Smith'));
  await ready(fixture);
  expect(element.textContent).not.toContain('Stale');
  expect(store.orgUnits()).toBeNull();
  expect(store.collectionDetail()).toBeNull();
  // The reopened editor answers.
  held[2].resolve(collectionDetail('Fresh Cluster'));
  held[3].resolve(collectionUnits('Fresh Smith'));
  await ready(fixture);
  expect(nameField(element).value).toBe('Fresh Cluster');
  expect(element.textContent).toContain('Fresh Smith');
});

it('opens the editor with one detail read and one hierarchy read for 10,000 units', async () => {
  // U17: an editor open sends one detail read and one org-units read, never one per unit.
  const large = [
    {
      orgUnitId: 'ou-1',
      orgUnitPath: '/',
      name: 'All organization units',
      parentOrgUnitId: null,
    },
    ...Array.from({ length: 9_999 }, (_, index) => ({
      orgUnitId: `ou-${index + 2}`,
      orgUnitPath: `/Unit ${index + 1}`,
      name: `Unit ${index + 1}`,
      parentOrgUnitId: 'ou-1',
    })),
  ];
  const request = vi.fn(async (path: string) => {
    if (path === '/api/access/collections')
      return Response.json({ items: rows() });
    if (path === `/api/access/collections/${NORTH_ID}`)
      return collectionDetail('North Cluster');
    if (path === '/api/access/org-units')
      return Response.json({
        hierarchy: {
          revision: 3,
          refreshedAt: '2026-11-30T13:21:00Z',
          unitCount: large.length,
          failure: null,
        },
        units: large,
      });
    return Response.json({});
  });
  TestBed.configureTestingModule({
    providers: [
      {
        provide: AuthStore,
        useValue: {
          request,
          session: () => ({
            identity: {
              id: 'actor',
              permissionVersion: 1,
              grants: [],
              preferences: { theme: 'light', navigationCollapsed: false },
            },
            csrfToken: 'session',
          }),
          interrupted: () => false,
          metadata: () => ({ phase: 3 }),
          can: () => true,
        },
      },
    ],
  });
  expect(TestBed.inject(AccessStore)).toBeTruthy();
  const fixture = TestBed.createComponent(AccessCollections);
  fixture.detectChanges();
  await ready(fixture);
  await openEditor(fixture);
  expect(
    request.mock.calls.filter(
      ([path]) => path === `/api/access/collections/${NORTH_ID}`,
    ),
  ).toHaveLength(1);
  expect(
    request.mock.calls.filter(([path]) => path === '/api/access/org-units'),
  ).toHaveLength(1);
});
