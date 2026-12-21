import { describe, expect, it, vi } from 'vitest';
import { entityRequest, refreshHeldRows } from './entity-api';
import { EntityRowRefresh } from './entity-row-refresh';
import {
  testEntityDescriptor,
  type TestEntityRow,
} from './testing/test-entity';

const row = (itemId: string, label = itemId): TestEntityRow => ({
  itemId,
  label,
  revision: 1,
});

/** A grid that holds one loaded row per record. */
const gridOf = (...rows: TestEntityRow[]) => {
  const nodes = rows.map((value) => {
    const node: {
      group: boolean;
      data?: TestEntityRow;
      updateData: (next: TestEntityRow) => void;
    } = {
      group: false,
      data: value,
      updateData: (next) => {
        node.data = next;
      },
    };
    return node;
  });
  const api = {
    forEachNode: (callback: (node: (typeof nodes)[number]) => void) => {
      for (const node of nodes) callback(node);
    },
    getRowNode: (id: string) => nodes.find((node) => node.data?.itemId === id),
  } as unknown as Parameters<EntityRowRefresh<TestEntityRow>['attach']>[0];
  return { api, nodes };
};

/** The answer of a rows-by-ID read. */
const answer = (rows: unknown[]) =>
  ({ ok: true, json: async () => ({ rows }) }) as unknown as Response;

const sessionOf = (request = vi.fn()) => ({ request });

describe('one request of an entity store', () => {
  it('sends the route and the rest of the path unchanged', async () => {
    const auth = sessionOf(vi.fn(async () => ({ ok: true }) as Response));
    const body = { itemIds: ['a'] };

    await entityRequest(
      testEntityDescriptor,
      { auth, offline: vi.fn() },
      '/by-ids',
      body,
    );

    expect(auth.request).toHaveBeenCalledWith('/api/items/by-ids', body);
  });

  it('sends a request that carries no body', async () => {
    const auth = sessionOf(vi.fn(async () => ({ ok: true }) as Response));

    await entityRequest(
      testEntityDescriptor,
      { auth, offline: vi.fn() },
      '/query',
    );

    expect(auth.request).toHaveBeenCalledWith('/api/items/query', undefined);
  });

  it('answers the response and reports the person online', async () => {
    const response = { ok: true } as Response;
    const offline = vi.fn();

    const result = await entityRequest(
      testEntityDescriptor,
      { auth: sessionOf(vi.fn(async () => response)), offline },
      '/sync',
    );

    expect(result).toBe(response);
    expect(offline).toHaveBeenCalledWith(false);
  });

  it('answers null and reports the person offline when the send fails', async () => {
    const offline = vi.fn();
    const auth = sessionOf(
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );

    const result = await entityRequest(
      testEntityDescriptor,
      { auth, offline },
      '/sync',
    );

    expect(result).toBeNull();
    expect(offline).toHaveBeenCalledWith(true);
  });

  it('keeps the offline state of a caller that left', async () => {
    const offline = vi.fn();
    const auth = sessionOf(
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );

    await entityRequest(
      testEntityDescriptor,
      {
        auth,
        offline,
        owns: () => false,
      },
      '/sync',
    );

    expect(offline).not.toHaveBeenCalled();
  });
});

