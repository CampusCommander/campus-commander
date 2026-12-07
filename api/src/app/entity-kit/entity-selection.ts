/**
 * The shared selection: the stored state, its key, its operations, its answer, and the stored
 * read (design section 5, the EK-B3 Refresh rows).
 *
 * Every function takes the descriptor first. These functions read no row, so they take no
 * scope (eng-lead ruling 1). The descriptor decides every key, every schema, and every group
 * rule, so no function here branches on an entity type.
 */
import { z } from 'zod';
import type {
  EntityGrouping,
  EntitySelection,
  EntitySelectionConfig,
  EntitySelectionGroup,
} from './entity-descriptor';

/** A selection expires 12 hours after its last change. */
export const SELECTION_SECONDS = 12 * 60 * 60;
/** Redis keeps an expired selection for one more day, so its expiry time can be reported. */
export const SELECTION_MARKER_SECONDS = 24 * 60 * 60;
export const SELECTION_STORAGE_SECONDS =
  SELECTION_SECONDS + SELECTION_MARKER_SECONDS;
const maxTerms = 50;
const maxIds = 200_000;
const selectionIds = z.array(z.string().min(1).max(128)).max(maxIds);
const timestamp = z.iso.datetime({ offset: true });

/** The entity part that a selection function reads. */
export interface SelectionEntity<P> {
  readonly selection: EntitySelectionConfig<P>;
}

/** One browser tab's selection in one grid. The API scopes it to the signed-in person. */
export interface EntitySelectionKey {
  readonly gridId: string;
  readonly tabId: string;
}

/** The stored selection of one grid tab. A grouped entity stores its groups too. */
export interface EntitySelectionState<P> extends EntitySelection<P> {
  /** The time of the last selection change. Absent state never expires. */
  readonly changedAt?: string | null;
}

/** One selection operation. A grouped entity adds the two group operations. */
export type EntitySelectionOp<P> =
  | { readonly op: 'selectAll'; readonly predicates: readonly P[] }
  | { readonly op: 'deselectAll' }
  | { readonly op: 'select'; readonly ids: readonly string[] }
  | { readonly op: 'deselect'; readonly ids: readonly string[] }
  | {
      readonly op: 'selectGroup';
      readonly predicates: readonly P[];
      readonly by: readonly string[];
      readonly route: readonly string[];
    }
  | {
      readonly op: 'deselectGroup';
      readonly predicates: readonly P[];
      readonly by: readonly string[];
      readonly route: readonly string[];
    };

/** The client answer of one selection. The service parses it with its entity contract. */
export interface EntitySelectionSpec<P> {
  readonly terms: readonly {
    readonly type: 'all';
    readonly predicates: readonly P[];
  }[];
  /** The selected groups of a grouped entity. Absent when the entity has no groups. */
  readonly groups?: readonly EntitySelectionGroup<P>[];
  readonly added: number;
  readonly excluded: number;
  readonly selectedCount: number;
  /** The expiry time of a selection that lapsed, or null while the selection is current. */
  readonly expiredAt: string | null;
}

/** The parsed stored selection of one grid tab. */
export interface ParsedEntitySelection<P> {
  readonly state: EntitySelectionState<P>;
  /** The expiry time of the last change, or null while the selection is current. */
  readonly expiredAt: string | null;
}

/** The cache of the selection functions: one stored value and its guarded write. */
export interface SelectionCache {
  get(key: string): Promise<string | null>;
  swap(
    key: string,
    expected: string | null,
    value: string,
    seconds: number,
  ): Promise<boolean>;
}

/** The cache of the stored read alone. */
export interface SelectionReadCache {
  get(key: string): Promise<string | null>;
}

export class SelectionTooLargeError extends Error {}
export class SelectionBusyError extends Error {}

/**
 * The state schema of the entity. A grouped entity stores its groups and defaults a value
 * that holds none, so every device value reads `groups: []`. An entity without groups
 * refuses a `groups` key, because its state schema is strict.
 */
