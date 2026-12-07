// The API restart before the Google lifecycle qualification leaves one
// connection of the edge server ended by the restarted API. A read is
// idempotent, so a read that a reset ends runs once more, and the retry is
// reported. A second reset, or any other error, belongs to the caller.
export const resetReadPattern = /ECONNRESET|socket hang up/i;

/**
 * Read a GET endpoint after an API restart. `get(url)` answers the response.
 * One reset is retried; the retry report names the route. Every other error
 * is thrown unchanged.
 */
export async function readAfterRestart(get, url, { report } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await get(url);
    } catch (error) {
      if (attempt >= 2 || !resetReadPattern.test(error?.message ?? ''))
        throw error;
      report?.(
        `The read of ${new URL(url).pathname} after the API restart was reset; retrying once.`,
      );
    }
  }
}
