import type {
  DeviceObservation,
  JobBatchInputItem,
  JobBatchResultField,
  JobBatchResultItem,
} from '@campus/application-contracts';
import { observedField, sameFieldValue } from './device-update';

/**
 * The read-back settlement of write jobs design section 5.7, shared by the batch runner (card
 * B5b) and the batch reconcile (card B6c). One answer of `deviceStates` settles one item:
 *
 * - The requested value gives `succeeded` with `verifiedBy` `read-back`.
 * - Another value gives `failed` with `value-differs`.
 * - A 404 gives `failed` with `not-found` and a removal element.
 * - Any other failure keeps `unknown` with `verification-failed`.
 *
 * A status item compares the status value, as the runner's read-back does.
 */

/** The Google status of each status action, as the old write path settles it. */
export const statusValues: Readonly<Record<string, string>> = {
  disable: 'DISABLED',
  reenable: 'ACTIVE',
  deprovision: 'DEPROVISIONED',
};

/** The two kinds that a read-back settles. A command item never reads back. */
export type ReadBackKind = 'device-update' | 'device-status';

/** The outcome of one settled read-back answer, as the result item holds it. */
export interface ReadBackSettlement {
  outcome: 'succeeded' | 'failed';
  reason: 'value-differs' | null;
  observedAt: string;
  verifiedBy: 'read-back';
  fields: JobBatchResultField[];
  /** The observed value of each field, for the entity application. */
  values: Record<string, string | null>;
}

/** The operation part that one read-back compares. */
export type ReadBackOperation = Pick<
  JobBatchInputItem,
  'fields' | 'requestedValue'
>;

/**
 * Settle one found device against the request of its operation. The status kind compares
 * `device.status` with the requested value, or with the status of its action when the item holds
 * none.
 */
export function settleReadBack(
  kind: ReadBackKind,
  action: string | null,
  operation: ReadBackOperation,
  device: DeviceObservation,
  stamp: Date,
): ReadBackSettlement {
  if (kind === 'device-status') {
    const observed = device.status ?? null;
    const requested =
      operation.requestedValue ?? statusValues[action ?? ''] ?? null;
    const same = sameFieldValue('status', observed, requested);
    return {
      outcome: same ? 'succeeded' : 'failed',
      reason: same ? null : 'value-differs',
      observedAt: stamp.toISOString(),
      verifiedBy: 'read-back',
      fields: [],
      values: { status: observed },
    };
  }
  const values: Record<string, string | null> = {};
  let differs = false;
  for (const field of operation.fields) {
    const observed = observedField(device, field.field);
    values[field.field] = observed;
    if (!sameFieldValue(field.field, observed, field.requestedValue))
      differs = true;
  }
  return {
    outcome: differs ? 'failed' : 'succeeded',
    reason: differs ? 'value-differs' : null,
    observedAt: stamp.toISOString(),
    verifiedBy: 'read-back',
    fields: operation.fields.map((field) => ({
      field: field.field,
      observedValue: values[field.field] ?? null,
    })),
    values,
  };
}

/**
 * Section 5.7: any non-404 read-back failure leaves the operation `unknown` with
 * `verification-failed`. The retry evidence of the write stays on the item.
 */
export function verificationFailedResult(
  item: JobBatchResultItem,
): JobBatchResultItem {
  return {
    ...item,
    outcome: 'unknown',
    reason: 'verification-failed',
    observedAt: null,
    verifiedBy: null,
    fields: [],
  };
}

/** Section 5.7: a 404 gives `failed` with `not-found` and a removal element. */
export function notFoundResult(
  item: JobBatchResultItem,
  stamp: Date,
): JobBatchResultItem {
  return {
    ...item,
    outcome: 'failed',
    reason: 'not-found',
    googleStatus: 404,
    googleReason: null,
    observedAt: stamp.toISOString(),
    verifiedBy: 'read-back',
    fields: [],
  };
}
