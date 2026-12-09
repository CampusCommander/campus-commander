/**
 * The organization-unit subtree of one scoped path.
 *
 * The Devices drill-through turns one `within` entry into an `in` predicate of the path and every
 * answer row under it (`expandDeviceDrillThrough` in `@campus/application-contracts`). A scoped
 * walk sends that same `in` predicate to the query routes, so the count comes from the subtree
 * that the page covers.
 *
 * This module stays free of `@playwright/test` and of TypeScript-only syntax, so the Node unit
 * tests load it by type stripping. The relative import in the tests names the `.ts` file, because
 * Node resolves a type-stripped module by its exact path.
 */

/** One row of the organization-unit section of a Fleet Status answer. */
export interface SubtreeRow {
  path: string;
}

/** The chip name of the organization-unit field, as the Devices grid labels it. */
const ORG_UNIT_LABEL = 'Organization unit';

/** The paths at or below one path, sorted, as the drill-through expansion reads them. */
export function subtreePaths(
  rows: readonly SubtreeRow[],
  path: string,
): string[] {
  return rows
    .map((row) => row.path)
    .filter(
      (candidate) => candidate === path || candidate.startsWith(`${path}/`),
    )
    .sort();
}

/**
 * The chip name of one organization-unit set.
 *
 * Three paths or fewer show each path, and a longer set shows its count (`chipLabel` in
 * `frontend/src/app/devices/device-fields.ts`). The walk builds the name from the subtree that it
 * read, so a wrong set stops the step instead of matching a fixed string.
 */
export function orgUnitChipLabel(paths: readonly string[]): string {
  const values =
    paths.length === 0
      ? 'none'
      : paths.length <= 3
        ? paths.join(', ')
        : `${paths.length} units`;
  return `${ORG_UNIT_LABEL} · ${values}`;
}
