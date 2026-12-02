/**
 * The command answer checks of the old write path.
 *
 * Card B10b removed check D1 and every helper that only D1 used. D1 constructed the removed
 * worker class to leave one issuance answer lost on an old command job. That job shape no longer
 * exists: card B10a stopped every old start, and the batch pipeline builds every command job with
 * batch rows.
 *
 * D1's rule keeps coverage at the new pipeline:
 *
 * - `worker/src/job-batch-runner.test.mjs` "a lost issuance answer settles the command unknown and
 *   never issued" proves the unknown settlement with no stored status.
 * - `deployment/postgres/job-batches.integration.mjs` "the fan-in derives completed,
 *   completed-with-errors, failed, needs-review, and cancelled" proves that an unknown item ends
 *   the job needs-review.
 * - `deployment/postgres/job-route-switch.integration.mjs` "the operations route answers the
 *   empty page for the same job (item 4)" proves the operations page answer.
 *
 * Card B10d owns the other old command job cases of this suite.
 */
export async function qualifyDeviceCommandAnswers() {
  return [];
}
