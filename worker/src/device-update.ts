/**
 * The classification helpers that the job batch runner, the batch poll, the batch read-back, the
 * batch publication, and the two user kinds share. Card B10b removed the old write path from this
 * file. The helpers stay here because the pipeline imports them by this file name.
 *
 * The outcome of one operation follows the final part answer, the retry history, and the facts that
 * `onSend` and `onResponse` recorded. The runner reads those answers. Nothing in this file calls
 * Google or the database.
 */
import {
  failure,
  type BatchFailure,
  type DeviceCommandObservation,
  type DeviceStatusResult,
} from '@campus/google-connection';

/** One write field of a claimed operation. */
export type DeviceUpdateField =
  | 'annotatedLocation'
  | 'annotatedAssetId'
  | 'annotatedUser'
  | 'notes'
  | 'orgUnitPath';

/** One field row of a claimed operation: its baseline and its request (addendum section 4). */
export interface ClaimedField {
  field: DeviceUpdateField;
  baselineValue: string | null;
  requestedValue: string | null;
}

/** One claimed operation. The write values come from the operation's field rows. */
export interface ClaimedOperation {
  operationNumber: number;
  deviceId: string;
  serialNumber: string | null;
  baselineValue: string | null;
  requestedValue: string | null;
  /** The field rows of an update operation, in contract order. A command or status row holds none. */
  fields: ClaimedField[];
}

/** One committed publication of a settlement (addendum contract C3). */
export interface PublicationElement {
  publicationId: number;
  jobId: string;
  displayId: string;
  requestedBy: string;
  revision: number;
  statusChanged: boolean;
  deviceIds: string[];
  removedIds: string[];
  batch: number | null;
  batchCount: number | null;
}

/** One observation of one polled command (design section 4 step 9). */
export interface CommandPollResult {
  operationNumber: number;
  outcome: 'succeeded' | 'failed' | 'expired' | 'unknown' | 'pending';
  commandState?: 'pending-delivery' | 'sent' | 'acknowledged';
  outcomeReason?: string;
  googleStatus?: number | null;
  googleReason?: string | null;
  commandExecutedAt?: string | null;
  commandExpiresAt?: string | null;
}

/**
 * The HTTP status of Google's answer: a real status from 100 to 599, or null when no answer
 * arrived. The batch service reports a transport failure as status 0 (fix D1).
 */
function answerStatus(status: number | null | undefined): number | null {
  return status !== null &&
    status !== undefined &&
    status >= 100 &&
    status <= 599
    ? status
    : null;
}

/** Read the job failure of one part answer (section 7.2). */
export function partFailureCode(failed: BatchFailure): string {
  if (failed.kind === 'auth' && failed.status === 0)
    return failed.reason ?? 'request-failed';
  return failure({ response: { status: failed.status, data: failed.body } })
    .code;
}

const scopeFailures = new Set(['delegation-not-authorized', 'scope-mismatch']);

export function isScopeFailure(
  code: string | null | undefined,
): code is string {
  return code !== null && code !== undefined && scopeFailures.has(code);
}

/** One write result of a settlement (addendum contract C3). */
export interface WriteOutcome {
  operationNumber: number;
  outcome:
    | 'issued'
    | 'succeeded'
    | 'failed'
    | 'unknown'
    | 'pending'
    | 'skipped';
  outcomeReason?: string;
  verifiedBy?: 'write-response' | 'read-back';
  /** The digit command ID of an accepted issue (section 4 step 3). */
  commandId?: string;
  value?: string | null;
  /** The observed value of each field of an update operation (addendum section 4). */
  values?: Record<string, string | null>;
  googleStatus?: number | null;
  googleReason?: string | null;
  quotaRetries?: number;
  transientRetries?: number;
  verifyAfter?: string;
  /** The scope failure code this result observed, if any (ruling 5). */
  scopeFailure?: string;
}