describe('the held-row read of an entity store', () => {
  const heldRead = (
    rows: TestEntityRow[],
    request: (path: string, body?: unknown) => Promise<Response | null>,
    ids: readonly string[] | 'all' = 'all',
    current: () => boolean = () => true,
  ) => {
    const refresh = new EntityRowRefresh(testEntityDescriptor);
    const grid = gridOf(...rows);
    refresh.attach(grid.api);
    return {
      grid,
      run: () =>
        refreshHeldRows(testEntityDescriptor, {
          request,
          rows: refresh,
          ids,
          current,
        }),
    };
  };

  it('reads the held rows and applies the answer', async () => {
    const request = vi.fn(async () => answer([row('a', 'read'), row('b')]));
    const held = heldRead([row('a'), row('b')], request);

    await held.run();

    expect(request).toHaveBeenCalledWith('/by-ids', { itemIds: ['a', 'b'] });
    expect(held.grid.nodes[0].data?.label).toBe('read');
  });

  it('reads only the named rows', async () => {
    const request = vi.fn(async () => answer([row('b')]));
    const held = heldRead([row('a'), row('b')], request, ['b']);

    await held.run();

    expect(request).toHaveBeenCalledWith('/by-ids', { itemIds: ['b'] });
  });

  it('reads nothing when no held row matches', async () => {
    const request = vi.fn(async () => answer([]));
    const held = heldRead([row('a')], request, ['z']);

    await held.run();

    expect(request).not.toHaveBeenCalled();
  });

  it('splits the held rows at the limit of the descriptor', async () => {
    const rows = Array.from({ length: 51 }, (_, index) => row(`r${index}`));
    const request = vi.fn(async (_path: string, body?: unknown) =>
      answer((body as { itemIds: string[] }).itemIds.map((id) => row(id))),
    );
    const held = heldRead(rows, request);

    await held.run();

    expect(request).toHaveBeenCalledTimes(2);
    expect(
      (request.mock.calls[0][1] as { itemIds: string[] }).itemIds,
    ).toHaveLength(50);
    expect(
      (request.mock.calls[1][1] as { itemIds: string[] }).itemIds,
    ).toHaveLength(1);
  });

  it('stops on a failed answer', async () => {
    const request = vi.fn(
      async () => ({ ok: false, json: async () => ({}) }) as Response,
    );
    const held = heldRead([row('a')], request);

    await held.run();

    expect(held.grid.nodes[0].data?.label).toBe('a');
  });

  it('ignores the answer for a caller that left', async () => {
    const request = vi.fn(async () => answer([row('a', 'answered')]));
    const held = heldRead([row('a', 'held')], request, 'all', () => false);

    await held.run();

    expect(held.grid.nodes[0].data?.label).toBe('held');
  });

  it('drops the rows that the caller refuses to claim', async () => {
    const request = vi.fn(async () => answer([row('a', 'answered')]));
    const refresh = new EntityRowRefresh(testEntityDescriptor);
    const grid = gridOf(row('a', 'held'));
    refresh.attach(grid.api);
    const claim = vi.fn(() => [] as TestEntityRow[]);

    await refreshHeldRows(testEntityDescriptor, {
      request,
      rows: refresh,
      ids: 'all',
      current: () => true,
      claim,
    });

    expect(claim).toHaveBeenCalledTimes(1);
    expect(claim).toHaveBeenCalledWith([row('a', 'answered')], 0);
    expect(grid.nodes[0].data?.label).toBe('held');
  });

  it('takes a rising sequence for each page request and keeps only the rows that the claim accepts', async () => {
    const rows = Array.from({ length: 51 }, (_, index) =>
      row(`r${index}`, 'held'),
    );
    const refresh = new EntityRowRefresh(testEntityDescriptor);
    const grid = gridOf(...rows);
    refresh.attach(grid.api);
    const events: string[] = [];
    let next = 0;
    const request = vi.fn(async (_path: string, body?: unknown) => {
      events.push('request');
      const ids = (body as { itemIds: string[] }).itemIds;
      return answer(ids.map((id) => row(id, `read ${id}`)));
    });

    await refreshHeldRows(testEntityDescriptor, {
      request,
      rows: refresh,
      ids: 'all',
      current: () => true,
      sequence: () => {
        const value = ++next;
        events.push(`sequence ${value}`);
        return value;
      },
      claim: (page, sequence) => {
        events.push(`claim ${sequence}`);
        return page.filter((value) => value.itemId !== 'r0');
      },
    });

    expect(events).toEqual([
      'sequence 1',
      'request',
      'claim 1',
      'sequence 2',
      'request',
      'claim 2',
    ]);
    expect(grid.nodes[0].data?.label).toBe('held');
    expect(grid.nodes[1].data?.label).toBe('read r1');
    expect(grid.nodes[50].data?.label).toBe('read r50');
  });

  it('reads the remaining pages after a claim drops a whole page', async () => {
    const rows = Array.from({ length: 51 }, (_, index) =>
      row(`r${index}`, 'held'),
    );
    const refresh = new EntityRowRefresh(testEntityDescriptor);
    const grid = gridOf(...rows);
    refresh.attach(grid.api);
    const request = vi.fn(async (_path: string, body?: unknown) =>
      answer(
        (body as { itemIds: string[] }).itemIds.map((id) =>
          row(id, `read ${id}`),
        ),
      ),
    );

    await refreshHeldRows(testEntityDescriptor, {
      request,
      rows: refresh,
      ids: 'all',
      current: () => true,
      claim: (page) => page.filter((value) => value.itemId === 'r50'),
    });

    expect(request).toHaveBeenCalledTimes(2);
    expect(grid.nodes[0].data?.label).toBe('held');
    expect(grid.nodes[50].data?.label).toBe('read r50');
  });
});
