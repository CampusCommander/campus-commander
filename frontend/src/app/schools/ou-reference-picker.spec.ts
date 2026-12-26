import { TestBed } from '@angular/core/testing';
import { OuReferencePicker } from './ou-reference-picker';

const units = [
  { id: 'root', parentId: null, name: 'Customer', path: '/' },
  { id: 'a', parentId: 'root', name: 'School A', path: '/School A' },
  { id: 'child', parentId: 'a', name: 'Students', path: '/School A/Students' },
  { id: 'b', parentId: 'root', name: 'School B', path: '/School B' },
];

async function setup() {
  await TestBed.configureTestingModule({
    imports: [OuReferencePicker],
  }).compileComponents();
  const fixture = TestBed.createComponent(OuReferencePicker);
  fixture.componentRef.setInput('units', units);
  fixture.componentRef.setInput('selectedId', 'b');
  fixture.detectChanges();
  const host: HTMLElement = fixture.nativeElement;
  const item = (id: string) => {
    const found = host.querySelector<HTMLElement>(`[data-ou-id="${id}"]`);
    if (!found) throw new Error(`Missing tree item ${id}.`);
    return found;
  };
  const key = async (id: string, value: string) => {
    item(id).dispatchEvent(
      new KeyboardEvent('keydown', { key: value, bubbles: true }),
    );
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };
  return { fixture, host, item, key };
}

it('navigates and expands the hierarchy without changing selection', async () => {
  const { fixture, host, item, key } = await setup();
  const selected: string[] = [];
  fixture.componentInstance.selected.subscribe((id) => selected.push(id));
  item('root').focus();
  expect(host.querySelectorAll('[tabindex="0"]')).toHaveLength(1);
  expect(host.querySelector('[data-ou-id="child"]')).toBeNull();
  await key('root', 'ArrowDown');
  expect(document.activeElement).toBe(item('a'));
  await key('a', 'ArrowRight');
  expect(item('a').getAttribute('aria-expanded')).toBe('true');
  expect(item('child').getAttribute('aria-level')).toBe('3');
  await key('a', 'ArrowRight');
  expect(document.activeElement).toBe(item('child'));
  await key('child', 'ArrowLeft');
  expect(document.activeElement).toBe(item('a'));
  await key('a', 'ArrowLeft');
  expect(host.querySelector('[data-ou-id="child"]')).toBeNull();
  await key('a', 'End');
  expect(document.activeElement).toBe(item('b'));
  await key('b', 'Home');
  expect(document.activeElement).toBe(item('root'));
  expect(item('b').getAttribute('aria-selected')).toBe('true');
  expect(selected).toEqual([]);
  await key('root', 'Enter');
  await key('root', ' ');
  expect(selected).toEqual(['root', 'root']);
});

it('retains focus and selection by stable identity after a rename', async () => {
  const { fixture, item } = await setup();
  item('b').focus();
  fixture.componentRef.setInput(
    'units',
    units.map((unit) =>
      unit.id === 'b'
        ? { ...unit, name: 'Renamed school', path: '/Renamed school' }
        : unit,
    ),
  );
  fixture.detectChanges();
  await fixture.whenStable();
  expect(document.activeElement).toBe(item('b'));
  expect(item('b').textContent).toContain('Renamed school');
  expect(item('b').getAttribute('aria-selected')).toBe('true');
  expect(item('b').getAttribute('aria-posinset')).toBe('1');
});

it('permits reference inspection but prevents selection when disabled', async () => {
  const { fixture, item, key } = await setup();
  const selected: string[] = [];
  fixture.componentInstance.selected.subscribe((id) => selected.push(id));
  fixture.componentRef.setInput('disabled', true);
  fixture.detectChanges();
  await key('a', 'ArrowRight');
  expect(item('child')).toBeTruthy();
  await key('a', 'Enter');
  item('b').click();
  expect(selected).toEqual([]);
});

it('shows a search match with its ancestors and no expansion control', async () => {
  const { fixture, host, item } = await setup();
  // The query is a path fragment; the match and its ancestors show, fully expanded.
  fixture.componentRef.setInput('query', '/school a/students');
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  expect(item('child')).toBeTruthy();
  expect(item('a')).toBeTruthy();
  expect(host.querySelector('[data-ou-id="b"]')).toBeNull();
  expect(host.querySelector('[aria-label="Expand School A"]')).toBeNull();
  expect(item('a').getAttribute('aria-expanded')).toBe('true');
});

it('shows no row when the search matches no unit', async () => {
  const { fixture, host } = await setup();
  fixture.componentRef.setInput('query', 'no such unit');
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  expect(host.querySelectorAll('[role="treeitem"]')).toHaveLength(0);
  expect(host.textContent).toContain('No organization units match.');
});

it('opens the branch of the selected unit only for a host that opts in', async () => {
  const { fixture, item } = await setup();
  fixture.componentRef.setInput('selectedId', 'child');
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  // The Schools editor keeps its own expansion state, so the default stays closed.
  expect(item('a').getAttribute('aria-expanded')).toBe('false');

  // The organization unit dialog reveals the chosen destination when it opens again.
  fixture.componentRef.setInput('revealSelected', true);
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  expect(item('child').getAttribute('aria-selected')).toBe('true');
  expect(item('a').getAttribute('aria-expanded')).toBe('true');
});

