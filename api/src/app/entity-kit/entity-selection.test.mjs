/**
 * The shared selection functions (design section 5, the EK-B3 Refresh rows, and section 9.4).
 *
 * The literals of `BASE` come from a detached worktree at 1871825e, which ran the old
 * per-entity selection modules with a pinned clock. The command is in the hand-off. They pin
 * the behaviour that a person sees: no change (owner answer Q3).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { userSelectionSpecSchema } from '@campus/application-contracts';
import { deviceDescriptor } from '../devices/device-query.ts';
import { userDescriptor } from '../users/user-query.ts';
import {
  SELECTION_MARKER_SECONDS,
  SELECTION_SECONDS,
  SELECTION_STORAGE_SECONDS,
  SelectionBusyError,
  SelectionTooLargeError,
  applySelectionOps,
  changeSelection,
  emptySelection,
  hasSelection,
  parseSelection,
  readSelection,
  selectionSpec,
  selectionStorageKey,
} from './entity-selection.ts';
import { testEntity } from './test-entity.mjs';

const PINNED = Date.parse('2026-12-06T12:00:00.000Z');

/** A row matches when its ID ends in an even digit. The base run used the same rule. */
const matching = async (_predicates, ids) =>
  ids.filter((id) => Number(id.slice(-1)) % 2 === 0);
const selectedIn = async () => ['d2'];

/** One cache per change, seeded with the starting state. It records each stored value. */
function seeded(state) {
  const store = new Map([['cc:seed', JSON.stringify(state)]]);
  const swaps = [];
  return {
    swaps,
    get: async (key) => store.get(key) ?? null,
    swap: async (key, expected, value) => {
      if ((store.get(key) ?? null) !== expected) return false;
      swaps.push(value);
      store.set(key, value);
      return true;
    },
  };
}

