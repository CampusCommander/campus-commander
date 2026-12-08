/**
 * The cleanup of the walk steps.
 *
 * A step restores every state it changed, even when another restoration fails. A restoration
 * failure propagates. It never replaces an earlier step failure with a silent success.
 */

/** One named restoration. */
export type Restoration = readonly [name: string, run: () => Promise<unknown>];

/** Run each restoration, and answer the failures. One failure cannot stop another restoration. */
export async function cleanupAll(
  restorations: readonly Restoration[],
): Promise<Error[]> {
  const errors: Error[] = [];
  for (const [name, run] of restorations) {
    try {
      await run();
    } catch (error) {
      errors.push(
        new Error(
          `The ${name} restore failed: ${(error as Error)?.message ?? String(error)}`,
        ),
      );
    }
  }
  return errors;
}

/**
 * Run one step body, then its restorations in `finally`.
 *
 * A step failure stays the reported failure. When a restoration also fails, the answer names
 * both. A restoration failure alone fails the step.
 */
export async function runStep(
  body: () => Promise<unknown>,
  restorations: readonly Restoration[],
): Promise<void> {
  let failure: unknown = null;
  let cleanupErrors: Error[] = [];
  try {
    await body();
  } catch (error) {
    failure = error;
  } finally {
    cleanupErrors = await cleanupAll(restorations);
  }
  if (failure && cleanupErrors.length)
    throw new AggregateError(
      [failure, ...cleanupErrors],
      'The step failed and a restore failed.',
    );
  if (failure) throw failure;
  if (cleanupErrors.length) throw cleanupErrors[0];
}
