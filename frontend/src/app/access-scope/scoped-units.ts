/**
 * The top unit of a scoped person (S1 design :283, notes choices 12 and 23).
 *
 * The client holds no scope path. A scoped read answers the units that the person may see, so
 * the client cuts each list at the deepest common ancestor of the paths that hold rows of their
 * own. `All organization units` and every ancestor above the top unit never show.
 */

/** The path segments of a unit. The root holds none. */
function segmentsOf(path: string): string[] {
  return path.split('/').filter(Boolean);
}

/** The number of path segments of a unit: the root is 0 and a top-level unit is 1. */
function depthOf(path: string): number {
  return segmentsOf(path).length;
}

/**
 * The deepest common ancestor of the paths that hold rows of their own.
 *
 * One path answers itself. No path answers null, so an empty list stays empty.
 */
export function topUnit(paths: readonly string[]): string | null {
  if (!paths.length) return null;
  let common = segmentsOf(paths[0]);
  for (const path of paths.slice(1)) {
    const parts = segmentsOf(path);
    let shared = 0;
    while (
      shared < common.length &&
      shared < parts.length &&
      common[shared] === parts[shared]
    )
      shared += 1;
    common = common.slice(0, shared);
  }
  return `/${common.join('/')}`;
}

/**
 * The scope cut of a list (choices 12 and 23). Null means coverage `all`: the whole district.
 *
 * A scoped cut holds the top unit of the list, or null when no counted path holds rows of its
 * own. Scoped mode is independent of that path: a scoped list with no top stays empty, and a
 * scoped list never shows the root or an ancestor above the top unit.
 */
export interface ScopeCut {
  top: string | null;
}

/** True for the top unit itself and every unit under it. */
export function atOrUnder(path: string, top: string): boolean {
  return top === '/' || path === top || path.startsWith(`${top}/`);
}

/**
 * True when the scope cut shows the path. Coverage `all` shows every path. A scoped cut shows
 * the top unit and every unit under it, and never the root. A scoped cut without a top shows
 * nothing, so an empty scoped list stays empty.
 */
export function inScope(path: string, scope: ScopeCut | null): boolean {
  if (scope === null) return true;
  if (scope.top === null || path === '/') return false;
  return atOrUnder(path, scope.top);
}

/** The depth of `path` counted from the top unit, so the top unit is 0. */
export function relativeDepth(path: string, top: string): number {
  return depthOf(path) - depthOf(top);
}
