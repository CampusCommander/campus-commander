/**
 * One start of the job execution flows that failed. `definite` is true only when no Kestra
 * execution can exist: a missing configuration, a missing flow file, either flow deployment, a
 * non-2xx execution answer, or a connection that never opened. A timeout or a garbled answer is
 * uncertain, because Kestra may hold the execution (review R7).
 *
 * The class lives apart from `OrchestrationService`, because a caller that only classifies the
 * fault must not load the Nest provider graph (the start path imports this file at runtime).
 */
export class OrchestrationStartError extends Error {
  readonly definite: boolean;
  constructor(definite: boolean, options?: ErrorOptions) {
    super('The orchestration start failed.', options);
    this.name = 'OrchestrationStartError';
    this.definite = definite;
  }
}
