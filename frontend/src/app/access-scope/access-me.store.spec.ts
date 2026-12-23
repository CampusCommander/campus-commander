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

/** One held answer, so a check can settle a read at the moment it chooses. */
function held() {
  let release: (value: Response) => void = () => undefined;
  return {
    response: () =>
      new Promise<Response>((resolve) => {
        release = resolve;
      }),
    release: (value: Response) => release(value),
  };
}

function setup(
  options: {
    session?: ReturnType<typeof person> | null;
    coverage?: Entry[];
    phase?: number;
    response?: () => Promise<Response>;
  } = {},
) {
  const session = signal<ReturnType<typeof person> | null>(
    options.session ?? person(),
  );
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
        assetCoverage: [{ action: 'devices:export', coverage: 'scoped' }],
      }),
    });
    store.ensure();
    expect(request).not.toHaveBeenCalled();
  });

  it.each(['jobs:read', 'jobs:manage'] as const)(
    'reads names for a person with only scoped %s coverage',
    async (action) => {
      const { store, request } = setup({
        session: person({
          assetCoverage: [{ action, coverage: 'scoped' }],
        }),
      });
      store.ensure();
      expect(request).toHaveBeenCalledTimes(1);
      await vi.waitFor(() =>
        expect(store.names()).toEqual(['Smith Elementary']),
      );
    },
  );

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

  it('reads again for a new scope revision while the page stays open', async () => {
    const { store, request, session } = setup();
    store.ensure();
    await vi.waitFor(() => expect(store.names()).toEqual(['Smith Elementary']));
    session.set(person({ scopeRevision: 2 }));
    TestBed.tick();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('reads again for a new identity while the page stays open', async () => {
    const { store, request, session } = setup();
    store.ensure();
    await vi.waitFor(() => expect(store.names()).toEqual(['Smith Elementary']));
    session.set(person({ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }));
    TestBed.tick();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('reads again for a replacement session under the same key', async () => {
    const first = held();
    const second = held();
    let reads = 0;
    const { store, request, session } = setup({
      response: () => (++reads === 1 ? first.response() : second.response()),
    });
    const done = store.ensure();
    // The initial effect runs before the replacement, so only the replacement can read twice.
    TestBed.tick();
    // A new sign-in keeps the identity and the scope revision and changes the CSRF token.
    session.set({ ...person(), csrfToken: 'b'.repeat(64) });
    TestBed.tick();
    first.release(answer(['Old collection']));
    await done;
    // The old answer settles through JSON parsing and publishes nothing into the new session.
    expect(store.names()).toEqual([]);
    // The mounted caption reads again for the replacement session without a page reopen.
    expect(request).toHaveBeenCalledTimes(2);
    second.release(answer(['Smith Elementary']));
    await vi.waitFor(() => expect(store.names()).toEqual(['Smith Elementary']));
  });

  it('refuses an old answer that lands before the effect aligns a replacement session', async () => {
    const first = held();
    const second = held();
    let reads = 0;
    const { store, request, session } = setup({
      response: () => (++reads === 1 ? first.response() : second.response()),
    });
    const done = store.ensure();
    TestBed.tick();
    // The token changes, but the effect has not aligned the store when the old answer lands.
    session.set({ ...person(), csrfToken: 'b'.repeat(64) });
    first.release(answer(['Old collection']));
    await done;
    expect(store.names()).toEqual([]);
    // The effect then aligns the replacement session and reads again.
    TestBed.tick();
    expect(request).toHaveBeenCalledTimes(2);
    second.release(answer(['Smith Elementary']));
    await vi.waitFor(() => expect(store.names()).toEqual(['Smith Elementary']));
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
    const first = held();
    const second = held();
    let reads = 0;
    const { store, session, request } = setup({
      response: () => (++reads === 1 ? first.response() : second.response()),
    });
    const done = store.ensure();
    session.set(person({ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }));
    TestBed.tick();
    expect(request).toHaveBeenCalledTimes(2);
    first.release(answer(['Smith Elementary']));
    await done;
    expect(store.names()).toEqual([]);
    second.release(answer(['North Cluster']));
    await vi.waitFor(() => expect(store.names()).toEqual(['North Cluster']));
  });

  it('publishes no names from an answer of an interrupted session', async () => {
    const first = held();
    const { store, interrupted } = setup({ response: first.response });
    const done = store.ensure();
    interrupted.set(true);
    first.release(answer(['Smith Elementary']));
    await done;
    expect(store.names()).toEqual([]);
  });

  it('publishes nothing from a read that spans a null session and a same-key restore', async () => {
    const first = held();
    const second = held();
    let reads = 0;
    const { store, session, request } = setup({
      response: () => (++reads === 1 ? first.response() : second.response()),
    });
    const done = store.ensure();
    session.set(null);
    TestBed.tick();
    session.set(person());
    TestBed.tick();
    // The restored session reads again, even though the key is the same.
    expect(request).toHaveBeenCalledTimes(2);
    first.release(answer(['Old collection']));
    await done;
    expect(store.names()).toEqual([]);
    second.release(answer(['Smith Elementary']));
    await vi.waitFor(() => expect(store.names()).toEqual(['Smith Elementary']));
  });

  it('does not let an obsolete answer clear a newer pending read', async () => {
    const first = held();
    const second = held();
    let reads = 0;
    const { store, session, request } = setup({
      response: () => (++reads === 1 ? first.response() : second.response()),
    });
    const done = store.ensure();
    session.set(person({ scopeRevision: 2 }));
    TestBed.tick();
    expect(request).toHaveBeenCalledTimes(2);
    first.release(answer(['Old collection']));
    // The settled obsolete read runs its own cleanup before the next page open.
    await done;
    // It leaves the newer read in its slot, so no third read starts.
    store.ensure();
    expect(request).toHaveBeenCalledTimes(2);
    second.release(answer(['North Cluster']));
    await vi.waitFor(() => expect(store.names()).toEqual(['North Cluster']));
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