it('keeps a non-choosable unit focusable with arrow keys and its expand button, and ignores click, Enter, and Space (S2-F1)', async () => {
  const { fixture, host, item, key } = await setup();
  const selected: string[] = [];
  fixture.componentInstance.selected.subscribe((id) => selected.push(id));
  fixture.componentRef.setInput('cannotChoose', new Set(['a']));
  fixture.detectChanges();
  const a = item('a');
  expect(a.getAttribute('aria-disabled')).toBe('true');
  expect(a.classList.contains('is-unavailable')).toBe(true);
  expect(a.getAttribute('aria-expanded')).toBe('false');
  // The expand button stays usable.
  expect(host.querySelector('[aria-label="Expand School A"]')).toBeTruthy();
  a.focus();
  expect(document.activeElement).toBe(a);
  await key('a', 'ArrowRight');
  expect(a.getAttribute('aria-expanded')).toBe('true');
  expect(item('child')).toBeTruthy();
  const collapse = host.querySelector<HTMLElement>(
    '[aria-label="Collapse School A"]',
  );
  collapse?.click();
  fixture.detectChanges();
  await fixture.whenStable();
  expect(item('a').getAttribute('aria-expanded')).toBe('false');
  // The arrow keys pass through the unavailable unit.
  item('a').focus();
  await key('a', 'ArrowDown');
  expect(document.activeElement).toBe(item('b'));
  // A click, Enter, and Space on the unavailable unit do not choose it.
  item('a').click();
  item('a').focus();
  await key('a', 'Enter');
  await key('a', ' ');
  expect(selected).toEqual([]);
  // A writable unit still emits.
  await key('b', 'Enter');
  expect(selected).toEqual(['b']);
});

it('keeps every unit choosable when no unavailable set is passed, as the Schools editor does (S2-F1)', async () => {
  const { fixture, host, item, key } = await setup();
  const selected: string[] = [];
  fixture.componentInstance.selected.subscribe((id) => selected.push(id));
  expect(host.querySelectorAll('[aria-disabled="true"]')).toHaveLength(0);
  expect(host.querySelectorAll('.is-unavailable')).toHaveLength(0);
  item('a').click();
  await key('b', 'Enter');
  expect(selected).toEqual(['a', 'b']);
});

it('shows a unit whose parent is absent as a top unit with its own name (S2-F1)', async () => {
  const { fixture, item } = await setup();
  fixture.componentRef.setInput('units', [
    { id: 'root', parentId: null, name: 'Customer', path: '/' },
    {
      id: 'jones',
      parentId: 'absent',
      name: 'Jones Middle',
      path: '/District/Jones Middle',
    },
    {
      id: 'smith',
      parentId: 'root',
      name: 'Smith Elementary',
      path: '/Smith Elementary',
    },
  ]);
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  expect(item('root').textContent).toContain('Root organizational unit');
  expect(item('root').getAttribute('aria-label')).toBe(
    'Root organizational unit',
  );
  expect(item('jones').getAttribute('aria-label')).toBe('Jones Middle');
  expect(item('jones').textContent).toContain('Jones Middle');
  expect(item('jones').getAttribute('aria-level')).toBe('1');
  expect(item('smith').getAttribute('aria-label')).toBe('Smith Elementary');
  expect(item('smith').getAttribute('aria-label')).not.toContain(
    'Root organizational unit',
  );
});

it('reveals the focused identity after reparenting beneath a collapsed ancestor', async () => {
  const { fixture, host, item } = await setup();
  const selected: string[] = [];
  fixture.componentInstance.selected.subscribe((id) => selected.push(id));
  expect(item('a').getAttribute('aria-expanded')).toBe('false');
  item('b').focus();
  fixture.componentRef.setInput(
    'units',
    units.map((unit) =>
      unit.id === 'b'
        ? { ...unit, parentId: 'a', path: '/School A/School B' }
        : unit,
    ),
  );
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  expect(item('a').getAttribute('aria-expanded')).toBe('true');
  expect(document.activeElement).toBe(item('b'));
  expect(item('b').getAttribute('aria-selected')).toBe('true');
  expect(host.querySelectorAll('[tabindex="0"]')).toHaveLength(1);
  expect(selected).toEqual([]);
});

it('keeps its help line for screen readers alone when the host asks (S4-F2 state 06)', async () => {
  const { fixture, host } = await setup();
  const help = () => host.querySelector<HTMLElement>('.help')!;
  // The default draws the line for the device picker and the school editor.
  expect(help().classList.contains('visually-hidden')).toBe(false);
  expect(help().textContent).toContain('Use arrow keys to navigate.');
  fixture.componentRef.setInput('screenReaderOnlyHelp', true);
  fixture.detectChanges();
  expect(help().classList.contains('visually-hidden')).toBe(true);
  expect(help().textContent).toContain(
    'Press Enter or Space to select an organizational unit.',
  );
  fixture.componentRef.setInput('screenReaderOnlyHelp', false);
  fixture.detectChanges();
  expect(help().classList.contains('visually-hidden')).toBe(false);
});
