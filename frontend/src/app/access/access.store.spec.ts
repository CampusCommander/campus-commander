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

type TestSession = ReturnType<typeof sessionFor>;

function setup(
  request: (path: string, body?: unknown) => Promise<Response>,
  session = signal<TestSession | null>(sessionFor('actor')),
  interrupted = signal(false),
) {
  TestBed.configureTestingModule({
    providers: [
      {
        provide: AuthStore,
        useValue: {
          request,
          session,
          interrupted: () => interrupted(),
          metadata: () => ({ phase: 3 }),
          can: () => true,
        },
      },
    ],
  });
  return { store: TestBed.inject(AccessStore), session, interrupted };
}

/**
 * A response whose headers arrive at once and whose JSON body stays open until `send`.
 * `reading` settles when the consumer starts reading the body, so a test can change the
 * session or the editor lifetime between the header fence and the body fence.
 */
function streamedAnswer(status = 200) {
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let markReading: () => void = () => undefined;
  const reading = new Promise<void>((resolve) => {
    markReading = resolve;
  });
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(streamController) {
        controller = streamController;
      },
      pull() {
        markReading();
      },
    }),
    { status, headers: { 'content-type': 'application/json' } },
  );
  return {
    response,
    reading,
    send(body: unknown) {
      if (!controller) throw new Error('the body did not start');
      controller.enqueue(new TextEncoder().encode(JSON.stringify(body)));
      controller.close();
    },
  };
}

const collectionRecord = (name = 'North Cluster') => ({
  collectionId: uuid(2),
  name,
  revision: 2,
  entries: [
    {
      orgUnitId: 'ou-6',
      includeDescendants: true,
      lastKnownPath: '/Schools/Smith',
    },
  ],
});

const grantedRefresh = {
  hierarchy: {
    revision: 4,
    refreshedAt: '2026-11-30T15:04:00Z',
    unitCount: 0,
    failure: null,
  },
  units: [],
  state: 'granted',
};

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

it('drops a valid collection, org-units, and refresh answer of an older session', async () => {
  const held: Array<(response: Response) => void> = [];
  const request = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        held.push(resolve);
      }),
  );
  const { store, session } = setup(request, signal(sessionFor('first')));
  const detail = store.loadCollection(uuid(2));
  const units = store.loadOrgUnits();
  const refresh = store.refreshOrgUnits();
  expect(held).toHaveLength(3);
  session.set(sessionFor('second', 1, 'other'));
  TestBed.tick();
  // The new session replays the two page reads.
  expect(held).toHaveLength(5);
  // The valid answers of the older session publish nothing.
  held[0](
    Response.json({
      collectionId: uuid(2),
      name: 'Late',
      revision: 1,
      entries: [],
    }),
  );
  held[1](
    Response.json({
      hierarchy: {
        revision: 3,
        refreshedAt: '2026-11-30T13:21:00Z',
        unitCount: 0,
        failure: null,
      },
      units: [],
    }),
  );
  held[2](
    Response.json({
      hierarchy: {
        revision: 4,
        refreshedAt: '2026-11-30T15:04:00Z',
        unitCount: 0,
        failure: null,
      },
      units: [],
      state: 'granted',
    }),
  );
  await Promise.all([detail, units, refresh]);
  expect(store.collectionDetail()).toBeNull();
  expect(store.orgUnits()).toBeNull();
  expect(await refresh).toBeNull();
});

