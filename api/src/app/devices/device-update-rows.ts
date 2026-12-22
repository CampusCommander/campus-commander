import {
  DEVICE_UPDATE_FIELD_ORDER,
  type DeviceUpdateField,
  type DeviceUpdateTarget,
} from '@campus/application-contracts';
import type { UpdatePageRecord } from './device-preview-files';

/** A targets cursor is the ordinal of the previous device and the position of its field. */
export function parseIntCursor(cursor: string | undefined): {
  ordinal: number;
  position: number;
} {
  if (!cursor) return { ordinal: -1, position: -1 };
  const [ordinal, position, ...rest] = cursor.split(':');
  const parsedOrdinal = Number(ordinal);
  const parsedPosition = Number(position);
  if (
    rest.length > 0 ||
    !Number.isInteger(parsedOrdinal) ||
    parsedOrdinal < 0 ||
    !Number.isInteger(parsedPosition) ||
    parsedPosition < 0
  )
    return { ordinal: -1, position: -1 };
  return { ordinal: parsedOrdinal, position: parsedPosition };
}

/** The cursor of one frozen target row: its device ordinal and its field position. */
export function targetCursor(ordinal: unknown, field: unknown): string | null {
  const index = DEVICE_UPDATE_FIELD_ORDER.indexOf(
    field as (typeof DEVICE_UPDATE_FIELD_ORDER)[number],
  );
  // The cursor counts the field position from 1.
  return typeof ordinal === 'number' && index >= 0
    ? `${ordinal}:${index + 1}`
    : null;
}

/** One frozen target page row of one field, with the value that confirmation would write. */
export function previewTargetRow(
  row: UpdatePageRecord,
  duplicateSerialNumber: string | null = null,
  duplicateOutsideAccess = false,
): DeviceUpdateTarget {
  return {
    deviceId: row.deviceId,
    serialNumber: row.serialNumber,
    field: row.field as DeviceUpdateField,
    observedValue: row.observedValue,
    // Every row stores its own baseline, so the answer reads the row, not a change list.
    baselineValue: row.baselineValue,
    approvedValue: row.requestedValue,
    // The duplicate lookup of addendum section 6 answers this; it never blocks.
    duplicateSerialNumber,
    duplicateOutsideAccess,
    disposition: row.disposition,
    exclusionReason: row.exclusionReason,
  };
}
