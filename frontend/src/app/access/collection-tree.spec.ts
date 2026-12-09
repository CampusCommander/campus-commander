import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { CollectionTree } from './collection-tree';
import { ROOT_ORG_UNIT_LABEL } from './access-messages';
import type { AccessOrgUnitRow } from './access.store';

/**
 * Guard U5 and U15 of card S1-F2: the covered set walks the parent chain, and a null read
 * draws an empty tree with the refresh control and no read time.
 */

/**
 * The rendered read time. DatePipe formats in the process zone, so build each expectation
 * in that same zone. The literal then holds under CI's UTC and a US Eastern host (R7).
 */
function readText(iso: string): string {
  return `Read ${new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(iso))}`;
}

const unit = (
  orgUnitId: string,
  orgUnitPath: string,
  name: string,
  parentOrgUnitId: string | null,
): AccessOrgUnitRow => ({
  orgUnitId,
  orgUnitPath,
  name,
  parentOrgUnitId,
});

const UNITS: AccessOrgUnitRow[] = [
  unit('ou-1', '/', 'All organization units', null),
  unit('ou-2', '/District Office', 'District Office', 'ou-1'),
  unit('ou-3', '/Schools', 'Schools', 'ou-1'),
  unit('ou-4', '/Schools/Jones', 'Jones', 'ou-3'),
  unit('ou-5', '/Schools/Jones/Students', 'Students', 'ou-4'),
  unit('ou-6', '/Schools/Smith', 'Smith', 'ou-3'),
  unit('ou-7', '/Schools/Smith/Staff', 'Staff', 'ou-6'),
  unit('ou-8', '/Schools/Smith/Students', 'Students', 'ou-6'),
  // The sibling whose path shares the prefix of `/Schools/Jones` but not its parent chain.
  unit('ou-9', '/Schools/Jones Annex', 'Jones Annex', 'ou-3'),
];

function setup(
  units: readonly AccessOrgUnitRow[] = UNITS,
  entries: readonly { orgUnitId: string; includeDescendants: boolean }[] = [],
  refreshedAt: string | null = '2026-11-30T13:21:00Z',
): { fixture: ComponentFixture<CollectionTree>; element: HTMLElement } {
  TestBed.configureTestingModule({});
  const fixture = TestBed.createComponent(CollectionTree);
  fixture.componentRef.setInput('units', units);
  fixture.componentRef.setInput('entries', entries);
  fixture.componentRef.setInput('refreshedAt', refreshedAt);
  fixture.detectChanges();
  TestBed.tick();
  fixture.detectChanges();
  return { fixture, element: fixture.nativeElement };
}

function checkbox(element: HTMLElement, label: string): HTMLInputElement {
  const input = element.querySelector<HTMLInputElement>(
    `input[type="checkbox"][aria-label="${label}"]`,
  );
  if (!input) throw new Error(`No checkbox ${label}`);
  return input;
}

function tag(element: HTMLElement, orgUnitId: string): string {
  const row = element.querySelector<HTMLElement>(
    `li[role="treeitem"][data-ou-id="${orgUnitId}"]`,
  );
  return row?.querySelector('.tag')?.textContent?.trim() ?? '';
}

it('marks the descendants of an included entry checked, disabled, and Included', () => {
  const { element } = setup(UNITS, [
    { orgUnitId: 'ou-6', includeDescendants: true },
  ]);
  for (const path of ['/Schools/Smith/Staff', '/Schools/Smith/Students']) {
    const box = checkbox(element, path);
    expect(box.checked).toBe(true);
    expect(box.disabled).toBe(true);
  }
  expect(tag(element, 'ou-7')).toBe('Included');
  expect(tag(element, 'ou-8')).toBe('Included');
  // The entry keeps its own checked box and no Included tag.
  expect(checkbox(element, '/Schools/Smith').checked).toBe(true);
  expect(tag(element, 'ou-6')).toBe('');
});

