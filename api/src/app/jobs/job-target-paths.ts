/**
 * The target OrgUnit paths of one job (S3-B2, design section 3.8).
 *
 * The paths of a job come from one function, so the list and `data.recorded` always agree. The
 * list holds the recorded path of each item and the destination of each move. It is null when the
 * job has no item, when an item has no recorded entry, when a recorded path is null, or when a
 * move of `orgUnitPath` has no text value.
 */

/** The recorded entry of one item; only `orgUnitPath` decides the target path. */
export interface JobRecordedTarget {
  readonly orgUnitPath?: unknown;
}

/**
 * The distinct target paths of a job, in first-seen order, or null when at least one path is
 * unknown.
 *
 * `moveDestinations` maps an item ID to the `requested` value of its `orgUnitPath` change. An
 * entry whose value is not a string makes the whole list null; no writer drops an unknown target
 * and keeps the others.
 */
export function jobTargetPaths(
  itemIds: readonly string[],
  recorded: Readonly<Record<string, JobRecordedTarget | undefined>>,
  moveDestinations: Readonly<Record<string, unknown>> = {},
): string[] | null {
  if (itemIds.length === 0) return null;
  const paths: string[] = [];
  const seen = new Set<string>();
  const add = (path: string): void => {
    if (seen.has(path)) return;
    seen.add(path);
    paths.push(path);
  };
  for (const itemId of itemIds) {
    const entry = Object.hasOwn(recorded, itemId)
      ? recorded[itemId]
      : undefined;
    if (entry === undefined || typeof entry.orgUnitPath !== 'string')
      return null;
    add(entry.orgUnitPath);
    if (Object.hasOwn(moveDestinations, itemId)) {
      const destination = moveDestinations[itemId];
      if (typeof destination !== 'string') return null;
      add(destination);
    }
  }
  return paths;
}