const BASE = {
  device: {
    state: {
      terms: [
        [
          {
            field: 'model',
            operator: 'contains',
            value: 'Latitude',
          },
        ],
      ],
      groups: [],
      additions: ['d1'],
      exceptions: ['d2'],
    },
    ops: [
      [
        {
          op: 'select',
          ids: ['d3', 'd1'],
        },
        {
          op: 'deselect',
          ids: ['d4'],
        },
      ],
      [
        {
          op: 'selectGroup',
          predicates: [
            {
              field: 'orgUnitPath',
              operator: 'in',
              values: ['/A'],
            },
          ],
          by: ['orgUnitPath'],
          route: ['/A'],
        },
      ],
      [
        {
          op: 'deselectAll',
        },
        {
          op: 'selectAll',
          predicates: [
            {
              field: 'model',
              operator: 'contains',
              value: 'Latitude',
            },
          ],
        },
      ],
    ],
    apply: [
      {
        terms: [
          [
            {
              field: 'model',
              operator: 'contains',
              value: 'Latitude',
            },
          ],
        ],
        groups: [],
        additions: ['d1', 'd3'],
        exceptions: ['d2', 'd4'],
      },
      {
        terms: [
          [
            {
              field: 'model',
              operator: 'contains',
              value: 'Latitude',
            },
          ],
        ],
        groups: [
          {
            predicates: [
              {
                field: 'orgUnitPath',
                operator: 'in',
                values: ['/A'],
              },
            ],
            by: ['orgUnitPath'],
            route: ['/A'],
          },
        ],
        additions: ['d1'],
        exceptions: [],
      },
      {
        terms: [
          [
            {
              field: 'model',
              operator: 'contains',
              value: 'Latitude',
            },
          ],
        ],
        groups: [],
        additions: [],
        exceptions: [],
      },
    ],
    store: [
      {
        terms: [
          [
            {
              field: 'model',
              operator: 'contains',
              value: 'Latitude',
            },
          ],
        ],
        groups: [],
        additions: ['d1', 'd3'],
        exceptions: ['d2', 'd4'],
        changedAt: '2026-12-06T12:00:00.000Z',
      },
      {
        terms: [
          [
            {
              field: 'model',
              operator: 'contains',
              value: 'Latitude',
            },
          ],
        ],
        groups: [
          {
            predicates: [
              {
                field: 'orgUnitPath',
                operator: 'in',
                values: ['/A'],
              },
            ],
            by: ['orgUnitPath'],
            route: ['/A'],
          },
        ],
        additions: ['d1'],
        exceptions: [],
        changedAt: '2026-12-06T12:00:00.000Z',
      },
      {
        terms: [
          [
            {
              field: 'model',
              operator: 'contains',
              value: 'Latitude',
            },
          ],
        ],
        groups: [],
        additions: [],
        exceptions: [],
        changedAt: '2026-12-06T12:00:00.000Z',
      },
    ],
    spec: [
      {
        terms: [
          {
            type: 'all',
            predicates: [
              {
                field: 'model',
                operator: 'contains',
                value: 'Latitude',
              },
            ],
          },
        ],
        groups: [],
        added: 2,
        excluded: 2,
        selectedCount: 7,
        expiredAt: null,
      },
      {
        terms: [
          {
            type: 'all',
            predicates: [
              {
                field: 'model',
                operator: 'contains',
                value: 'Latitude',
              },
            ],
          },
        ],
        groups: [
          {
            predicates: [
              {
                field: 'orgUnitPath',
                operator: 'in',
                values: ['/A'],
              },
            ],
            by: ['orgUnitPath'],
            route: ['/A'],
          },
        ],
        added: 1,
        excluded: 0,
        selectedCount: 7,
        expiredAt: null,
      },
      {
        terms: [
          {
            type: 'all',
            predicates: [
              {
                field: 'model',
                operator: 'contains',
                value: 'Latitude',
              },
            ],
          },
        ],
        groups: [],
        added: 0,
        excluded: 0,
        selectedCount: 7,
        expiredAt: null,
      },
    ],
  },
  user: {
    state: {
      terms: [
        [
          {
            field: 'department',
            operator: 'equals',
            value: 'Science',
          },
        ],
      ],
      additions: ['u1'],
      exceptions: ['u2'],
    },
    ops: [
      [
        {
          op: 'select',
          ids: ['u3', 'u1'],
        },
        {
          op: 'deselect',
          ids: ['u4'],
        },
      ],
      [
        {
          op: 'selectAll',
          predicates: [
            {
              field: 'department',
              operator: 'equals',
              value: 'Arts',
            },
          ],
        },
        {
          op: 'select',
          ids: ['u5'],
        },
      ],
      [
        {
          op: 'deselectAll',
        },
        {
          op: 'select',
          ids: ['u6'],
        },
      ],
    ],
    apply: [
      {
        terms: [
          [
            {
              field: 'department',
              operator: 'equals',
              value: 'Science',
            },
          ],
        ],
        additions: ['u1', 'u3'],
        exceptions: ['u2', 'u4'],
      },
      {
        terms: [
          [
            {
              field: 'department',
              operator: 'equals',
              value: 'Science',
            },
          ],
          [
            {
              field: 'department',
              operator: 'equals',
              value: 'Arts',
            },
          ],
        ],
        additions: ['u1', 'u5'],
        exceptions: [],
      },
      {
        terms: [],
        additions: ['u6'],
        exceptions: [],
      },
    ],
    store: [
      {
        terms: [
          [
            {
              field: 'department',
              operator: 'equals',
              value: 'Science',
            },
          ],
        ],
        additions: ['u1', 'u3'],
        exceptions: ['u2', 'u4'],
        changedAt: '2026-12-06T12:00:00.000Z',
      },
      {
        terms: [
          [
            {
              field: 'department',
              operator: 'equals',
              value: 'Science',
            },
          ],
          [
            {
              field: 'department',
              operator: 'equals',
              value: 'Arts',
            },
          ],
        ],
        additions: ['u1', 'u5'],
        exceptions: [],
        changedAt: '2026-12-06T12:00:00.000Z',
      },
      {
        terms: [],
        additions: ['u6'],
        exceptions: [],
        changedAt: '2026-12-06T12:00:00.000Z',
      },
    ],
    spec: [
      {
        terms: [
          {
            type: 'all',
            predicates: [
              {
                field: 'department',
                operator: 'equals',
                value: 'Science',
              },
            ],
          },
        ],
        added: 2,
        excluded: 2,
        selectedCount: 7,
        expiredAt: null,
      },
      {
        terms: [
          {
            type: 'all',
            predicates: [
              {
                field: 'department',
                operator: 'equals',
                value: 'Science',
              },
            ],
          },
          {
            type: 'all',
            predicates: [
              {
                field: 'department',
                operator: 'equals',
                value: 'Arts',
              },
            ],
          },
        ],
        added: 2,
        excluded: 0,
        selectedCount: 7,
        expiredAt: null,
      },
      {
        terms: [],
        added: 1,
        excluded: 0,
        selectedCount: 7,
        expiredAt: null,
      },
    ],
  },
};

test('the selection windows keep their three values', () => {
  assert.equal(SELECTION_SECONDS, 12 * 60 * 60);
  assert.equal(SELECTION_MARKER_SECONDS, 24 * 60 * 60);
  assert.equal(SELECTION_STORAGE_SECONDS, 36 * 60 * 60);
});