it('never marks a sibling that only shares the path prefix of an entry', () => {
  const { element } = setup(UNITS, [
    { orgUnitId: 'ou-4', includeDescendants: true },
  ]);
  expect(checkbox(element, '/Schools/Jones/Students').disabled).toBe(true);
  // `/Schools/Jones Annex` is a sibling of the entry, not a descendant.
  const annex = checkbox(element, '/Schools/Jones Annex');
  expect(annex.checked).toBe(false);
  expect(annex.disabled).toBe(false);
  expect(tag(element, 'ou-9')).toBe('');
});

it('clears the covered marks when Include descendants turns off', () => {
  const { fixture, element } = setup(UNITS, [
    { orgUnitId: 'ou-6', includeDescendants: true },
  ]);
  expect(checkbox(element, '/Schools/Smith/Staff').disabled).toBe(true);
  fixture.componentRef.setInput('entries', []);
  fixture.detectChanges();
  TestBed.tick();
  fixture.detectChanges();
  for (const path of ['/Schools/Smith/Staff', '/Schools/Smith/Students']) {
    const box = checkbox(element, path);
    expect(box.checked).toBe(false);
    expect(box.disabled).toBe(false);
  }
  expect(element.textContent).not.toContain('Included');
});

it('keeps an entry with Include descendants off and leaves its descendants unmarked', () => {
  const { element } = setup(UNITS, [
    { orgUnitId: 'ou-6', includeDescendants: false },
  ]);
  // The entry stays an entry, and its children are not covered (U5).
  expect(checkbox(element, '/Schools/Smith').checked).toBe(true);
  expect(checkbox(element, '/Schools/Smith').disabled).toBe(false);
  for (const path of ['/Schools/Smith/Staff', '/Schools/Smith/Students']) {
    const box = checkbox(element, path);
    expect(box.checked).toBe(false);
    expect(box.disabled).toBe(false);
  }
  expect(tag(element, 'ou-7')).toBe('');
  expect(element.textContent).not.toContain('Included');
});

it('marks an explicit entry that a proper ancestor covers', () => {
  const { element } = setup(UNITS, [
    { orgUnitId: 'ou-6', includeDescendants: true },
    // Staff is both an explicit entry and a covered descendant of Smith.
    { orgUnitId: 'ou-7', includeDescendants: false },
  ]);
  const staff = checkbox(element, '/Schools/Smith/Staff');
  expect(staff.checked).toBe(true);
  expect(staff.disabled).toBe(true);
  expect(tag(element, 'ou-7')).toBe('Included');
  // The sibling that only shares the path prefix stays unmarked.
  expect(checkbox(element, '/Schools/Jones Annex').disabled).toBe(false);
});

it('moves keyboard focus from a row to a covered row and back', async () => {
  const { element } = setup(UNITS, [
    { orgUnitId: 'ou-4', includeDescendants: true },
  ]);
  const jones = checkbox(element, '/Schools/Jones');
  jones.focus();
  expect(document.activeElement).toBe(jones);
  jones.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  const covered = element.querySelector<HTMLElement>(
    '[role="treeitem"][data-ou-id="ou-5"]',
  );
  // The disabled checkbox cannot take focus, so the covered treeitem does (R5).
  expect(covered).toBeTruthy();
  expect(document.activeElement).toBe(covered);
  covered?.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }),
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(document.activeElement).toBe(jones);
});

it('reports one toggle with the unit id and the new check state', () => {
  const { fixture, element } = setup(UNITS);
  const seen: { orgUnitId: string; checked: boolean }[] = [];
  fixture.componentInstance.toggled.subscribe((event) => seen.push(event));
  checkbox(element, '/District Office').click();
  fixture.detectChanges();
  expect(seen).toEqual([{ orgUnitId: 'ou-2', checked: true }]);
});

it('shows the root with the label and the accessible name of All organization units', () => {
  const { element } = setup(UNITS);
  expect(checkbox(element, ROOT_ORG_UNIT_LABEL)).toBeTruthy();
  const root = element.querySelector('li[role="treeitem"]');
  expect(root?.getAttribute('aria-label')).toBe(ROOT_ORG_UNIT_LABEL);
});

