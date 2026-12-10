import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { UserStatusPanel } from './user-status-panel';
import { UsersStore } from './users.store';

function setup(
  page: { matching: number; total: number; observedAt: string } | null,
) {
  const store = {
    page: signal(page),
    offline: signal(false),
    sync: signal({ stale: false }),
    refreshStatus: signal(''),
    categoriesError: signal(''),
    categoriesRecovery: signal(false),
    attributes: signal([]),
    selection: { spec: signal(null) },
    scoped: signal(false),
  };
  TestBed.configureTestingModule({
    providers: [provideRouter([]), { provide: UsersStore, useValue: store }],
  });
  const fixture = TestBed.createComponent(UserStatusPanel);
  fixture.detectChanges();
  return {
    store,
    element: fixture.nativeElement as HTMLElement,
    render: () => fixture.detectChanges(),
  };
}

const observedAt = '2026-10-05T12:00:00.000Z';

const matchingLines: [number, string][] = [
  [0, '0 matching users · 6 in district'],
  [1, '1 matching user · 6 in district'],
  [2, '2 matching users · 6 in district'],
];

it.each(matchingLines)(
  'writes the matching count %i with its noun',
  (matching, line) => {
    const { element } = setup({ matching, total: 6, observedAt });
    expect(element.textContent).toContain(line);
  },
);

it('keeps the en-US grouping of both counts', () => {
  const { element } = setup({ matching: 1234, total: 128431, observedAt });
  expect(element.textContent).toContain(
    '1,234 matching users · 128,431 in district',
  );
});

it('shows the loading line without a page', () => {
  const { element } = setup(null);
  expect(element.textContent).toContain('Loading users…');
  expect(element.textContent).not.toContain('matching user');
});

it('names cached and stale directory states', () => {
  const { store, element, render } = setup({
    matching: 10,
    total: 450,
    observedAt,
  });
  store.sync.set({ stale: true });
  render();
  expect(element.textContent).toContain('Refresh required');
  store.offline.set(true);
  render();
  expect(element.textContent).toContain('Connection unavailable');
});
