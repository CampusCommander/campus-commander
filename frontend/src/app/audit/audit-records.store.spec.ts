import { signal, type WritableSignal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type {
  AuditRecordActionRow,
  AuditRecordJobRow,
  AuditRecordRow,
} from '@campus/application-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthStore } from '../auth.store';
import {
  AUDIT_RECORDS_PAGE_SIZE,
  AuditRecordsStore,
} from './audit-records.store';

const admin = {
  principalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  displayName: 'Review administrator',
};
const lee = {
  principalId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  displayName: 'Lee Tran',
};
const observedAt = '2026-12-19T15:45:00.000Z';

const sessionFor = (id: string) => ({
  identity: {
    id,
    displayName: id === lee.principalId ? 'Lee Tran' : 'Review administrator',
    permissionVersion: 1,
    permissions: [],
    grants: [],
    assetCoverage: [],
    preferences: { theme: 'light', navigationCollapsed: false },
  },
  csrfToken: 'a'.repeat(64),
  expiresAt: '2026-12-19T16:45:00.000Z',
});

const actionRow = (
  overrides: Partial<AuditRecordActionRow> = {},
): AuditRecordActionRow => ({
  kind: 'action',
  id: '11111111-1111-4111-8111-111111111111',
  at: '2026-12-19T15:31:00.000Z',
  event: 'grants-changed',
  actor: admin,
  targetId: null,
  targetLabel: 'Lee Tran',
  detail: null,
  correlationId: '22222222-2222-4222-8222-222222222222',
  ...overrides,
});

const jobRow = (
  overrides: Partial<AuditRecordJobRow> = {},
): AuditRecordJobRow => ({
  kind: 'job',
  id: '33333333-3333-4333-8333-333333333333',
  at: '2026-12-19T15:42:00.000Z',
  jobId: '44444444-4444-4444-8444-444444444444',
  displayId: 'UPD-001',
  type: 'update-device-annotations',
  number: 1,
  action: 'update-device-annotations',
  entityType: 'device',
  scope: { kind: 'devices', deviceCount: 3 },
  trigger: 'start',
  owner: admin,
  schedule: null,
  status: 'completed-with-errors',
  succeeded: 2,
  failed: 1,
  ...overrides,
});

const pageOf = (
  rows: AuditRecordRow[],
  nextCursor: string | null = null,
  matching = rows.length,
) =>
  Response.json({
    rows,
    matching,
    nextCursor,
    observedAt,
  });

function setup(
  request: (path: string) => Promise<Response> = async () =>
    pageOf([actionRow()]),
  session: WritableSignal<ReturnType<typeof sessionFor> | null> = signal(
    sessionFor(admin.principalId),
  ),
) {
  const requestMock = vi.fn(request);
  TestBed.configureTestingModule({
    providers: [
      {
        provide: AuthStore,
        useValue: {
          session,
          metadata: () => ({ phase: 3 }),
          request: requestMock,
        },
      },
    ],
  });
  const store = TestBed.inject(AuditRecordsStore);
  return { store, requestMock, session };
}

const flush = async () => {
  for (let index = 0; index < 10; index++) await Promise.resolve();
};

afterEach(() => {
  vi.useRealTimers();
});

it('reads the first page without a filter and without a cursor', async () => {
  const { store, requestMock } = setup();
  await store.init();
  expect(requestMock).toHaveBeenCalledWith(
    `/api/audit/records?limit=${AUDIT_RECORDS_PAGE_SIZE}`,
  );
  expect(store.loading()).toBe(false);
  expect(store.loaded()).toBe(true);
  expect(store.page()?.rows).toHaveLength(1);
  expect(store.refused()).toBe(false);
  expect(store.error()).toBe('');
});

it('maps a filter change to the query and returns to page 1', async () => {
  const { store, requestMock } = setup(async (path) => {
    if (path.includes('cursor=cursor-2'))
      return pageOf(
        [actionRow({ id: '55555555-5555-4555-8555-555555555555' })],
        'cursor-3',
        3,
      );
    return pageOf([actionRow()], 'cursor-2', 3);
  });
  await store.init();
  store.next();
  await vi.waitFor(() => expect(store.shownIndex()).toBe(1));
  expect(requestMock).toHaveBeenCalledTimes(2);

  store.setFilters([{ field: 'source', value: 'actions' }]);
  await vi.waitFor(() => expect(requestMock).toHaveBeenCalledTimes(3));
  const url = new URL(requestMock.mock.calls[2][0], 'http://example.test');
  expect(url.searchParams.get('source')).toBe('actions');
  expect(url.searchParams.get('cursor')).toBeNull();
  expect(store.pageIndex()).toBe(0);
  expect(store.shownIndex()).toBe(0);
  expect(store.hasPrevious()).toBe(false);
});

it('pages with the last nextCursor and returns with Previous', async () => {
  const first = actionRow({ id: '11111111-1111-4111-8111-111111111111' });
  const second = actionRow({ id: '22222222-2222-4222-8222-222222222222' });
  const third = actionRow({ id: '33333333-3333-4333-8333-333333333333' });
  const { store, requestMock } = setup(async (path) => {
    const cursor = new URL(path, 'http://example.test').searchParams.get(
      'cursor',
    );
    if (cursor === 'cursor-3') return pageOf([third], null, 3);
    if (cursor === 'cursor-2') return pageOf([second], 'cursor-3', 3);
    return pageOf([first], 'cursor-2', 3);
  });
  await store.init();
  expect(store.page()?.rows[0]?.id).toBe(first.id);
  expect(store.hasNext()).toBe(true);

  store.next();
  await vi.waitFor(() => expect(store.page()?.rows[0]?.id).toBe(second.id));
  expect(
    new URL(
      requestMock.mock.calls[1][0],
      'http://example.test',
    ).searchParams.get('cursor'),
  ).toBe('cursor-2');
  expect(store.shownIndex()).toBe(1);

  store.next();
  await vi.waitFor(() => expect(store.page()?.rows[0]?.id).toBe(third.id));
  expect(
    new URL(
      requestMock.mock.calls[2][0],
      'http://example.test',
    ).searchParams.get('cursor'),
  ).toBe('cursor-3');
  expect(store.shownIndex()).toBe(2);
  expect(store.hasNext()).toBe(false);

  store.previous();
  await vi.waitFor(() => expect(store.page()?.rows[0]?.id).toBe(second.id));
  expect(
    new URL(
      requestMock.mock.calls[3][0],
      'http://example.test',
    ).searchParams.get('cursor'),
  ).toBe('cursor-2');
  expect(store.shownIndex()).toBe(1);

  store.previous();
  await vi.waitFor(() => expect(store.page()?.rows[0]?.id).toBe(first.id));
  expect(
    new URL(
      requestMock.mock.calls[4][0],
      'http://example.test',
    ).searchParams.get('cursor'),
  ).toBeNull();
  expect(store.shownIndex()).toBe(0);
  expect(store.hasPrevious()).toBe(false);
});

it('keeps the rows stale after a failed refresh and clears stale on a good refresh', async () => {
  let fail = false;
  const { store } = setup(async () =>
    fail ? new Response(null, { status: 500 }) : pageOf([jobRow()]),
  );
  await store.init();
  expect(store.page()?.rows).toHaveLength(1);

  fail = true;
  await store.refresh();
  expect(store.page()?.rows).toHaveLength(1);
  expect(store.stale()).toBe(true);
  expect(store.error()).toBe('');

  fail = false;
  await store.refresh();
  expect(store.stale()).toBe(false);
});

it('shows refused when the read answers 403', async () => {
  const { store } = setup(async () => new Response(null, { status: 403 }));
  await store.init();
  expect(store.refused()).toBe(true);
  expect(store.page()).toBeNull();
  expect(store.loaded()).toBe(false);
  expect(store.loading()).toBe(false);
  expect(store.error()).toBe('');
});

it('shows unavailable when the first read fails', async () => {
  const { store } = setup(async () => new Response(null, { status: 500 }));
  await store.init();
  expect(store.error()).toBe('Audit records are unavailable.');
  expect(store.refused()).toBe(false);
  expect(store.stale()).toBe(false);
  expect(store.page()).toBeNull();
});

it('reads people for the Job owner filter and returns null on failure', async () => {
  const { store, requestMock } = setup(async (path) => {
    if (path.startsWith('/api/audit/people'))
      return Response.json({ people: [admin, lee] });
    return new Response(null, { status: 500 });
  });
  await expect(store.people('Lee')).resolves.toEqual([admin, lee]);
  expect(requestMock).toHaveBeenCalledWith(
    '/api/audit/people?query=Lee&limit=20',
  );
  expect(await store.people('Lee')).not.toBeNull();

  const failing = setup(async () => new Response(null, { status: 500 }));
  await expect(failing.store.people('')).resolves.toBeNull();
});

it('clears one person rows before another person held read lands', async () => {
  const session = signal<ReturnType<typeof sessionFor> | null>(
    sessionFor(admin.principalId),
  );
  const pending: ((response: Response) => void)[] = [];
  const { store } = setup(
    () => new Promise<Response>((resolve) => pending.push(resolve)),
    session,
  );
  TestBed.tick();
  const init = store.init();
  await flush();
  pending[0](pageOf([jobRow()]));
  await init;
  expect(store.page()?.rows).toHaveLength(1);
  expect(store.loaded()).toBe(true);

  session.set(null);
  TestBed.tick();
  session.set(sessionFor(lee.principalId));
  TestBed.tick();
  expect(store.page()).toBeNull();
  expect(store.loaded()).toBe(false);
  expect(store.loading()).toBe(true);
  expect(pending).toHaveLength(2);

  pending[1](pageOf([jobRow({ displayId: 'CMD-002' })]));
  await vi.waitFor(() => expect(store.loaded()).toBe(true));
  expect(store.page()?.rows[0]).toMatchObject({ displayId: 'CMD-002' });
});

it('shows unavailable instead of the previous person rows when the next read fails', async () => {
  const session = signal<ReturnType<typeof sessionFor> | null>(
    sessionFor(admin.principalId),
  );
  let fail = false;
  const { store } = setup(
    async () =>
      fail ? new Response(null, { status: 500 }) : pageOf([jobRow()]),
    session,
  );
  TestBed.tick();
  await store.init();
  expect(store.page()?.rows).toHaveLength(1);

  fail = true;
  session.set(null);
  TestBed.tick();
  session.set(sessionFor(lee.principalId));
  TestBed.tick();
  await vi.waitFor(() => expect(store.loading()).toBe(false));
  expect(store.page()).toBeNull();
  expect(store.loaded()).toBe(false);
  expect(store.stale()).toBe(false);
  expect(store.error()).toBe('Audit records are unavailable.');
});

it('rejects a late answer for the previous person', async () => {
  const session = signal<ReturnType<typeof sessionFor> | null>(
    sessionFor(admin.principalId),
  );
  const pending: ((response: Response) => void)[] = [];
  const { store } = setup(
    () => new Promise<Response>((resolve) => pending.push(resolve)),
    session,
  );
  TestBed.tick();
  const init = store.init();
  await flush();
  expect(pending).toHaveLength(1);

  session.set(null);
  TestBed.tick();
  session.set(sessionFor(lee.principalId));
  TestBed.tick();
  expect(store.page()).toBeNull();
  expect(pending).toHaveLength(2);

  pending[0](pageOf([jobRow()]));
  await flush();
  expect(store.page()).toBeNull();
  expect(store.loaded()).toBe(false);
  expect(store.loading()).toBe(true);

  pending[1](pageOf([jobRow({ displayId: 'CMD-002' })]));
  await vi.waitFor(() => expect(store.loaded()).toBe(true));
  expect(store.page()?.rows[0]).toMatchObject({ displayId: 'CMD-002' });
  await init;
});

it('keeps the state while the same person resumes', async () => {
  const session = signal<ReturnType<typeof sessionFor> | null>(
    sessionFor(admin.principalId),
  );
  const { store, requestMock } = setup(undefined, session);
  TestBed.tick();
  await store.init();
  const reads = requestMock.mock.calls.length;

  session.set(null);
  TestBed.tick();
  session.set(sessionFor(admin.principalId));
  TestBed.tick();
  expect(store.page()?.rows).toHaveLength(1);
  expect(store.loaded()).toBe(true);
  expect(requestMock).toHaveBeenCalledTimes(reads);
});