/** One tracked request of one batch round. */
export interface TrackedWrite {
  operation: ClaimedOperation;
  /** True when the batch service sent this request at least once. */
  sent: boolean;
  succeeded: boolean;
  /** The observed device of a 2xx write answer. A field the body omits reads null. */
  observed: ObservedDeviceFields | null;
  /** The command ID of an accepted issue answer (section 4 step 3). */
  commandId: string | null;
  /** The per-device answer of a 2xx status part (addendum section 5). */
  statusResult: DeviceStatusResult | null;
  status: number | null;
  attempts: { quota: number; transient: number };
  /** A final answer arrived. A scheduled retry is not final. */
  final: BatchFailure | null;
  settled: boolean;
}

/**
 * The device fields that a write or read answer names, as Google reports them. Asset tag reads
 * `assetTag`, because the device observation carries the record name of that field.
 */
export type ObservedDeviceFields = Partial<
  Record<
    | 'annotatedLocation'
    | 'assetTag'
    | 'annotatedUser'
    | 'notes'
    | 'orgUnitPath',
    string | null
  >
>;

/** The observation key of each write field that does not equal its field ID. */
const observationKeys: Readonly<Record<string, keyof ObservedDeviceFields>> = {
  annotatedAssetId: 'assetTag',
};

/**
 * The observed value of one device field. `deviceObservation` maps a blank annotation to null,
 * and a field that the answer omits reads null too (addendum section 4). Asset tag reads the
 * observation's `assetTag` key.
 */
export function observedField(
  device: ObservedDeviceFields | null,
  field: string,
): string | null {
  if (device === null) return null;
  const value =
    device[(observationKeys[field] ?? field) as keyof ObservedDeviceFields];
  return typeof value === 'string' ? value : null;
}

/** The observed value of every field of one operation, keyed by field ID. */
export function observedValues(
  operation: { fields: readonly { field: string }[] },
  observed: ObservedDeviceFields | null,
): Record<string, string | null> {
  const values: Record<string, string | null> = {};
  for (const field of operation.fields)
    values[field.field] = observedField(observed ?? null, field.field);
  return values;
}

/**
 * The compare of one field (addendum section 4). Google OU paths are case-insensitive, so a path
 * compares without case. Every other field compares exactly.
 */
export function sameFieldValue(
  field: string,
  observed: string | null,
  requested: string | null,
): boolean {
  if (field === 'orgUnitPath')
    return observed?.toLowerCase() === requested?.toLowerCase();
  return observed === requested;
}

/**
 * Classify one operation from the final result, the retry history, and the facts of
 * `onSend` and `onResponse` (design section 7.1). A stopping job turns a
 * no-request operation into skipped with the job failure. A command issue that Google
 * accepts settles `issued`, not `succeeded` (addendum section 1).
 */