test('a device batch equals the base answer, store, and answer text', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: PINNED });
  for (const [index, ops] of BASE.device.ops.entries()) {
    assert.deepEqual(
      await applySelectionOps(
        deviceDescriptor,
        BASE.device.state,
        ops,
        matching,
        selectedIn,
      ),
      BASE.device.apply[index],
    );
    const cache = seeded(BASE.device.state);
    const stored = await changeSelection(
      deviceDescriptor,
      cache,
      'cc:seed',
      async () => BASE.device.apply[index],
    );
    assert.deepEqual(stored, BASE.device.store[index]);
    // G1: the swap text keeps the device shape, its empty group list included.
    assert.equal(cache.swaps.length, 1);
    assert.equal(cache.swaps[0], JSON.stringify(BASE.device.store[index]));
    assert.deepEqual(JSON.parse(cache.swaps[0]), BASE.device.store[index]);
    assert.deepEqual(
      selectionSpec(deviceDescriptor, BASE.device.apply[index], 7),
      BASE.device.spec[index],
    );
  }
});

test('a user batch equals the base answer, store, and answer text', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: PINNED });
  for (const [index, ops] of BASE.user.ops.entries()) {
    const answer = await applySelectionOps(
      userDescriptor,
      BASE.user.state,
      ops,
      matching,
      selectedIn,
    );
    assert.deepEqual(answer, BASE.user.apply[index]);
    assert.equal('groups' in answer, false);
    const cache = seeded(BASE.user.state);
    const stored = await changeSelection(
      userDescriptor,
      cache,
      'cc:seed',
      async () => answer,
    );
    assert.deepEqual(stored, BASE.user.store[index]);
    assert.equal('groups' in stored, false);
    // G1: the swap text equals the base value and holds no group key.
    assert.equal(cache.swaps.length, 1);
    assert.equal(cache.swaps[0], JSON.stringify(BASE.user.store[index]));
    assert.deepEqual(JSON.parse(cache.swaps[0]), BASE.user.store[index]);
    assert.equal('groups' in JSON.parse(cache.swaps[0]), false);
    const spec = selectionSpec(userDescriptor, answer, 7);
    assert.deepEqual(spec, BASE.user.spec[index]);
    // G2: the answer text passes the user contract, and it names no group key.
    assert.equal('groups' in spec, false);
    assert.deepEqual(userSelectionSpecSchema.parse(spec), spec);
  }
});

test('a device value without a group list reads an empty one', () => {
  const raw = JSON.stringify({
    terms: [[{ field: 'model', operator: 'contains', value: 'Latitude' }]],
    additions: ['d1'],
    exceptions: [],
    changedAt: '2026-12-06T11:00:00.000Z',
  });
  const parsed = parseSelection(deviceDescriptor, raw, PINNED);
  assert.deepEqual(parsed.state, {
    terms: [[{ field: 'model', operator: 'contains', value: 'Latitude' }]],
    groups: [],
    additions: ['d1'],
    exceptions: [],
    changedAt: '2026-12-06T11:00:00.000Z',
  });
  assert.equal(parsed.expiredAt, null);
});

test('a nonempty user value with a group list reads as empty', () => {
  const raw = JSON.stringify({
    terms: [[{ field: 'department', operator: 'equals', value: 'Science' }]],
    groups: [],
    additions: ['u1'],
    exceptions: [],
    changedAt: '2026-12-06T11:00:00.000Z',
  });
  const parsed = parseSelection(userDescriptor, raw, PINNED);
  assert.deepEqual(parsed.state, emptySelection(userDescriptor));
  assert.equal(parsed.expiredAt, null);
});

test('a group alone is a starting selection', () => {
  const group = {
    predicates: [{ field: 'orgUnitPath', operator: 'in', values: ['/A'] }],
    by: ['orgUnitPath'],
    route: ['/A'],
  };
  const state = { ...emptySelection(deviceDescriptor), groups: [group] };
  assert.equal(state.terms.length, 0);
  assert.equal(state.additions.length, 0);
  assert.equal(hasSelection(deviceDescriptor, state), true);
});

test('a group with no term records a deselected row as an exception', async () => {
  const group = {
    predicates: [{ field: 'orgUnitPath', operator: 'in', values: ['/A'] }],
    by: ['orgUnitPath'],
    route: ['/A'],
  };
  const state = { ...emptySelection(deviceDescriptor), groups: [group] };
  const answer = await applySelectionOps(
    deviceDescriptor,
    state,
    [{ op: 'deselect', ids: ['d9'] }],
    matching,
  );
  assert.deepEqual(answer.exceptions, ['d9']);
});

