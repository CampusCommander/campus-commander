/**
 * The displayed order of the grid header cells.
 *
 * A grid can draw its header cells in a DOM order that differs from the order on the screen.
 * The walk asserts the order a person sees, so this module sorts by the column index that the
 * grid reports, then by the left edge when the grid reports no index.
 *
 * This module stays free of `@playwright/test` and of TypeScript-only syntax, so the Node unit
 * tests load it by type stripping.
 */

/** The facts of one header cell that decide its displayed order. */
export interface OrderedHeader {
  colId: string;
  /** The `aria-colindex` of the header cell, or null when the grid reports no index. */
  ariaColIndex: number | null;
  /** The left edge of the header cell in CSS pixels. */
  left: number;
  /** The position of the cell in the DOM, so equal edges keep a stable order. */
  domIndex: number;
}

/**
 * Answer the header cells in displayed order.
 *
 * Every cell with an index sorts by that index. Otherwise the cells sort by their left edge.
 * The DOM position breaks a tie, so the answer is stable.
 */
export function displayOrder<T extends OrderedHeader>(
  headers: readonly T[],
): T[] {
  const indexed = headers.every(
    (header) =>
      header.ariaColIndex !== null && Number.isFinite(header.ariaColIndex),
  );
  return [...headers].sort((left, right) => {
    if (indexed) {
      const byIndex =
        (left.ariaColIndex ?? 0) - (right.ariaColIndex ?? 0);
      if (byIndex !== 0) return byIndex;
      return left.domIndex - right.domIndex;
    }
    const byEdge = left.left - right.left;
    if (byEdge !== 0) return byEdge;
    return left.domIndex - right.domIndex;
  });
}