export function classifyWrite(
  tracked: TrackedWrite,
  stopFailure: string | null,
  command = false,
  update = true,
): { outcome: WriteOutcome; observedFailure: string | null } {
  const base = { operationNumber: tracked.operation.operationNumber };
  if (tracked.succeeded) {
    if (command)
      // The reader accepts only a digit commandId, so a success without one is an
      // unreadable answer (design section 3, issue answers).
      return {
        outcome:
          tracked.commandId === null
            ? {
                ...base,
                outcome: 'unknown',
                outcomeReason: 'invalid-response',
                googleStatus: answerStatus(tracked.status),
                googleReason: null,
                quotaRetries: tracked.attempts.quota,
                transientRetries: tracked.attempts.transient,
              }
            : {
                ...base,
                outcome: 'issued',
                commandId: tracked.commandId,
                googleStatus: answerStatus(tracked.status),
                googleReason: null,
                quotaRetries: tracked.attempts.quota,
                transientRetries: tracked.attempts.transient,
              },
        observedFailure: null,
      };
    // Each field compares its observed value with its requested value (addendum section 4).
    const values = observedValues(tracked.operation, tracked.observed);
    const common = {
      ...base,
      googleStatus: answerStatus(tracked.status),
      googleReason: null,
      quotaRetries: tracked.attempts.quota,
      transientRetries: tracked.attempts.transient,
    };
    // A status write carries no field rows, so it answers the row of a status action (section 1).
    if (!update)
      return {
        outcome: {
          ...common,
          outcome: 'succeeded',
          verifiedBy: 'write-response',
        },
        observedFailure: null,
      };
    const differs = tracked.operation.fields.some(
      (field) =>
        !sameFieldValue(
          field.field,
          values[field.field] ?? null,
          field.requestedValue,
        ),
    );
    const compared = {
      ...common,
      verifiedBy: 'write-response' as const,
      values,
    };
    return {
      outcome: differs
        ? {
            ...compared,
            outcome: 'failed' as const,
            outcomeReason: 'value-differs',
          }
        : { ...compared, outcome: 'succeeded' as const },
      observedFailure: null,
    };
  }
  const failed = tracked.final;
  if (failed) {
    const common = {
      ...base,
      googleStatus: answerStatus(failed.status),
      googleReason: failed.reason,
      quotaRetries: failed.attempts.quota,
      transientRetries: failed.attempts.transient,
    };
    // A part answer of kind `auth` stops the job even after a lost request
    // (section 7.2). The settlement of its round stays `unknown`.
    const observedFailure =
      failed.kind === 'auth' ? partFailureCode(failed) : null;
    const scope = isScopeFailure(observedFailure)
      ? { scopeFailure: observedFailure }
      : {};
    if (failed.kind === 'auth' && failed.status === 0) {
      // A mint failure: no request left the worker (section 7.2).
      return {
        outcome: tracked.sent
          ? {
              ...common,
              ...scope,
              outcome: 'unknown',
              outcomeReason: 'ambiguous',
            }
          : stopFailure === null
            ? { ...common, ...scope, outcome: 'pending' }
            : {
                ...common,
                ...scope,
                outcome: 'skipped',
                outcomeReason: stopFailure,
              },
        observedFailure,
      };
    }
    if (failed.kind === 'invalid-response')
      return {
        outcome: {
          ...common,
          outcome: 'unknown',
          outcomeReason: 'invalid-response',
        },
        observedFailure,
      };
    if (failed.attempts.transient > 0)
      return {
        outcome: {
          ...common,
          ...scope,
          outcome: 'unknown',
          outcomeReason: 'ambiguous',
        },
        observedFailure,
      };
    switch (failed.kind) {
      case 'not-found':
        return {
          outcome: {
            ...common,
            outcome: 'failed',
            outcomeReason: 'not-found',
          },
          observedFailure: null,
        };
      case 'quota':
        return {
          outcome: {
            ...common,
            outcome: 'failed',
            outcomeReason: 'quota',
          },
          observedFailure: null,
        };
      case 'rejected':
      case 'auth':
        return {
          outcome: {
            ...common,
            ...scope,
            outcome: 'failed',
            outcomeReason: failed.reason ?? 'request-failed',
          },
          observedFailure,
        };
      case 'transient':
        return {
          outcome: {
            ...common,
            outcome: 'unknown',
            outcomeReason: 'ambiguous',
          },
          observedFailure: null,
        };
      default:
        // `aborted`: a request in flight at the end is ambiguous.
        if (tracked.sent)
          return {
            outcome: {
              ...common,
              outcome: 'unknown',
              outcomeReason: 'ambiguous',
            },
            observedFailure: null,
          };
        return {
          outcome:
            stopFailure === null
              ? { ...common, outcome: 'pending' }
              : {
                  ...common,
                  outcome: 'skipped',
                  outcomeReason: stopFailure,
                },
          observedFailure: null,
        };
    }
  }
  // No final answer: a request left the worker without an event.
  if (tracked.sent)
    return {
      outcome: {
        ...base,
        outcome: 'unknown',
        outcomeReason: 'ambiguous',
        googleStatus: null,
        googleReason: null,
        quotaRetries: 0,
        transientRetries: 0,
      },
      observedFailure: null,
    };
  return {
    outcome:
      stopFailure === null
        ? { ...base, outcome: 'pending' }
        : { ...base, outcome: 'skipped', outcomeReason: stopFailure },
    observedFailure: null,
  };
}

/**
 * Classify one status operation. A 2xx part answers per device (addendum section 3), so the
 * per-device element decides the outcome. The element code is a google.rpc.Code, not an HTTP
 * status, so `googleStatus` stays null. A failed part settles each device it held by the step 4
 * rules, through `classifyWrite`.
 */
