import { describe, expect, it, vi } from 'vitest';
import { EntityRowRefresh } from './entity-row-refresh';
import {
  testEntityDescriptor,
  type TestEntityRow,
} from './testing/test-entity';

const row = (itemId: string, revision = 1, label = itemId): TestEntityRow => ({
  itemId,
  label,
  revision,
});

/** The fence and the patch of one entity, switched on the test entity (D8). */
const versioned = {
  ...testEntityDescriptor,
  rowVersion: (value: TestEntityRow) => value.revision,
};
const patched = { ...testEntityDescriptor, rowPatch: true };

interface FakeNode {
  group: boolean;
  data?: TestEntityRow;
  updateData: (next: TestEntityRow) => void;
}

/** A grid that holds one loaded row per record. */
const gridOf = (...rows: TestEntityRow[]) => {
  const nodes: FakeNode[] = rows.map((value) => {
    const node: FakeNode = {
      group: false,
      data: value,
      updateData: (next) => {
        node.data = next;
      },
    };
    return node;
  });
  const api = {
    forEachNode: (callback: (node: FakeNode) => void) => {
      for (const node of nodes) callback(node);
    },
    getRowNode: (id: string) => nodes.find((node) => node.data?.itemId === id),
  } as unknown as Parameters<EntityRowRefresh<TestEntityRow>['attach']>[0];
  return { api, nodes };
};

describe('the held rows of an entity without an option', () => {
  it('replaces every answered row', () => {
    const refresh = new EntityRowRefresh(testEntityDescriptor);
    const grid = gridOf(row('a', 1, 'first'), row('b'));
    refresh.attach(grid.api);

    refresh.apply([row('a', 1, 'second')]);

    expect(grid.nodes[0].data?.label).toBe('second');
    expect(grid.nodes[1].data?.label).toBe('b');
  });

  it('reports every answered row, so a cache follows the same observation', () => {
    const refresh = new EntityRowRefresh(testEntityDescriptor);
    const grid = gridOf(row('a'));
    refresh.attach(grid.api);
    const listener = vi.fn();

    refresh.onApply(listener);
    refresh.apply([row('a'), row('b')]);

    expect(listener).toHaveBeenCalledWith([row('a'), row('b')]);
  });

  it('stops reporting to a listener that left', () => {
    const refresh = new EntityRowRefresh(testEntityDescriptor);
    refresh.attach(gridOf(row('a')).api);
    const listener = vi.fn();
    const stop = refresh.onApply(listener);

    stop();
    refresh.apply([row('a')]);

    expect(listener).not.toHaveBeenCalled();
  });

  it('ignores a named-field patch', () => {
    const refresh = new EntityRowRefresh(testEntityDescriptor);
    const grid = gridOf(row('a', 1, 'first'));
    refresh.attach(grid.api);
    const listener = vi.fn();
    refresh.onApply(listener);

    refresh.patch([{ itemId: 'a', values: { label: 'second' } }]);

    expect(grid.nodes[0].data?.label).toBe('first');
    expect(listener).not.toHaveBeenCalled();
  });

  it('lists the held IDs that pass the test', () => {
    const refresh = new EntityRowRefresh(testEntityDescriptor);
    const grid = gridOf(row('a'), row('b'), row('c'));
    refresh.attach(grid.api);

    expect(refresh.held()).toEqual(['a', 'b', 'c']);
    expect(refresh.held((value) => value.itemId !== 'b')).toEqual(['a', 'c']);
  });

  it('holds no row before a grid attaches', () => {
    const refresh = new EntityRowRefresh(testEntityDescriptor);

    expect(refresh.held()).toEqual([]);
    expect(refresh.current()).toBe(0);
  });
});

