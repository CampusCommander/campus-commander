/** A count and its noun: one takes the singular noun, and every other count takes the plural. */
export function countLabel(
  count: number,
  singular: string,
  plural: string,
): string {
  return `${count.toLocaleString('en-US')} ${count === 1 ? singular : plural}`;
}