export function classifyStatus(
  tracked: TrackedWrite,
  stopFailure: string | null,
): { outcome: WriteOutcome; observedFailure: string | null } {
  const result = tracked.statusResult;
  if (result === null) return classifyWrite(tracked, stopFailure, false, false);
  const base = {
    operationNumber: tracked.operation.operationNumber,
    googleStatus: null,
    quotaRetries: tracked.attempts.quota,
    transientRetries: tracked.attempts.transient,
  };
  if (result.outcome === 'succeeded')
    return {
      outcome: {
        ...base,
        outcome: 'succeeded',
        verifiedBy: 'write-response',
        googleReason: null,
      },
      observedFailure: null,
    };
  if (result.outcome === 'failed')
    return {
      outcome: {
        ...base,
        outcome: 'failed',
        outcomeReason: result.reason ?? 'rejected',
        googleReason: result.googleReason,
        // Google answered with a refusal, so it observed no new status.
        value: null,
      },
      observedFailure: null,
    };
  return {
    outcome: {
      ...base,
      outcome: 'unknown',
      outcomeReason: 'invalid-response',
      googleReason: null,
      value: null,
    },
    observedFailure: null,
  };
}

/**
 * Classify one polled command (design section 4 step 9). A terminal state settles the operation. A
 * non-terminal state keeps it issued with the observed command state. A 404 settles unknown with
 * command-not-found. D14 settles a reported IGNORED result failed with command-failed, as FAILURE
 * does. STATE_UNSPECIFIED or another unknown state value settles unknown with unrecognized-state.
 * Any other final answer (quota, transient, auth, transport, invalid-response) returns null: the
 * operation keeps its state and the next scheduled poll repeats the GET.
 */
export function classifyCommandPoll(
  operation: { operationNumber: number },
  observation: DeviceCommandObservation | null,
  failure: BatchFailure | null,
): CommandPollResult | null {
  const base = { operationNumber: operation.operationNumber };
  if (failure !== null) {
    if (failure.kind !== 'not-found') return null;
    return {
      ...base,
      outcome: 'unknown',
      outcomeReason: 'command-not-found',
      googleStatus: answerStatus(failure.status),
      googleReason: null,
    };
  }
  if (observation === null) return null;
  const observed = { ...base, commandExpiresAt: observation.expiresAt };
  switch (observation.state) {
    case 'PENDING':
      return {
        ...observed,
        outcome: 'pending',
        commandState: 'pending-delivery',
      };
    case 'SENT_TO_CLIENT':
      return { ...observed, outcome: 'pending', commandState: 'sent' };
    case 'ACKED_BY_CLIENT':
      return { ...observed, outcome: 'pending', commandState: 'acknowledged' };
    case 'EXECUTED_BY_CLIENT':
      if (observation.result === 'SUCCESS')
        return {
          ...observed,
          outcome: 'succeeded',
          googleStatus: 200,
          commandExecutedAt: observation.executedAt,
        };
      // DEVICE-02 forbids a success that Google did not report (section 4 step 9).
      if (observation.result === null)
        return {
          ...observed,
          outcome: 'pending',
          commandState: 'acknowledged',
        };
      // D14: IGNORED and FAILURE settle failed. Any other reported result settles the same way,
      // so a result that Google adds later cannot pass as a success.
      return {
        ...observed,
        outcome: 'failed',
        outcomeReason: 'command-failed',
        googleStatus: 200,
        googleReason: observation.errorMessage?.slice(0, 256) ?? null,
      };
    case 'EXPIRED':
      return { ...observed, outcome: 'expired', googleStatus: 200 };
    // D14: a cancelled command settles failed for every command type, Reboot included.
    case 'CANCELLED':
      return {
        ...observed,
        outcome: 'failed',
        outcomeReason: 'command-cancelled',
        googleStatus: 200,
      };
    default:
      return {
        ...observed,
        outcome: 'unknown',
        outcomeReason: 'unrecognized-state',
        googleStatus: 200,
      };
  }
}
