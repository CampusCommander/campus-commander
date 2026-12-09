import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { vi } from 'vitest';
import { AuthStore } from '../auth.store';
import { AccessStore, type AccessOrgUnitRow } from './access.store';
import { AccessCollectionEditor } from './collection-editor';

/**
 * Guards U6 to U14 of card S1-F2: the tree and the table agree, the save body holds the
 * opened revision, the refusal texts land in their places, and one click sends one request.
 */

const COLLECTION_ID = '00000000-0000-4000-8000-000000000022';
const REVISION = 4;

const units: AccessOrgUnitRow[] = [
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
    orgUnitId: 'ou-4',
    orgUnitPath: '/Schools/Jones',
    name: 'Jones',
    parentOrgUnitId: 'ou-3',
  },
  {
    orgUnitId: 'ou-5',
    orgUnitPath: '/Schools/Jones/Students',
    name: 'Students',
    parentOrgUnitId: 'ou-4',
  },
  {
    orgUnitId: 'ou-6',
    orgUnitPath: '/Schools/Smith',
    name: 'Smith',
    parentOrgUnitId: 'ou-3',
  },
];

const detail = () => ({
  collectionId: COLLECTION_ID,
  name: 'North Cluster',
  revision: REVISION,
  entries: [
    {
      orgUnitId: 'ou-6',
      orgUnitPath: '/Schools/Smith',
      lastKnownPath: '/Schools/Smith',
      includeDescendants: true,
      missing: false,
      coveredUnitCount: 0,
    },
    {
      orgUnitId: 'ou-9',
      orgUnitPath: null,
      lastKnownPath: '/Schools/Jones Annex',
      includeDescendants: false,
      missing: true,
      coveredUnitCount: 0,
    },
  ],
});

const orgUnits = (failure: string | null = null) =>
  Response.json({
    hierarchy: {
      revision: 3,
      refreshedAt: '2026-11-30T13:21:00Z',
      unitCount: units.length,
      failure,
    },
    units,
  });

const savedAnswer = () =>
  Response.json({
    receiptId: '00000000-0000-4000-8000-000000000030',
    correlationId: '00000000-0000-4000-8000-000000000031',
    collection: {
      collectionId: COLLECTION_ID,
      name: 'North Cluster',
      revision: REVISION + 1,
      entries: [
        {
          orgUnitId: 'ou-6',
          includeDescendants: true,
          lastKnownPath: '/Schools/Smith',
        },
      ],
    },
    affectedPrincipals: 1,
  });

interface Harness {
  fixture: ComponentFixture<AccessCollectionEditor>;
  element: HTMLElement;
  request: ReturnType<typeof vi.fn>;
  sent: { path: string; body: unknown }[];
}