it('sends the collection writes with their contract bodies', async () => {
  const sent: { path: string; body: unknown }[] = [];
  const request = vi.fn(async (path: string, body?: unknown) => {
    sent.push({ path, body });
    if (path === '/api/access/collections')
      return Response.json(
        {
          receiptId: uuid(30),
          correlationId: uuid(31),
          collection: {
            collectionId: uuid(3),
            name: 'Walk',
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
        },
        { status: 201 },
      );
    if (path.endsWith('/delete'))
      return Response.json({
        receiptId: uuid(30),
        correlationId: uuid(31),
        affectedPrincipals: 1,
      });
    return Response.json({
      receiptId: uuid(30),
      correlationId: uuid(31),
      collection: {
        collectionId: uuid(2),
        name: 'North Cluster',
        revision: 2,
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
  });
  const { store } = setup(request);
  expect(
    await store.createCollection({
      name: 'Walk',
      entries: [{ orgUnitId: 'ou-4', includeDescendants: false }],
    }),
  ).toMatchObject({ ok: true });
  expect(
    await store.saveCollection(uuid(2), {
      expectedRevision: 7,
      name: 'North Cluster',
      entries: [{ orgUnitId: 'ou-6', includeDescendants: true }],
    }),
  ).toMatchObject({ ok: true });
  expect(await store.deleteCollection(uuid(2), 7)).toMatchObject({ ok: true });
  expect(sent).toEqual([
    {
      path: '/api/access/collections',
      body: {
        name: 'Walk',
        entries: [{ orgUnitId: 'ou-4', includeDescendants: false }],
      },
    },
    {
      path: `/api/access/collections/${uuid(2)}`,
      body: {
        expectedRevision: 7,
        name: 'North Cluster',
        entries: [{ orgUnitId: 'ou-6', includeDescendants: true }],
      },
    },
    {
      path: `/api/access/collections/${uuid(2)}/delete`,
      body: { expectedRevision: 7 },
    },
  ]);
});

it('answers a failure for a refused or unreadable refresh', async () => {
  for (const response of [
    Response.json({ reason: 'in-use' }, { status: 409 }),
    Response.json({}, { status: 403 }),
    Response.json({}, { status: 503 }),
    Response.json({ state: 'granted' }),
  ]) {
    TestBed.resetTestingModule();
    const request = vi.fn(async () => response.clone());
    const { store } = setup(request);
    const result = await store.refreshOrgUnits();
    expect(result?.ok).toBe(false);
    expect(store.orgUnits()).toBeNull();
  }
});

it('keeps the held hierarchy on a denied refresh and replaces it on a granted one', async () => {
  let answer = 'denied';
  const request = vi.fn(async () =>
    Response.json({
      hierarchy: {
        revision: answer === 'granted' ? 4 : 3,
        refreshedAt:
          answer === 'granted'
            ? '2026-11-30T15:04:00Z'
            : '2026-11-30T15:00:00Z',
        unitCount: 0,
        failure: answer === 'granted' ? null : 'directory-unavailable',
      },
      units: [],
      state: answer,
    }),
  );
  const { store } = setup(request);
  await store.refreshOrgUnits();
  expect(store.orgUnits()).toBeNull();
  answer = 'granted';
  await store.refreshOrgUnits();
  expect(store.orgUnits()?.hierarchy?.revision).toBe(4);
});

it('fences a valid create, save, and delete answer across a session change', async () => {
  const held: Array<(response: Response) => void> = [];
  const request = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        held.push(resolve);
      }),
  );
  const { store, session } = setup(request, signal(sessionFor('first')));
  const create = store.createCollection({
    name: 'Walk',
    entries: [{ orgUnitId: 'ou-4', includeDescendants: false }],
  });
  const save = store.saveCollection(uuid(2), {
    expectedRevision: 7,
    name: 'North Cluster',
    entries: [{ orgUnitId: 'ou-6', includeDescendants: true }],
  });
  const remove = store.deleteCollection(uuid(2), 7);
  expect(held).toHaveLength(3);
  session.set(sessionFor('first', 2));
  TestBed.tick();
  const record = {
    collectionId: uuid(2),
    name: 'North Cluster',
    revision: 2,
    entries: [
      {
        orgUnitId: 'ou-6',
        includeDescendants: true,
        lastKnownPath: '/Schools/Smith',
      },
    ],
  };
  const receipt = { receiptId: uuid(30), correlationId: uuid(31) };
  held[0](
    Response.json(
      { ...receipt, collection: record, affectedPrincipals: 0 },
      { status: 201 },
    ),
  );
  held[1](
    Response.json({ ...receipt, collection: record, affectedPrincipals: 0 }),
  );
  held[2](Response.json({ ...receipt, affectedPrincipals: 0 }));
  expect(await create).toBeNull();
  expect(await save).toBeNull();
  expect(await remove).toBeNull();
});

it('fences a valid create, save, and delete body that settles after a session change', async () => {
  const answers = [streamedAnswer(201), streamedAnswer(), streamedAnswer()];
  const request = vi.fn(async (path: string) =>
    path === '/api/access/collections'
      ? answers[0].response
      : path.endsWith('/delete')
        ? answers[2].response
        : answers[1].response,
  );
  const { store, session } = setup(request, signal(sessionFor('first')));
  const create = store.createCollection({
    name: 'Walk',
    entries: [{ orgUnitId: 'ou-4', includeDescendants: false }],
  });
  const save = store.saveCollection(uuid(2), {
    expectedRevision: 7,
    name: 'North Cluster',
    entries: [{ orgUnitId: 'ou-6', includeDescendants: true }],
  });
  const remove = store.deleteCollection(uuid(2), 7);
  // The headers have arrived and the bodies are being read. The session changes now.
  await Promise.all(answers.map((answer) => answer.reading));
  session.set(sessionFor('first', 2));
  TestBed.tick();
  const receipt = { receiptId: uuid(30), correlationId: uuid(31) };
  answers[0].send({
    ...receipt,
    collection: collectionRecord(),
    affectedPrincipals: 0,
  });
  answers[1].send({
    ...receipt,
    collection: collectionRecord(),
    affectedPrincipals: 0,
  });
  answers[2].send({ ...receipt, affectedPrincipals: 0 });
  expect(await create).toBeNull();
  expect(await save).toBeNull();
  expect(await remove).toBeNull();
});

it('fences a create, save, and delete refusal that settles after a session change', async () => {
  const answers = [
    streamedAnswer(409),
    streamedAnswer(409),
    streamedAnswer(409),
  ];
  const request = vi.fn(async (path: string) =>
    path === '/api/access/collections'
      ? answers[0].response
      : path.endsWith('/delete')
        ? answers[2].response
        : answers[1].response,
  );
  const { store, session } = setup(request, signal(sessionFor('first')));
  const create = store.createCollection({
    name: 'Walk',
    entries: [{ orgUnitId: 'ou-4', includeDescendants: false }],
  });
  const save = store.saveCollection(uuid(2), {
    expectedRevision: 7,
    name: 'North Cluster',
    entries: [{ orgUnitId: 'ou-6', includeDescendants: true }],
  });
  const remove = store.deleteCollection(uuid(2), 7);
  await Promise.all(answers.map((answer) => answer.reading));
  session.set(sessionFor('first', 2));
  TestBed.tick();
  for (const answer of answers)
    answer.send({ reason: 'in-use', assignmentCount: 2 });
  expect(await create).toBeNull();
  expect(await save).toBeNull();
  expect(await remove).toBeNull();
});

it('answers a current-session collection write whose body settles later', async () => {
  const answer = streamedAnswer(201);
  const request = vi.fn(async () => answer.response);
  const { store } = setup(request);
  const create = store.createCollection({
    name: 'Walk',
    entries: [{ orgUnitId: 'ou-4', includeDescendants: false }],
  });
  await answer.reading;
  answer.send({
    receiptId: uuid(30),
    correlationId: uuid(31),
    collection: collectionRecord(),
    affectedPrincipals: 0,
  });
  expect(await create).toMatchObject({
    ok: true,
    value: { collectionId: uuid(2), name: 'North Cluster' },
  });
});

it('fences a granted refresh body that settles after a session change', async () => {
  const answer = streamedAnswer();
  const request = vi.fn(async () => answer.response);
  const { store, session } = setup(request, signal(sessionFor('first')));
  store.openCollectionEditor();
  const refresh = store.refreshOrgUnits();
  await answer.reading;
  session.set(sessionFor('second', 1, 'other'));
  TestBed.tick();
  answer.send(grantedRefresh);
  expect(await refresh).toBeNull();
  expect(store.orgUnits()).toBeNull();
});

it('fences a granted refresh body that settles after its editor closes and another opens', async () => {
  const answer = streamedAnswer();
  const request = vi.fn(async () => answer.response);
  const { store } = setup(request);
  store.openCollectionEditor();
  const refresh = store.refreshOrgUnits();
  await answer.reading;
  store.closeCollectionEditor();
  store.openCollectionEditor();
  answer.send(grantedRefresh);
  expect(await refresh).toBeNull();
  expect(store.orgUnits()).toBeNull();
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

it('sends the role and the running jobs of each role write', async () => {
  const record = {
    roleId: uuid(1),
    name: 'Building Technician',
    builtin: null,
    revision: 4,
    permissions: ['devices:read'],
  };
  const runningJobs = [
    { displayId: 'UPD-041', entity: 'device', skippedCount: 48 },
    { displayId: 'UAT-012', entity: 'user', skippedCount: 1 },
  ];
  const request = vi.fn(async () =>
    Response.json({
      receiptId: uuid(30),
      correlationId: uuid(31),
      role: record,
      affectedPrincipals: 1,
      runningJobs,
    }),
  );
  const { store } = setup(request);
  expect(
    await store.createRole({
      name: 'Building Technician',
      permissions: ['devices:read'],
    }),
  ).toEqual({ ok: true, value: { role: record, runningJobs } });
  expect(
    await store.saveRole(uuid(1), {
      expectedRevision: 3,
      name: 'Building Technician',
      permissions: ['devices:read'],
    }),
  ).toEqual({ ok: true, value: { role: record, runningJobs } });
  expect(request).toHaveBeenCalledWith('/api/access/roles', {
    name: 'Building Technician',
    permissions: ['devices:read'],
  });
  expect(request).toHaveBeenCalledWith(`/api/access/roles/${uuid(1)}`, {
    expectedRevision: 3,
    name: 'Building Technician',
    permissions: ['devices:read'],
  });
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

it('clears and replays on each consecutive session change', async () => {
  let reads = 0;
  const names = ['First', 'Second', 'Third'];
  const request = vi.fn(async () => {
    reads += 1;
    return Response.json({ items: [role(reads, names[reads - 1])] });
  });
  const { store, session } = setup(request);
  await store.loadRoles();
  expect(store.roles()?.items[0].name).toBe('First');
  session.set(sessionFor('actor', 2));
  TestBed.tick();
  await vi.waitFor(() => expect(store.roles()?.items[0].name).toBe('Second'));
  session.set(sessionFor('actor', 3, 'third-csrf'));
  TestBed.tick();
  await vi.waitFor(() => expect(store.roles()?.items[0].name).toBe('Third'));
  expect(request).toHaveBeenCalledTimes(3);
});

it('clears on a null session and replays when the session returns', async () => {
  const request = vi.fn(async () =>
    Response.json({ items: [role(1, 'Role 1')] }),
  );
  const { store, session } = setup(request);
  await store.loadRoles();
  expect(store.roles()).not.toBeNull();
  session.set(null);
  TestBed.tick();
  await vi.waitFor(() => expect(store.roles()).toBeNull());
  expect(request).toHaveBeenCalledTimes(1);
  session.set(sessionFor('actor', 2, 'restored'));
  TestBed.tick();
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(store.roles()).not.toBeNull());
});

it('drops the held answers on an interruption and replays on resume', async () => {
  const request = vi.fn(async () =>
    Response.json({ items: [role(1, 'Role 1')] }),
  );
  const { store, session, interrupted } = setup(request);
  await store.loadRoles();
  session.set(null);
  interrupted.set(true);
  TestBed.tick();
  await vi.waitFor(() => expect(store.roles()).toBeNull());
  session.set(sessionFor('actor', 1, 'after-resume'));
  interrupted.set(false);
  TestBed.tick();
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(store.roles()).not.toBeNull());
});

it('repeats a read that the interruption fenced when the same session resumes', async () => {
  let reads = 0;
  const request = vi.fn(async () => {
    reads += 1;
    return Response.json({ items: [role(reads, `Role ${reads}`)] });
  });
  const { store, interrupted } = setup(request);
  await store.loadRoles();
  interrupted.set(true);
  TestBed.tick();
  await store.loadRoles();
  expect(store.rolesLoading()).toBe(true);
  interrupted.set(false);
  TestBed.tick();
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3));
  await vi.waitFor(() => expect(store.rolesLoading()).toBe(false));
  expect(store.roles()?.items[0].name).toBe('Role 3');
});

it('drops a held answer that started before a same-key recovery', async () => {
  const answers: Array<(response: Response) => void> = [];
  const request = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        answers.push(resolve);
      }),
  );
  const { store, interrupted } = setup(request);
  const before = store.loadRoles();
  expect(request).toHaveBeenCalledTimes(1);

  interrupted.set(true);
  TestBed.tick();
  interrupted.set(false);
  TestBed.tick();
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));

  answers[1](Response.json({ items: [role(2, 'Fresh after resume')] }));
  await vi.waitFor(() =>
    expect(store.roles()?.items[0].name).toBe('Fresh after resume'),
  );

  answers[0](Response.json({ items: [role(1, 'Old before interruption')] }));
  await before;
  expect(store.roles()?.items[0].name).toBe('Fresh after resume');
});

