import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { vi } from 'vitest';
import { AuthStore } from './auth.store';

/**
 * The single repeat of OU slice S1 (S1 design 3.5, EC7).
 *
 * A 409 whose reason is `access-reloaded` reloads the identity and repeats the request once, with
 * the same method, body, and headers. No other answer repeats, and a second 409 stops.
 */

const session = (
  overrides: {
    id?: string;
    csrfToken?: string;
    permissionVersion?: number;
  } = {},
) => ({
  identity: {
    id: overrides.id ?? '11111111-1111-4111-8111-111111111111',
    displayName: 'Fixture',
    permissionVersion: overrides.permissionVersion ?? 1,
    permissions: ['identity:read'],
    preferences: { theme: 'system', navigationCollapsed: false },
    grants: [{ action: 'platform-users:read', scope: { kind: 'platform' } }],
  },
  csrfToken: overrides.csrfToken ?? 'a'.repeat(64),
  expiresAt: new Date(Date.now() + 3600000).toISOString(),
});
const response = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

async function initialize() {
  const fetcher = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', fetcher);
  const router = {
    url: '/devices',
    navigateByUrl: vi.fn().mockResolvedValue(true),
  };
  TestBed.configureTestingModule({
    providers: [{ provide: Router, useValue: router }],
  });
  const auth = TestBed.inject(AuthStore);
  fetcher.mockResolvedValueOnce(
    response({
      phase: 3,
      authenticationConfigured: true,
      version: 'fixture',
      build: 'fixture',
    }),
  );
  await auth.metadataReady();
  fetcher.mockResolvedValueOnce(response(session()));
  await auth.restore();
  return { auth, fetcher, router };
}

/** The calls of one path after the two calls of the harness. */
const sent = (fetcher: ReturnType<typeof vi.fn>, path: string) =>
  fetcher.mock.calls.slice(2).filter(([url]) => String(url) === path);

afterEach(() => vi.unstubAllGlobals());

it('repeats a JSON request once after the access reload', async () => {
  const { auth, fetcher } = await initialize();
  fetcher.mockResolvedValueOnce(response({ reason: 'access-reloaded' }, 409));
  fetcher.mockResolvedValueOnce(response(session()));
  fetcher.mockResolvedValueOnce(response({ rows: [] }));
  const answer = await auth.request('/api/devices/query', { limit: 5 });
  expect(answer.status).toBe(200);
  // One identity read, and two sends with the same method, body, and headers.
  expect(sent(fetcher, '/api/auth/session')).toHaveLength(1);
  const sends = sent(fetcher, '/api/devices/query');
  expect(sends).toHaveLength(2);
  expect(sends[1]?.[1]?.method).toBe('POST');
  expect(sends[1]?.[1]?.body).toBe(JSON.stringify({ limit: 5 }));
  expect(sends[1]?.[1]?.headers).toEqual(sends[0]?.[1]?.headers);
});

it('repeats a raw body with its own content type', async () => {
  const { auth, fetcher } = await initialize();
  const raw = new Blob(['name,serial\n'], { type: 'text/csv' });
  fetcher.mockResolvedValueOnce(response({ reason: 'access-reloaded' }, 409));
  fetcher.mockResolvedValueOnce(response(session()));
  fetcher.mockResolvedValueOnce(response({ imported: 0 }));
  const answer = await auth.request('/api/devices/import', undefined, {
    raw,
    contentType: 'text/csv',
  });
  expect(answer.status).toBe(200);
  const sends = sent(fetcher, '/api/devices/import');
  expect(sends).toHaveLength(2);
  expect(sends[1]?.[1]?.body).toBe(raw);
  expect(sends[1]?.[1]?.headers).toMatchObject({ 'content-type': 'text/csv' });
});

it('stops after a second access reload', async () => {
  const { auth, fetcher } = await initialize();
  fetcher.mockResolvedValueOnce(response({ reason: 'access-reloaded' }, 409));
  fetcher.mockResolvedValueOnce(response(session()));
  fetcher.mockResolvedValueOnce(response({ reason: 'access-reloaded' }, 409));
  const answer = await auth.request('/api/devices/query', { limit: 5 });
  expect(answer.status).toBe(409);
  expect(sent(fetcher, '/api/devices/query')).toHaveLength(2);
});

it('sends nothing more for a 403 or another 409 reason', async () => {
  for (const answer of [
    response({ code: 'forbidden' }, 403),
    response({ reason: 'revision-changed' }, 409),
  ]) {
    const { auth, fetcher } = await initialize();
    fetcher.mockResolvedValueOnce(answer);
    await auth.request('/api/devices/query', { limit: 5 });
    expect(sent(fetcher, '/api/devices/query')).toHaveLength(1);
    expect(sent(fetcher, '/api/auth/session')).toHaveLength(0);
    TestBed.resetTestingModule();
  }
});

it('sends nothing more when the identity read answers false', async () => {
  const { auth, fetcher } = await initialize();
  fetcher.mockResolvedValueOnce(response({ reason: 'access-reloaded' }, 409));
  fetcher.mockResolvedValueOnce(response({ code: 'unauthenticated' }, 401));
  const answer = await auth.request('/api/devices/query', { limit: 5 });
  expect(answer.status).toBe(409);
  expect(sent(fetcher, '/api/auth/session')).toHaveLength(1);
  expect(sent(fetcher, '/api/devices/query')).toHaveLength(1);
});