it('draws an empty tree with the refresh control and no read time when the read is null', () => {
  const { element } = setup([], [], null);
  expect(element.querySelectorAll('li[role="treeitem"]')).toHaveLength(0);
  expect(element.textContent).not.toContain('Read ');
  const refresh =
    element.querySelector<HTMLButtonElement>('#refresh-org-units');
  expect(refresh).toBeTruthy();
  expect(refresh?.disabled).toBe(false);
});

it('shows the read time of the answer', () => {
  const { element } = setup();
  expect(element.textContent).toContain(readText('2026-11-30T13:21:00Z'));
});

it('draws the band and an unusable-while-busy tree when the caller reports a failure', () => {
  TestBed.configureTestingModule({});
  const fixture = TestBed.createComponent(CollectionTree);
  fixture.componentRef.setInput('units', UNITS);
  fixture.componentRef.setInput('entries', []);
  fixture.componentRef.setInput('refreshedAt', '2026-11-30T13:21:00Z');
  fixture.componentRef.setInput('failed', true);
  fixture.componentRef.setInput('refreshing', true);
  fixture.detectChanges();
  TestBed.tick();
  fixture.detectChanges();
  const element: HTMLElement = fixture.nativeElement;
  const band = element.querySelector('[role="alert"]');
  expect(band?.textContent).toContain(
    'Reading the OrgUnits from Google failed. The last read stays in use.',
  );
  // U13: while pending the button carries aria-disabled and stays focusable.
  const refresh =
    element.querySelector<HTMLButtonElement>('#refresh-org-units');
  expect(refresh?.getAttribute('aria-disabled')).toBe('true');
  const bar = element.querySelector('[role="progressbar"]');
  expect(bar?.getAttribute('aria-label')).toBe('Reading OrgUnits from Google');
  expect(
    element.querySelector('ul[role="tree"]')?.getAttribute('aria-busy'),
  ).toBe('true');
  // The tree stays usable and the read time stays.
  expect(element.querySelectorAll('li[role="treeitem"]').length).toBe(
    UNITS.length,
  );
  expect(element.textContent).toContain(readText('2026-11-30T13:21:00Z'));
});

/**
 * Guard R5 of card S1-F2 Scope item 14: a hierarchy above 200 units draws in the virtual
 * viewport of 40 px rows, and a smaller hierarchy keeps the plain list.
 */
const LARGE: AccessOrgUnitRow[] = [unit('ou-root', '/', 'Root', null)];
for (let index = 0; index < 200; index += 1)
  LARGE.push(
    unit(
      `ou-${index + 2}`,
      `/Unit ${index + 1}`,
      `Unit ${index + 1}`,
      'ou-root',
    ),
  );

it('draws a hierarchy of 201 units in the virtual viewport of 40 px rows', () => {
  const over = setup(LARGE);
  expect(
    over.element.querySelector('cdk-virtual-scroll-viewport'),
  ).not.toBeNull();
  expect(over.element.querySelector('ul[role="tree"]')).toBeNull();
  expect(
    over.element
      .querySelector('[data-tree-rows]')
      ?.getAttribute('data-tree-rows'),
  ).toBe('201');
  expect(
    over.element
      .querySelector('cdk-virtual-scroll-viewport')
      ?.getAttribute('itemSize'),
  ).toBe('40');
  expect(over.fixture.nativeElement.classList).toContain('tree-virtual');
});

it('keeps the plain list for a hierarchy of 200 units', () => {
  const small = setup(LARGE.slice(0, 200));
  expect(small.element.querySelector('cdk-virtual-scroll-viewport')).toBeNull();
  expect(small.element.querySelectorAll('li[role="treeitem"]').length).toBe(
    200,
  );
  expect(small.fixture.nativeElement.classList).not.toContain('tree-virtual');
});