it('drops a held assignment page that started before a same-key recovery', async () => {
  const answers: Array<(response: Response) => void> = [];
  const request = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        answers.push(resolve);
      }),
  );
  const { store, interrupted } = setup(request);
  const before = store.loadAssignments(0);
  expect(request).toHaveBeenCalledTimes(1);

  interrupted.set(true);
  TestBed.tick();
  interrupted.set(false);
  TestBed.tick();
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));

  answers[1](
    Response.json({
      total: 7,
      items: Array.from({ length: 7 }, (_, index) => assignment(index + 20)),
    }),
  );
  await vi.waitFor(() => expect(store.assignmentRows()).toHaveLength(7));

  answers[0](
    Response.json({
      total: 1,
      items: [assignment(1)],
    }),
  );
  await before;
  expect(store.assignmentRows()).toHaveLength(7);
  expect(store.assignmentTotal()).toBe(7);
});

it('does not run a reset queued before a same-key recovery', async () => {
  const held: { resolve?: (response: Response) => void } = {};
  let fresh = false;
  const request = vi.fn(async (path: string) => {
    const offset = Number(
      new URL(path, 'http://localhost').searchParams.get('offset'),
    );
    if (offset === 100)
      return new Promise<Response>((resolve) => {
        held.resolve = resolve;
      });
    return Response.json(
      fresh
        ? { total: 1, items: [assignment(500)] }
        : {
            total: 150,
            items: Array.from({ length: 100 }, (_, index) => assignment(index)),
          },
    );
  });
  const { store, interrupted } = setup(request);
  await store.loadAssignments(0);
  const append = store.loadMoreAssignments();
  const reset = store.loadAssignments(0);
  expect(store.assignmentRows()).toHaveLength(100);

  interrupted.set(true);
  TestBed.tick();
  fresh = true;
  interrupted.set(false);
  TestBed.tick();
  await vi.waitFor(() => expect(store.assignmentRows()).toHaveLength(1));

  held.resolve?.(
    Response.json({
      total: 150,
      items: Array.from({ length: 50 }, (_, index) => assignment(100 + index)),
    }),
  );
  await Promise.all([append, reset]);
  await Promise.resolve();
  const offsets = request.mock.calls.map((call) =>
    Number(new URL(call[0], 'http://localhost').searchParams.get('offset')),
  );
  expect(offsets).toEqual([0, 100, 0]);
  expect(store.assignmentRows()).toHaveLength(1);
});