function stateSchema<P>(
  descriptor: SelectionEntity<P>,
): z.ZodType<EntitySelectionState<P>> {
  const terms = z
    .array(z.array(descriptor.selection.predicate).max(20))
    .max(maxTerms);
  if (descriptor.selection.group)
    return z.strictObject({
      terms,
      groups: z.array(descriptor.selection.group).max(maxTerms).default([]),
      additions: selectionIds,
      exceptions: selectionIds,
      changedAt: timestamp.nullable().optional(),
    });
  return z.strictObject({
    terms,
    additions: selectionIds,
    exceptions: selectionIds,
    changedAt: timestamp.nullable().optional(),
  });
}

/** The empty selection of the entity. A grouped entity names its empty group list. */
export function emptySelection<P>(
  descriptor: SelectionEntity<P>,
): EntitySelectionState<P> {
  return {
    terms: [] as P[][],
    ...(descriptor.selection.group
      ? { groups: [] as EntitySelectionGroup<P>[] }
      : {}),
    additions: [] as string[],
    exceptions: [] as string[],
  };
}

/** Whether the state holds any starting selection: a filter term, a group, or an addition. */
export function hasSelection<P>(
  descriptor: SelectionEntity<P>,
  state: EntitySelectionState<P>,
): boolean {
  return (
    state.terms.length > 0 ||
    (state.groups?.length ?? 0) > 0 ||
    state.additions.length > 0
  );
}

/** The Redis key of one person's selection in one grid tab. */
export function selectionStorageKey<P>(
  descriptor: SelectionEntity<P>,
  identityId: string,
  key: EntitySelectionKey,
): string {
  // The application Redis user may only touch cc:* keys.
  return `${descriptor.selection.prefix}${identityId}:${key.gridId}:${key.tabId}`;
}

/** A missing or unreadable selection is empty. A selection older than 12 hours reads as empty. */
export function parseSelection<P>(
  descriptor: SelectionEntity<P>,
  raw: string | null,
  now = Date.now(),
): ParsedEntitySelection<P> {
  const empty = (): ParsedEntitySelection<P> => ({
    state: emptySelection(descriptor),
    expiredAt: null,
  });
  if (!raw) return empty();
  let parsed: EntitySelectionState<P>;
  try {
    const result = stateSchema(descriptor).safeParse(JSON.parse(raw));
    if (!result.success) return empty();
    parsed = result.data;
  } catch {
    return empty();
  }
  if (parsed.changedAt) {
    const changed = Date.parse(parsed.changedAt);
    const expires = changed + SELECTION_SECONDS * 1000;
    if (Number.isFinite(changed) && now >= expires)
      return {
        state: emptySelection(descriptor),
        expiredAt: new Date(expires).toISOString(),
      };
  }
  return { state: parsed, expiredAt: null };
}

/** The parsed stored selection of one grid tab. A store fault reaches the caller. */
export async function readSelection<P>(
  descriptor: SelectionEntity<P>,
  cache: SelectionReadCache,
  identityId: string,
  key: EntitySelectionKey,
): Promise<ParsedEntitySelection<P>> {
  return parseSelection(
    descriptor,
    await cache.get(selectionStorageKey(descriptor, identityId, key)),
  );
}

const union = (current: readonly string[], ids: readonly string[]) => [
  ...new Set([...current, ...ids]),
];
const sameTerm = <P>(a: readonly P[], b: readonly P[]) =>
  JSON.stringify(a) === JSON.stringify(b);
const sameGroup = <P>(a: EntitySelectionGroup<P>, b: EntitySelectionGroup<P>) =>
  JSON.stringify(a) === JSON.stringify(b);
const openGroup = <P>(scope: EntitySelectionGroup<P>): EntityGrouping => ({
  by: scope.by,
  keys: scope.route,
});

/**
 * Apply one batch of grid selection operations.
 * `matching` returns which of the given rows match a filter, inside a group when one is given.
 * `selectedIn` returns the selected rows inside a filtered group.
 */