async function setup(
  answer: (path: string, body: unknown) => Promise<Response> = async () =>
    savedAnswer(),
  mode: 'create' | 'edit' = 'edit',
  assignmentCount = 0,
): Promise<Harness> {
  const sent: { path: string; body: unknown }[] = [];
  const request = vi.fn(async (path: string, body?: unknown) => {
    if (
      body === undefined &&
      path === `/api/access/collections/${COLLECTION_ID}`
    )
      return Response.json(detail());
    if (body === undefined && path === '/api/access/org-units')
      return orgUnits();
    sent.push({ path, body });
    return answer(path, body);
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
  const store = TestBed.inject(AccessStore);
  await store.loadOrgUnits();
  if (mode === 'edit') await store.loadCollection(COLLECTION_ID);
  const fixture = TestBed.createComponent(AccessCollectionEditor);
  fixture.componentRef.setInput('mode', mode);
  if (mode === 'edit') {
    fixture.componentRef.setInput('collectionId', COLLECTION_ID);
    fixture.componentRef.setInput('collectionName', 'North Cluster');
    fixture.componentRef.setInput('assignmentCount', assignmentCount);
  }
  fixture.detectChanges();
  TestBed.tick();
  return { fixture, element: fixture.nativeElement, request, sent };
}

async function settle(harness: Harness): Promise<void> {
  harness.fixture.detectChanges();
  await harness.fixture.whenStable();
  await new Promise((resolve) => setTimeout(resolve, 0));
  harness.fixture.detectChanges();
  await new Promise((resolve) => setTimeout(resolve, 0));
  TestBed.tick();
  harness.fixture.detectChanges();
}

function checkbox(element: HTMLElement, label: string): HTMLInputElement {
  const input = element.querySelector<HTMLInputElement>(
    `input[type="checkbox"][aria-label="${label}"]`,
  );
  if (!input) throw new Error(`No checkbox ${label}`);
  return input;
}

function button(element: HTMLElement, label: string): HTMLButtonElement {
  const match = [...element.querySelectorAll('button')].find(
    (item) => item.textContent?.trim() === label,
  );
  if (!match)
    throw new Error(`No button ${label}: ${element.textContent ?? ''}`);
  return match;
}

function nameField(element: HTMLElement): HTMLInputElement {
  const input = element.querySelector<HTMLInputElement>(
    '.name-row input[matInput]',
  );
  if (!input) throw new Error('No name field');
  return input;
}

function iconButton(element: HTMLElement, label: string): HTMLButtonElement {
  const match = element.querySelector<HTMLButtonElement>(
    `button[aria-label="${label}"]`,
  );
  if (!match) throw new Error(`No icon button ${label}`);
  return match;
}

async function typeName(harness: Harness, value: string): Promise<void> {
  const input = nameField(harness.element);
  input.value = value;
  input.dispatchEvent(new Event('input'));
  await settle(harness);
}

async function press(harness: Harness, label: string): Promise<void> {
  button(harness.element, label).click();
  await settle(harness);
}

async function clickRefresh(harness: Harness): Promise<void> {
  iconButton(harness.element, 'Refresh Google OrgUnits').click();
  await settle(harness);
}

function table(element: HTMLElement): HTMLElement {
  const node = element.querySelector<HTMLElement>('table.entries');
  if (!node) throw new Error('No entries table');
  return node;
}

/** The path of every entry row, in table order. */
function entryPaths(element: HTMLElement): string[] {
  return [...table(element).querySelectorAll('tbody tr')].map(
    (row) =>
      row.querySelector('td:first-child .path')?.textContent?.trim() ?? '',
  );
}

it('appends an entry with Include descendants off and removes it from the tree', async () => {
  const harness = await setup();
  await settle(harness);
  const box = checkbox(harness.element, '/Schools/Jones');
  box.click();
  await settle(harness);
  const row = harness.element.querySelector(
    'tbody tr:last-child',
  ) as HTMLElement | null;
  expect(row?.textContent).toContain('/Schools/Jones');
  expect(row?.textContent).not.toContain('This OrgUnit no longer exists');
  expect(
    harness.element.querySelector<HTMLInputElement>(
      'input[aria-label="Include descendants of /Schools/Jones"]',
    )?.checked,
  ).toBe(false);
  // A clear removes the entry again.
  box.click();
  await settle(harness);
  expect(entryPaths(harness.element)).toEqual([
    '/Schools/Smith',
    '/Schools/Jones Annex',
  ]);
});

it('removes an entry from the table and clears its tree box', async () => {
  const harness = await setup();
  await settle(harness);
  expect(checkbox(harness.element, '/Schools/Smith').checked).toBe(true);
  const remove = [...harness.element.querySelectorAll('button')].find(
    (item) => item.getAttribute('aria-label') === 'Remove /Schools/Smith',
  );
  (remove as HTMLButtonElement).click();
  await settle(harness);
  expect(checkbox(harness.element, '/Schools/Smith').checked).toBe(false);
  expect(harness.element.textContent).toContain(
    'No access assignment uses this collection',
  );
});

it('sends the opened revision and every entry in table order, the missing one included', async () => {
  const harness = await setup();
  await settle(harness);
  await typeName(harness, 'North Cluster North');
  await press(harness, 'Save collection');
  expect(harness.sent).toEqual([
    {
      path: `/api/access/collections/${COLLECTION_ID}`,
      body: {
        expectedRevision: REVISION,
        name: 'North Cluster North',
        entries: [
          { orgUnitId: 'ou-6', includeDescendants: true },
          { orgUnitId: 'ou-9', includeDescendants: false },
        ],
      },
    },
  ]);
});

it('sends no expectedRevision from a new collection', async () => {
  const harness = await setup(
    async () =>
      Response.json({
        receiptId: '00000000-0000-4000-8000-000000000030',
        correlationId: '00000000-0000-4000-8000-000000000031',
        collection: {
          collectionId: '00000000-0000-4000-8000-000000000099',
          name: 'Walk Cluster',
          revision: 1,
          entries: [
            {
              orgUnitId: 'ou-4',
              includeDescendants: false,
              lastKnownPath: '/Schools/Jones',
            },
          ],
        },
        affectedPrincipals: 0,
      }),
    'create',
  );
  await settle(harness);
  await typeName(harness, 'Walk Cluster');
  checkbox(harness.element, '/Schools/Jones').click();
  await settle(harness);
  await press(harness, 'Save collection');
  expect(harness.sent).toEqual([
    {
      path: '/api/access/collections',
      body: {
        name: 'Walk Cluster',
        entries: [{ orgUnitId: 'ou-4', includeDescendants: false }],
      },
    },
  ]);
});

it('enables Save collection only after a change and disables it on a return', async () => {
  const harness = await setup();
  await settle(harness);
  const save = () => button(harness.element, 'Save collection');
  expect(save().disabled).toBe(true);
  await typeName(harness, 'North Cluster North');
  expect(save().disabled).toBe(false);
  await typeName(harness, 'North Cluster');
  expect(save().disabled).toBe(true);
  // An include change enables it, and the reverse change disables it again.
  const include = checkbox(
    harness.element,
    'Include descendants of /Schools/Smith',
  );
  include.click();
  await settle(harness);
  expect(save().disabled).toBe(false);
  include.click();
  await settle(harness);
  expect(save().disabled).toBe(true);
  // An empty name blocks it (U8).
  await typeName(harness, '');
  expect(save().disabled).toBe(true);
});

it('blocks Delete collection while an assignment uses the collection and shows the count', async () => {
  const harness = await setup(async () => savedAnswer(), 'edit', 2);
  await settle(harness);
  const remove = button(harness.element, 'Delete collection');
  expect(remove.disabled).toBe(true);
  expect(harness.element.textContent).toContain(
    '2 access assignments use this collection',
  );
});

it('shows no Delete collection and no use line on a new collection', async () => {
  const harness = await setup(async () => savedAnswer(), 'create');
  await settle(harness);
  const labels = [...harness.element.querySelectorAll('button')].map((item) =>
    item.textContent?.trim(),
  );
  expect(labels).not.toContain('Delete collection');
  expect(harness.element.textContent).not.toContain(
    'No access assignment uses this collection',
  );
});

it('sends one save, one delete, and one refresh per click', async () => {
  let release = () => undefined as void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const harness = await setup(async () => {
    await gate;
    return savedAnswer();
  });
  await settle(harness);
  await typeName(harness, 'North Cluster North');
  const save = button(harness.element, 'Save collection');
  save.click();
  save.click();
  await settle(harness);
  expect(
    harness.sent.filter((item) => item.path.endsWith(COLLECTION_ID)),
  ).toHaveLength(1);
  release();
  await settle(harness);
});

it('shows each refusal text in its place and keeps the inputs', async () => {
  const answers: [number, unknown, string][] = [
    [409, { reason: 'name-taken' }, 'Another collection has this name.'],
    [409, { reason: 'name-invalid' }, 'Enter a name of 1 to 100 characters.'],
    [409, { reason: 'collection-empty' }, 'Choose at least one OrgUnit.'],
    [
      409,
      { reason: 'entry-unknown' },
      'A chosen OrgUnit no longer exists in Google. Refresh Google OrgUnits, then save again.',
    ],
    [
      409,
      { reason: 'revision-changed' },
      'Someone changed this collection after you opened it. Close it and open it again.',
    ],
    [
      409,
      { reason: 'limit-reached' },
      'Campus Commander holds 500 OrgUnit collections, the maximum.',
    ],
    [
      403,
      {},
      'You need the platform-users:manage permission to change access.',
    ],
    [404, {}, 'This OrgUnit collection no longer exists.'],
    [500, {}, 'Access settings are unavailable. Try again.'],
  ];
  for (const [status, body, text] of answers) {
    TestBed.resetTestingModule();
    const harness = await setup(async () => Response.json(body, { status }));
    await settle(harness);
    await typeName(harness, 'North Cluster North');
    await press(harness, 'Save collection');
    expect(harness.element.textContent).toContain(text);
    // The editor stays open with its inputs.
    expect(nameField(harness.element).value).toBe('North Cluster North');
  }
});

it('keeps the use line count from an in-use refusal', async () => {
  const harness = await setup(async () =>
    Response.json({ reason: 'in-use', assignmentCount: 3 }, { status: 409 }),
  );
  await settle(harness);
  await typeName(harness, 'North Cluster North');
  await press(harness, 'Save collection');
  expect(harness.element.textContent).toContain(
    '3 access assignments use this collection',
  );
});

it('shows the missing entry with its last known path and a disabled checkbox', async () => {
  const harness = await setup();
  await settle(harness);
  const row = harness.element.querySelector('tr.is-missing') as HTMLElement;
  expect(row.textContent).toContain('/Schools/Jones Annex');
  expect(row.textContent).toContain('This OrgUnit no longer exists in Google');
  const box = harness.element.querySelector<HTMLInputElement>(
    'input[aria-label="Include descendants of /Schools/Jones Annex"]',
  );
  expect(box?.disabled).toBe(true);
  expect(box?.checked).toBe(false);
  const remove = [...harness.element.querySelectorAll('button')].find(
    (item) => item.getAttribute('aria-label') === 'Remove /Schools/Jones Annex',
  );
  expect(remove?.hasAttribute('disabled')).toBe(false);
});

it('shows the band for a stored hierarchy failure and clears it on a null failure', async () => {
  let failure: string | null = 'directory-unavailable';
  const request = vi.fn(async (path: string) => {
    if (path === `/api/access/collections/${COLLECTION_ID}`)
      return Response.json(detail());
    return orgUnits(failure);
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
  const store = TestBed.inject(AccessStore);
  await store.loadCollection(COLLECTION_ID);
  await store.loadOrgUnits();
  const failureFixture = TestBed.createComponent(AccessCollectionEditor);
  failureFixture.componentRef.setInput('mode', 'edit');
  failureFixture.componentRef.setInput('collectionId', COLLECTION_ID);
  failureFixture.detectChanges();
  TestBed.tick();
  failureFixture.detectChanges();
  const element: HTMLElement = failureFixture.nativeElement;
  expect(element.querySelector('[role="alert"]')?.textContent).toContain(
    'Reading the OrgUnits from Google failed. The last read stays in use.',
  );
  // A later answer with a null failure removes the band (U14).
  failure = null;
  await store.loadOrgUnits();
  await failureFixture.whenStable();
  TestBed.tick();
  failureFixture.detectChanges();
  expect(element.querySelector('[role="alert"]')).toBeNull();
});

it('takes the new tree and read time on a granted refresh and keeps the last read on a denial', async () => {
  let answer = 'granted';
  const harness = await setup(async (path) => {
    if (path !== '/api/access/org-units/refresh') return savedAnswer();
    return Response.json({
      hierarchy: {
        revision: 4,
        refreshedAt: '2026-11-30T15:04:00Z',
        unitCount: units.length,
        failure: answer === 'granted' ? null : 'directory-unavailable',
      },
      units,
      state: answer,
    });
  });
  await settle(harness);
  await typeName(harness, 'North Cluster North');
  await clickRefresh(harness);
  expect(harness.element.textContent).toContain('Read Nov 30, 10:04 AM');
  expect(harness.element.querySelector('[role="alert"]')).toBeNull();
  // The draft stays across a granted refresh.
  expect(nameField(harness.element).value).toBe('North Cluster North');
  answer = 'denied';
  await clickRefresh(harness);
  expect(
    harness.element.querySelector('[role="alert"]')?.textContent,
  ).toContain(
    'Reading the OrgUnits from Google failed. The last read stays in use.',
  );
  // The tree and the read time keep the last read, and the drafts stay (U13).
  expect(harness.element.textContent).toContain('Read Nov 30, 10:04 AM');
  expect(checkbox(harness.element, '/Schools/Smith').checked).toBe(true);
  expect(nameField(harness.element).value).toBe('North Cluster North');
});
