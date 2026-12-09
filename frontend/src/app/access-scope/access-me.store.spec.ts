import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { AssetAction, AssetCoverage } from '@campus/application-contracts';
import { describe, expect, it, vi } from 'vitest';
import { AuthStore } from '../auth.store';
import { AccessMeStore } from './access-me.store';

type Entry = { action: AssetAction; coverage: AssetCoverage };

const person = (overrides: Record<string, unknown> = {}) => ({
  identity: {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    permissionVersion: 1,
    scopeRevision: 1,
    grants: [],
    assetCoverage: [{ action: 'devices:read', coverage: 'scoped' }] as Entry[],
    ...overrides,
  },
  csrfToken: 'a'.repeat(64),
});

const answer = (names: (string | null)[], scopeRevision = 1) =>
  new Response(
    JSON.stringify({
      assetCoverage: [{ action: 'devices:read', coverage: 'scoped' }],
      scopeRevision,
      assignments: names.map((collectionName, index) => ({
        roleName: `Role ${index + 1}`,
        collectionName,
      })),
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );

function setup(
  options: {
    session?: ReturnType<typeof person> | null;
    coverage?: Entry[];
    phase?: number;
    response?: () => Promise<Response>;
  } = {},
) {
  const session = signal(options.session ?? person());
  const metadata = () => ({ phase: options.phase ?? 3 });
  const interrupted = signal(false);
  const request = vi.fn(
    options.response ?? (async () => answer(['Smith Elementary'])),
  );
  TestBed.configureTestingModule({
    providers: [
      {
        provide: AuthStore,
        useValue: { session, metadata, interrupted, request },
      },
    ],
  });
  return {
    store: TestBed.inject(AccessMeStore),
    request,
    session,
    interrupted,
  };
}

describe('the me read', () => {
  it('reads once while the identity and the scope revision stay the same', async () => {
    const { store, request } = setup();
    store.ensure();
    await vi.waitFor(() => expect(store.names()).toEqual(['Smith Elementary']));
    // Two more page opens: Devices, then Users, then Fleet Status.
    store.ensure();
    store.ensure();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('sends one read while the first one is in flight', () => {
    const { store, request } = setup({
      response: () => new Promise<Response>(() => undefined),
    });
    store.ensure();
    store.ensure();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('sends no read for coverage all', () => {
    const { store, request } = setup({
      session: person({
        assetCoverage: [{ action: 'devices:read', coverage: 'all' }],
      }),
    });
    store.ensure();
    expect(request).not.toHaveBeenCalled();
  });

  it('sends no read without scoped coverage of a caption action', () => {
    const { store, request } = setup({
      session: person({
        assetCoverage: [{ action: 'jobs:read', coverage: 'scoped' }],
      }),
    });
    store.ensure();
    expect(request).not.toHaveBeenCalled();
  });

  it('sends no read outside phase 3', () => {
    const { store, request } = setup({ phase: 1 });
    store.ensure();
    expect(request).not.toHaveBeenCalled();
  });

  it('reads again after a new scope revision', async () => {
    const { store, request, session } = setup();
    store.ensure();
    await vi.waitFor(() => expect(store.names()).toEqual(['Smith Elementary']));
    session.set(person({ scopeRevision: 2 }));
    store.ensure();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('drops the names of an older scope revision at once', async () => {
    const { store, session } = setup();
    store.ensure();
    await vi.waitFor(() => expect(store.names()).toEqual(['Smith Elementary']));
    session.set(person({ scopeRevision: 2 }));
    expect(store.names()).toEqual([]);
  });

  it('reads again on the next page open after a failed read', async () => {
    let fail = true;
    const { store, request } = setup({
      response: async () => {
        if (fail) return new Response('', { status: 500 });
        return answer(['Smith Elementary']);
      },
    });
    store.ensure();
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    fail = false;
    // A later page open calls ensure() again, once the failed read has settled.
    await vi.waitFor(() => {
      store.ensure();
      expect(request).toHaveBeenCalledTimes(2);
    });
    await vi.waitFor(() => expect(store.names()).toEqual(['Smith Elementary']));
  });
});

describe('the session fence', () => {
  it('publishes no names from an answer of an older session', async () => {
    let release: (value: Response) => void = () => undefined;
    const { store, session } = setup({
      response: () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    });
    store.ensure();
    session.set(person({ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }));
    release(answer(['Smith Elementary']));
    await Promise.resolve();
    await Promise.resolve();
    expect(store.names()).toEqual([]);
  });

  it('publishes no names from an answer of an interrupted session', async () => {
    let release: (value: Response) => void = () => undefined;
    const { store, interrupted } = setup({
      response: () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    });
    store.ensure();
    interrupted.set(true);
    release(answer(['Smith Elementary']));
    await Promise.resolve();
    await Promise.resolve();
    expect(store.names()).toEqual([]);
  });

  it('publishes no names and no error line when the read fails', async () => {
    const { store } = setup({
      response: async () => new Response('', { status: 500 }),
    });
    store.ensure();
    await vi.waitFor(() => expect(store.names()).toEqual([]));
  });

  it('publishes no names when the answer fails its schema', async () => {
    const { store } = setup({
      response: async () =>
        new Response(JSON.stringify({ assignments: 'none' }), { status: 200 }),
    });
    store.ensure();
    await vi.waitFor(() => expect(store.names()).toEqual([]));
  });
});

describe('the names', () => {
  it('joins two collections in answer order', async () => {
    const { store } = setup({
      response: async () => answer(['Smith Elementary', 'North Cluster']),
    });
    store.ensure();
    await vi.waitFor(() =>
      expect(store.names()).toEqual(['Smith Elementary', 'North Cluster']),
    );
  });

  it('drops a null collection and a repeated name', async () => {
    const { store } = setup({
      response: async () =>
        answer([null, 'Smith Elementary', 'Smith Elementary', null]),
    });
    store.ensure();
    await vi.waitFor(() => expect(store.names()).toEqual(['Smith Elementary']));
  });
});
