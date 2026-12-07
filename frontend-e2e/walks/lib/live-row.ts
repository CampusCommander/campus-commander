/**
 * The request window of a live row refresh.
 *
 * A query proves that the grid read rows during the refresh only when it reaches the stack after
 * the refresh dispatch and no later than the terminal sync observation. A query that arrives
 * after the observation belongs to the settled page, so it cannot prove that the grid read rows
 * while the sync ran.
 */

/** One request that reached the stack, with the browser time it arrived. */
export interface TimedRequest {
  at: number;
  path: string;
}

/** The requests that sit inside the sync window of one refresh. */
export function requestsDuringSync(
  requests: TimedRequest[],
  dispatchedAt: number,
  syncObservedAt: number,
): TimedRequest[] {
  if (!(syncObservedAt >= dispatchedAt))
    throw new Error('The sync observation precedes the refresh dispatch.');
  return requests.filter(
    (request) => request.at >= dispatchedAt && request.at <= syncObservedAt,
  );
}