describe('the held rows of an entity with the record-version fence', () => {
  it('keeps an older record and reports nothing', () => {
    const refresh = new EntityRowRefresh(versioned);
    const grid = gridOf(row('a', 2, 'held'));
    refresh.attach(grid.api);
    const listener = vi.fn();
    refresh.onApply(listener);

    refresh.apply([row('a', 1, 'older')]);

    expect(grid.nodes[0].data?.label).toBe('held');
    expect(listener).not.toHaveBeenCalled();
  });

  it('takes an equal or a newer record', () => {
    const refresh = new EntityRowRefresh(versioned);
    const grid = gridOf(row('a', 2, 'held'));
    refresh.attach(grid.api);

    refresh.apply([row('a', 2, 'same')]);
    expect(grid.nodes[0].data?.label).toBe('same');

    refresh.apply([row('a', 3, 'newer')]);
    expect(grid.nodes[0].data?.label).toBe('newer');
  });

  it('reports only the rows that pass the fence', () => {
    const refresh = new EntityRowRefresh(versioned);
    const grid = gridOf(row('a', 2), row('b', 5));
    refresh.attach(grid.api);
    const listener = vi.fn();
    refresh.onApply(listener);

    refresh.apply([row('a', 3), row('b', 4)]);

    expect(listener).toHaveBeenCalledWith([row('a', 3)]);
  });

  it('applies nothing for the attachment of a grid that left', () => {
    const refresh = new EntityRowRefresh(versioned);
    const first = gridOf(row('a', 1, 'held'));
    refresh.attach(first.api);
    const attachment = refresh.current();
    refresh.detach(first.api);
    const second = gridOf(row('a', 1, 'replacement'));
    refresh.attach(second.api);

    refresh.apply([row('a', 2, 'answered')], attachment);

    expect(second.nodes[0].data?.label).toBe('replacement');
    expect(first.nodes[0].data?.label).toBe('held');
  });

  it('applies nothing after its grid leaves', () => {
    const refresh = new EntityRowRefresh(versioned);
    const grid = gridOf(row('a', 1, 'held'));
    refresh.attach(grid.api);
    const attachment = refresh.current();
    const listener = vi.fn();
    refresh.onApply(listener);

    refresh.detach(grid.api);
    refresh.apply([row('a', 2, 'answered')], attachment);

    expect(grid.nodes[0].data?.label).toBe('held');
    expect(listener).not.toHaveBeenCalled();
  });

  it('bumps the attachment when a grid attaches or detaches', () => {
    const refresh = new EntityRowRefresh(versioned);
    const grid = gridOf(row('a'));
    const before = refresh.current();

    refresh.attach(grid.api);
    expect(refresh.current()).not.toBe(before);
    const attached = refresh.current();

    refresh.detach(grid.api);
    expect(refresh.current()).not.toBe(attached);
  });

  it('keeps the grid of another attachment when a detached grid lets go', () => {
    const refresh = new EntityRowRefresh(versioned);
    const grid = gridOf(row('a'));
    const replacement = gridOf(row('b'));
    refresh.attach(grid.api);
    refresh.attach(replacement.api);

    refresh.detach(grid.api);

    expect(refresh.held()).toEqual(['b']);
  });
});

describe('the held rows of an entity with the named-field patch', () => {
  it('replaces the named fields and keeps the rest', () => {
    const refresh = new EntityRowRefresh(patched);
    const grid = gridOf(row('a', 4, 'first'));
    refresh.attach(grid.api);

    refresh.patch([{ itemId: 'a', values: { label: 'second' } }]);

    expect(grid.nodes[0].data).toEqual(row('a', 4, 'second'));
  });

  it('reports the changed rows', () => {
    const refresh = new EntityRowRefresh(patched);
    refresh.attach(gridOf(row('a')).api);
    const listener = vi.fn();
    refresh.onApply(listener);

    refresh.patch([{ itemId: 'a', values: { label: 'second' } }]);

    expect(listener).toHaveBeenCalledWith([row('a', 1, 'second')]);
  });

  it('skips a row that the grid does not hold', () => {
    const refresh = new EntityRowRefresh(patched);
    const grid = gridOf(row('a', 1, 'first'));
    refresh.attach(grid.api);
    const listener = vi.fn();
    refresh.onApply(listener);

    refresh.patch([{ itemId: 'z', values: { label: 'absent' } }]);

    expect(grid.nodes[0].data?.label).toBe('first');
    expect(listener).not.toHaveBeenCalled();
  });
});
