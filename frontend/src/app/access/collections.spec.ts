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

const rows = () => [
  collection(21, 'Jones Middle', 1, ['/Schools/Jones'], 0),
  collection(22, 'North Cluster', 2, ['/Schools/Smith', '/Schools/Jones'], 1),
  collection(23, 'Smith Elementary', 1, ['/Schools/Smith'], 1),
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
    ['Jones Middle', '1', '/Schools/Jones', '0', ''],
    ['North Cluster', '2', '/Schools/Smith, /Schools/Jones', '1', ''],
    ['Smith Elementary', '1', '/Schools/Smith', '1', ''],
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
    'Open collection Jones Middle',
    'Open collection North Cluster',
    'Open collection Smith Elementary',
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
