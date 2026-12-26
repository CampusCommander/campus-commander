import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AuthStore } from '../auth.store';
import { UserAccountDestinationStore } from './user-account-destination.store';

const lee = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const kim = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const path = '/Students/High School';

function setup() {
  const session = signal<{ identity: { id: string } } | null>({
    identity: { id: lee },
  });
  const interruptedPrincipalId = signal<string | null>(null);
  TestBed.configureTestingModule({
    providers: [
      { provide: AuthStore, useValue: { session, interruptedPrincipalId } },
    ],
  });
  return {
    store: TestBed.inject(UserAccountDestinationStore),
    session,
    interruptedPrincipalId,
  };
}

it('keeps a destination refusal until its owner takes it once (S4-F2)', () => {
  const { store } = setup();
  const attempt = store.beginPreview();
  expect(attempt).toMatchObject({ owner: lee });
  store.keep(attempt, 'destination-outside-scope', path, '/Staff');
  expect(store.pending()).toEqual({
    refusal: 'destination-outside-scope',
    destination: path,
    orgUnitPath: '/Staff',
  });
  expect(store.take()).toEqual({
    refusal: 'destination-outside-scope',
    destination: path,
    orgUnitPath: '/Staff',
  });
  expect(store.pending()).toBeNull();
  expect(store.take()).toBeNull();
});

it('keeps the refusal of another person out of this tab, and returns it to its owner', () => {
  const { store, session, interruptedPrincipalId } = setup();
  const attempt = store.beginPreview();
  store.keep(attempt, 'destination-not-found', path);
  session.set({ identity: { id: kim } });
  expect(store.pending()).toBeNull();
  expect(store.take()).toBeNull();
  // An ended session still belongs to the person who sent the preview.
  session.set(null);
  interruptedPrincipalId.set(lee);
  expect(store.pending()).toEqual({
    refusal: 'destination-not-found',
    destination: path,
  });
  interruptedPrincipalId.set(null);
  expect(store.pending()).toBeNull();
  session.set({ identity: { id: lee } });
  expect(store.take()).toMatchObject({ refusal: 'destination-not-found' });
});

it('keeps only destination refusals', () => {
  const { store } = setup();
  const attempt = store.beginPreview();
  for (const refusal of [
    'unavailable',
    'forbidden',
    'preview-expired',
    'scope-changed',
  ] as const) {
    store.keep(attempt, refusal, path);
    expect(store.pending()).toBeNull();
  }
  store.keep(attempt, 'destination-outside-scope', path, '/Staff');
  expect(store.pending()).not.toBeNull();
});

it('drops the refusal of an older preview after a newer preview of the person starts', () => {
  const { store } = setup();
  const first = store.beginPreview();
  const second = store.beginPreview();
  expect(second?.token).toBeGreaterThan(first?.token ?? 0);
  store.keep(first, 'destination-outside-scope', path, '/Staff');
  expect(store.pending()).toBeNull();
  store.keep(second, 'destination-not-found', path);
  expect(store.pending()).toMatchObject({ refusal: 'destination-not-found' });
  // A newer preview also clears a refusal that already waits.
  const third = store.beginPreview();
  expect(store.pending()).toBeNull();
  store.keep(second, 'destination-outside-scope', path, '/Staff');
  expect(store.pending()).toBeNull();
  store.keep(third, 'destination-outside-scope', path, '/Staff');
  expect(store.pending()).toMatchObject({
    refusal: 'destination-outside-scope',
  });
});

it('stores nothing when no person holds the tab', () => {
  const { store, session } = setup();
  session.set(null);
  expect(store.beginPreview()).toBeNull();
  store.keep(null, 'destination-outside-scope', path, '/Staff');
  expect(store.pending()).toBeNull();
});
