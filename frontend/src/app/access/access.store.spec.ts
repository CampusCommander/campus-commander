import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { AuthStore } from '../auth.store';
import { AccessStore } from './access.store';

const uuid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const sessionFor = (id: string, version = 1, csrf = 'session') => ({
  identity: {
    id,
    permissionVersion: version,
    grants: [{ action: 'platform-users:read', scope: { kind: 'platform' } }],
    preferences: { theme: 'light', navigationCollapsed: false },
  },
  csrfToken: csrf,
});

const role = (n: number, name = `Role ${n}`) => ({
  roleId: uuid(n),
  name,
  builtin: null,
  permissionCount: 1,
  assignmentCount: 0,
  revision: 1,
});

const assignment = (n: number) => ({
  assignmentId: uuid(n),
  principal: { id: uuid(1000 + n), displayName: `Person ${n}`, enabled: true },
  role: { roleId: uuid(1), name: 'Role 1', builtin: null },
  collection: { collectionId: uuid(2), name: 'Collection 1' },
  source: 'assignment' as const,
});

const principal = (n: number, enabled = true) => ({
  id: uuid(2000 + n),
  issuer: 'https://identity.example.invalid',
  subject: `subject-${n}`,
  displayName: `Person ${n}`,
  enabled,
  permissionVersion: 1,
  permissions: [],
  grants: [],
});

function setup(
  request: (path: string, body?: unknown) => Promise<Response>,
  session = signal(sessionFor('actor')),
) {
  TestBed.configureTestingModule({
    providers: [
      {
        provide: AuthStore,
        useValue: {
          request,
          session,
          interrupted: () => false,
          metadata: () => ({ phase: 3 }),
          can: () => true,
        },
      },
    ],
  });
  return { store: TestBed.inject(AccessStore), session };
}

it('reads every platform user page until total and keeps the enabled principals', async () => {
  const pages = [
    {
      total: 150,
      offset: 0,
      limit: 100,
      items: Array.from({ length: 100 }, (_, index) =>
        principal(index, index !== 3),
      ),
    },
    {
      total: 150,
      offset: 100,
      limit: 100,
      items: Array.from({ length: 50 }, (_, index) =>
        principal(100 + index, index !== 7),
      ),
    },
  ];
  const request = vi.fn(async (path: string) => {
    const offset = Number(
      new URL(path, 'http://localhost').searchParams.get('offset'),
    );
    return Response.json(pages[offset === 0 ? 0 : 1]);
  });
  const { store } = setup(request);
  await store.loadPlatformUsers();
  expect(request).toHaveBeenCalledTimes(2);
  expect(store.platformUsers()).toHaveLength(148);
  expect(store.platformUsers()?.some((item) => !item.enabled)).toBe(false);
});

it('reads the next assignment page once while a read runs', async () => {
  const gate: { resolve?: (response: Response) => void } = {};
  let reads = 0;
  const request = vi.fn(async (path: string) => {
    reads += 1;
    const offset = Number(
      new URL(path, 'http://localhost').searchParams.get('offset'),
    );
    expect(new URL(path, 'http://localhost').searchParams.get('limit')).toBe(
      '100',
    );
    if (offset === 0)
      return Response.json({
        total: 150,
        items: Array.from({ length: 100 }, (_, index) => assignment(index)),
      });
    return new Promise<Response>((resolve) => {
      gate.resolve = resolve;
    });
  });
  const { store } = setup(request);
  await store.loadAssignments(0);
  expect(reads).toBe(1);
  const second = store.loadMoreAssignments();
  const third = store.loadMoreAssignments();
  expect(reads).toBe(2);
  gate.resolve?.(
    Response.json({
      total: 150,
      items: Array.from({ length: 50 }, (_, index) => assignment(100 + index)),
    }),
  );
  await Promise.all([second, third]);
  expect(store.assignmentRows()).toHaveLength(150);
  await store.loadMoreAssignments();
  expect(reads).toBe(2);
});

it('drops an older session answer and reads again after the session changes', async () => {
  const answers: Array<(response: Response) => void> = [];
  const request = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        answers.push(resolve);
      }),
  );
  const { store, session } = setup(request, signal(sessionFor('first')));
  const first = store.loadRoles();
  TestBed.tick();
  session.set(sessionFor('second', 1, 'other'));
  TestBed.tick();
  expect(request).toHaveBeenCalledTimes(2);
  answers[1](Response.json({ items: [role(2, 'Second')] }));
  await vi.waitFor(() => expect(store.roles()?.items[0].name).toBe('Second'));
  answers[0](Response.json({ items: [role(1, 'First')] }));
  await first;
  expect(store.roles()?.items[0].name).toBe('Second');
});

it('drops every held answer when the permission version changes', async () => {
  const request = vi.fn(async () =>
    Response.json({ items: [role(1, 'Role 1')] }),
  );
  const { store, session } = setup(request);
  await store.loadRoles();
  session.set(sessionFor('actor', 2));
  TestBed.tick();
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(store.roles()?.items).toHaveLength(1));
});

it('sends one roles read for 1 row and for 200 rows', async () => {
  let count = 1;
  const request = vi.fn(async () =>
    Response.json({
      items: Array.from({ length: count }, (_, index) => role(index + 1)),
    }),
  );
  const { store } = setup(request);
  await store.loadRoles();
  expect(request).toHaveBeenCalledTimes(1);
  count = 200;
  await store.loadRoles();
  expect(request).toHaveBeenCalledTimes(2);
  expect(store.roles()?.items).toHaveLength(200);
});

it('sends one assignments read for a total of 1 and of 200', async () => {
  let total = 1;
  const request = vi.fn(async () =>
    Response.json({
      total,
      items: Array.from({ length: Math.min(total, 100) }, (_, index) =>
        assignment(index),
      ),
    }),
  );
  const { store } = setup(request);
  await store.loadAssignments(0);
  expect(request).toHaveBeenCalledTimes(1);
  expect(store.assignmentRows()).toHaveLength(1);
  total = 200;
  await store.loadAssignments(0);
  expect(request).toHaveBeenCalledTimes(2);
  expect(store.assignmentRows()).toHaveLength(100);
  expect(store.assignmentTotal()).toBe(200);
});