it('repeats the bytes of the first send when the caller changes its object', async () => {
  const { auth, fetcher } = await initialize();
  const body = { theme: 'light', navigationCollapsed: false };
  fetcher.mockResolvedValueOnce(response({ reason: 'access-reloaded' }, 409));
  fetcher.mockImplementationOnce(async () => {
    // The caller changes its own object while the identity read runs.
    body.theme = 'dark';
    return response(session());
  });
  fetcher.mockResolvedValueOnce(response({ saved: true }));
  const answer = await auth.request('/api/auth/preferences', body);
  expect(answer.status).toBe(200);
  const sends = sent(fetcher, '/api/auth/preferences');
  expect(sends).toHaveLength(2);
  expect(sends[1]?.[1]?.body).toBe(
    JSON.stringify({ theme: 'light', navigationCollapsed: false }),
  );
  expect(sends[1]?.[1]?.headers).toEqual(sends[0]?.[1]?.headers);
});

it('repeats the headers and timeout of the first send when the caller changes its options', async () => {
  const { auth, fetcher } = await initialize();
  const raw = new Blob(['name,serial\n'], { type: 'text/csv' });
  const options: { raw: Blob; contentType?: string; timeoutMs?: number } = {
    raw,
    contentType: 'text/csv',
    timeoutMs: 30000,
  };
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  timeout.mockClear();
  fetcher.mockResolvedValueOnce(response({ reason: 'access-reloaded' }, 409));
  fetcher.mockImplementationOnce(async () => {
    // The caller changes its own options object while the identity read runs.
    options.contentType = 'application/json';
    options.timeoutMs = 1000;
    return response(session());
  });
  fetcher.mockResolvedValueOnce(response({ imported: 0 }));
  const answer = await auth.request('/api/devices/import', undefined, options);
  expect(answer.status).toBe(200);
  const sends = sent(fetcher, '/api/devices/import');
  expect(sends).toHaveLength(2);
  expect(sends[1]?.[1]?.body).toBe(raw);
  expect(sends[1]?.[1]?.headers).toEqual(sends[0]?.[1]?.headers);
  // The repeat keeps the first timeout: the send, the identity read, then the repeat.
  expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([30000, 5000, 30000]);
  timeout.mockRestore();
});

it('continues the same person at a new permission version', async () => {
  const { auth, fetcher } = await initialize();
  fetcher.mockResolvedValueOnce(response({ reason: 'access-reloaded' }, 409));
  fetcher.mockResolvedValueOnce(response(session({ permissionVersion: 2 })));
  fetcher.mockResolvedValueOnce(response({ rows: [] }));
  const answer = await auth.request('/api/devices/query', { limit: 5 });
  expect(answer.status).toBe(200);
  const sends = sent(fetcher, '/api/devices/query');
  expect(sends).toHaveLength(2);
  // The continued session keeps the CSRF token of the sign-in.
  expect(sends[1]?.[1]?.headers).toEqual(sends[0]?.[1]?.headers);
});

it('does not repeat the request under another person', async () => {
  const { auth, fetcher, router } = await initialize();
  fetcher.mockResolvedValueOnce(response({ reason: 'access-reloaded' }, 409));
  fetcher.mockResolvedValueOnce(
    response(session({ id: '22222222-2222-4222-8222-222222222222' })),
  );
  const answer = await auth.request('/api/devices/query', { limit: 5 });
  // The first answer returns unchanged: the write of the first person is not sent again.
  expect(answer.status).toBe(409);
  expect(sent(fetcher, '/api/auth/session')).toHaveLength(1);
  expect(sent(fetcher, '/api/devices/query')).toHaveLength(1);
  // The tab closes the work of the person who started the request.
  expect(auth.session()).toBeNull();
  expect(auth.interrupted()).toBe(false);
  expect(router.navigateByUrl).toHaveBeenCalledWith('/login');
});

it('does not repeat the request in another session lifetime', async () => {
  const { auth, fetcher, router } = await initialize();
  fetcher.mockResolvedValueOnce(response({ reason: 'access-reloaded' }, 409));
  fetcher.mockResolvedValueOnce(
    response(session({ csrfToken: 'c'.repeat(64) })),
  );
  const answer = await auth.request('/api/devices/query', { limit: 5 });
  expect(answer.status).toBe(409);
  expect(sent(fetcher, '/api/devices/query')).toHaveLength(1);
  // The same person stays signed in under the new lifetime, and the first answer stands.
  expect(auth.session()?.csrfToken).toBe('c'.repeat(64));
  expect(auth.interrupted()).toBe(false);
  expect(router.navigateByUrl).not.toHaveBeenCalled();
});

it('marks the session that sent the repeat when the repeat answers 401', async () => {
  const { auth, fetcher } = await initialize();
  fetcher.mockResolvedValueOnce(response({ reason: 'access-reloaded' }, 409));
  fetcher.mockResolvedValueOnce(response(session()));
  fetcher.mockResolvedValueOnce(response({ code: 'access-changed' }, 401));
  const answer = await auth.request('/api/devices/query', { limit: 5 });
  expect(answer.status).toBe(401);
  expect(sent(fetcher, '/api/devices/query')).toHaveLength(2);
  expect(auth.interrupted()).toBe(true);
  expect(auth.interruptedPrincipalId()).toBe(session().identity.id);
});