export async function applySelectionOps<P>(
  descriptor: SelectionEntity<P>,
  state: EntitySelectionState<P>,
  ops: readonly EntitySelectionOp<P>[],
  matching: (
    predicates: readonly P[],
    ids: readonly string[],
    group?: EntityGrouping,
  ) => Promise<string[]>,
  selectedIn: (
    state: EntitySelectionState<P>,
    predicates: readonly P[],
    group: EntityGrouping,
  ) => Promise<string[]> = async () => [],
): Promise<EntitySelectionState<P>> {
  const { changedAt } = state;
  let { terms, additions, exceptions } = state;
  let groups = state.groups ?? [];
  const clearInScope = async (
    predicates: readonly P[],
    group?: EntityGrouping,
  ) => {
    if (!exceptions.length) return;
    const inScope = new Set(
      await (group
        ? matching(predicates, exceptions, group)
        : matching(predicates, exceptions)),
    );
    exceptions = exceptions.filter((id) => !inScope.has(id));
  };
  for (const op of ops) {
    if (op.op === 'deselectAll') {
      terms = [];
      groups = [];
      additions = [];
      exceptions = [];
    } else if (op.op === 'selectAll') {
      await clearInScope(op.predicates);
      if (!terms.some((term) => sameTerm(term, op.predicates)))
        terms = [...terms, op.predicates];
    } else if (op.op === 'selectGroup' || op.op === 'deselectGroup') {
      const scope: EntitySelectionGroup<P> = {
        predicates: op.predicates,
        by: op.by,
        route: op.route,
      };
      if (op.op === 'selectGroup') {
        await clearInScope(scope.predicates, openGroup(scope));
        if (!groups.some((group) => sameGroup(group, scope)))
          groups = [...groups, scope];
      } else {
        groups = groups.filter((group) => !sameGroup(group, scope));
        const ids = await selectedIn(
          { terms, groups, additions, exceptions },
          scope.predicates,
          openGroup(scope),
        );
        const chosen = new Set(ids);
        additions = additions.filter((id) => !chosen.has(id));
        if (terms.length || groups.length) exceptions = union(exceptions, ids);
      }
    } else if (op.op === 'select') {
      const ids = new Set(op.ids);
      exceptions = exceptions.filter((id) => !ids.has(id));
      additions = union(additions, op.ids);
    } else {
      const ids = new Set(op.ids);
      additions = additions.filter((id) => !ids.has(id));
      // Only a filter or group term can still hold a deselected row.
      if (terms.length || groups.length) exceptions = union(exceptions, op.ids);
    }
  }
  if (
    terms.length > maxTerms ||
    groups.length > maxTerms ||
    additions.length > maxIds ||
    exceptions.length > maxIds
  )
    throw new SelectionTooLargeError();
  return {
    terms,
    ...(descriptor.selection.group ? { groups } : {}),
    additions,
    exceptions,
    ...(changedAt ? { changedAt } : {}),
  };
}

/**
 * Read, change, and write a selection. A concurrent write makes the change retry from the newer
 * value. The first change after expiry starts from empty, and every change records `changedAt`.
 */
export async function changeSelection<P>(
  descriptor: SelectionEntity<P>,
  cache: SelectionCache,
  key: string,
  change: (state: EntitySelectionState<P>) => Promise<EntitySelectionState<P>>,
): Promise<EntitySelectionState<P>> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const raw = await cache.get(key);
    const next = await change(parseSelection(descriptor, raw).state);
    const stored: EntitySelectionState<P> = {
      ...next,
      changedAt: new Date().toISOString(),
    };
    if (
      await cache.swap(
        key,
        raw,
        JSON.stringify(stored),
        SELECTION_STORAGE_SECONDS,
      )
    )
      return stored;
  }
  throw new SelectionBusyError();
}

/** The client answer of one selection. A grouped entity names its selected groups. */
export function selectionSpec<P>(
  descriptor: SelectionEntity<P>,
  state: EntitySelectionState<P>,
  selectedCount: number,
  expiredAt: string | null = null,
): EntitySelectionSpec<P> {
  return {
    terms: state.terms.map((predicates) => ({ type: 'all', predicates })),
    ...(descriptor.selection.group ? { groups: state.groups ?? [] } : {}),
    added: state.additions.length,
    excluded: state.exceptions.length,
    selectedCount,
    expiredAt,
  };
}