test('fifty groups are kept and fifty-one are refused', async () => {
  const group = (index) => ({
    predicates: [
      { field: 'orgUnitPath', operator: 'in', values: [`/G${index}`] },
    ],
    by: ['orgUnitPath'],
    route: [`/G${index}`],
  });
  const fifty = await applySelectionOps(
    deviceDescriptor,
    emptySelection(deviceDescriptor),
    Array.from({ length: 50 }, (_, index) => ({
      op: 'selectGroup',
      ...group(index),
    })),
    matching,
  );
  assert.equal(fifty.groups.length, 50);
  await assert.rejects(
    applySelectionOps(
      deviceDescriptor,
      fifty,
      [{ op: 'selectGroup', ...group(50) }],
      matching,
    ),
    SelectionTooLargeError,
  );
});

test('Deselect All clears the groups of a device selection', async () => {
  const group = {
    predicates: [{ field: 'orgUnitPath', operator: 'in', values: ['/A'] }],
    by: ['orgUnitPath'],
    route: ['/A'],
  };
  const answer = await applySelectionOps(
    deviceDescriptor,
    { ...emptySelection(deviceDescriptor), groups: [group] },
    [{ op: 'deselectAll' }],
    matching,
  );
  assert.deepEqual(answer.groups, []);
  assert.deepEqual(answer.terms, []);
});

test('Deselect Group drops the group and hides the rows it held', async () => {
  const group = {
    predicates: [{ field: 'orgUnitPath', operator: 'in', values: ['/A'] }],
    by: ['orgUnitPath'],
    route: ['/A'],
  };
  const answer = await applySelectionOps(
    deviceDescriptor,
    {
      ...emptySelection(deviceDescriptor),
      terms: [[{ field: 'model', operator: 'contains', value: 'Latitude' }]],
      groups: [group],
      additions: ['d1', 'd2'],
    },
    [{ op: 'deselectGroup', ...group }],
    matching,
    async () => ['d2'],
  );
  assert.deepEqual(answer.groups, []);
  assert.deepEqual(answer.additions, ['d1']);
  assert.deepEqual(answer.exceptions, ['d2']);
});

test('each descriptor decides its own storage key prefix', () => {
  const key = { gridId: 'grid', tabId: 'tab' };
  assert.equal(
    selectionStorageKey(deviceDescriptor, 'p1', key),
    'cc:device-selection:p1:grid:tab',
  );
  assert.equal(
    selectionStorageKey(userDescriptor, 'p1', key),
    'cc:user-selection:p1:grid:tab',
  );
  assert.equal(
    selectionStorageKey(testEntity, 'p1', key),
    'cc:item-selection:p1:grid:tab',
  );
});

test('the test entity holds no group key anywhere', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: PINNED });
  const predicate = { field: 'name', operator: 'contains', value: 'Alpha' };
  const state = emptySelection(testEntity);
  assert.equal('groups' in state, false);
  const answer = await applySelectionOps(
    testEntity,
    state,
    [
      { op: 'selectAll', predicates: [predicate] },
      { op: 'select', ids: ['i1'] },
    ],
    matching,
  );
  assert.equal('groups' in answer, false);
  assert.deepEqual(answer.terms, [[predicate]]);
  assert.deepEqual(answer.additions, ['i1']);
  const stored = await changeSelection(
    testEntity,
    seeded(state),
    'cc:seed',
    async () => answer,
  );
  assert.equal('groups' in stored, false);
  const spec = selectionSpec(testEntity, answer, 3);
  assert.equal('groups' in spec, false);
  assert.equal(spec.selectedCount, 3);
});

test('the test entity refuses a stored group key and reads its own key', async () => {
  const raw = JSON.stringify({
    terms: [],
    groups: [{ predicates: [], by: ['name'], route: ['/A'] }],
    additions: [],
    exceptions: [],
  });
  const parsed = parseSelection(testEntity, raw);
  assert.deepEqual(parsed.state, emptySelection(testEntity));
  const key = { gridId: 'items', tabId: 'tab' };
  const read = await readSelection(
    testEntity,
    {
      get: async (name) =>
        name === selectionStorageKey(testEntity, 'p1', key)
          ? JSON.stringify({ terms: [], additions: ['i7'], exceptions: [] })
          : null,
    },
    'p1',
    key,
  );
  assert.deepEqual(read.state.additions, ['i7']);
  assert.equal(read.expiredAt, null);
});

test('a change that never wins the swap reports a busy selection', async () => {
  const cache = {
    get: async () => null,
    swap: async () => false,
  };
  await assert.rejects(
    changeSelection(testEntity, cache, 'cc:seed', async () =>
      emptySelection(testEntity),
    ),
    SelectionBusyError,
  );
});
