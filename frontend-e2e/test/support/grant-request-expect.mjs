/** The status assertion of the walk unit regression tests. */
export function expect(actual, message) {
  return {
    toBe(expected) {
      if (actual !== expected)
        throw new Error(
          `${message ?? 'expected a value'} (received ${String(actual)}, expected ${String(expected)})`,
        );
    },
  };
}