it('fences a held append and reads page 1 again when a reset arrives', async () => {
  const held: { resolve?: (response: Response) => void } = {};
  let freshRead = false;
  const request = vi.fn(async (path: string) => {
    const offset = Number(
      new URL(path, 'http://localhost').searchParams.get('offset'),
    );
    if (offset === 100)
      return new Promise<Response>((resolve) => {
        held.resolve = resolve;
      });
    if (freshRead)
      return Response.json({
        total: 99,
        items: Array.from({ length: 99 }, (_, index) => assignment(index + 1)),
      });
    return Response.json({
      total: 150,
      items: Array.from({ length: 100 }, (_, index) => assignment(index)),
    });
  });
  const { store } = setup(request);
  await store.loadAssignments(0);
  const append = store.loadMoreAssignments();
  expect(store.assignmentRows()).toHaveLength(100);

  freshRead = true;
  const reset = store.loadAssignments(0);
  held.resolve?.(
    Response.json({
      total: 150,
      items: Array.from({ length: 50 }, (_, index) => assignment(100 + index)),
    }),
  );
  await Promise.all([append, reset]);

  const offsets = request.mock.calls.map((call) =>
    Number(new URL(call[0], 'http://localhost').searchParams.get('offset')),
  );
  expect(offsets).toEqual([0, 100, 0]);
  expect(store.assignmentRows()).toHaveLength(99);
  expect(
    store
      .assignmentRows()
      .some((row) => row.assignmentId === assignment(0).assignmentId),
  ).toBe(false);
  expect(store.assignmentTotal()).toBe(99);
});
